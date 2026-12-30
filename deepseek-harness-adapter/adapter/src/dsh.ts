import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'
import { AgentArtsRuntimeContext, type ExecutionPrincipal } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import type { ManagedAgentPlaygroundRequest } from './playground-resources.js'
import {
    AcpRuntime, normalizePayload, project, RuntimeError, toRuntimeError, type RuntimeConfig,
} from '@agentarts/harness-dsh-runtime'
import { requireDeploymentWorkloadAccessToken, type HostedDshConfig } from './acp-config.js'
import { applyMonitoringContext, applyProjectKnowledgeBases, applyProjectMemory, type MonitoringContext } from './config.js'
import {
    SdkCredentialProvider, waitForCredentialSetup, type CredentialProvider, type DeploymentCredentialSelection,
} from './credential.js'
import type { PluginMount } from './deployment-plugins.js'
import { managedChatSessionKey } from './managed-chat-sessions.js'
import { runPlaygroundTurn } from './playground.js'
import { hasPlaygroundResourceOverrides } from './playground-resources.js'
import { ProjectError, type ProjectScoping } from './project-client.js'
import type { ProtocolAuthMode } from './protocol-options.js'
import type { HarnessRequest, HarnessRunner } from './runner.js'

interface ManagedChatTurn {
    principal: ExecutionPrincipal
    sessionId: string
    requestId: string
    query: string
    /** X-HW-AgentGateway-User-Id, used only for memory in trusted gateway mode. */
    userId?: string
    /** Authentication mode of the current Managed Chat transport. */
    authMode?: ProtocolAuthMode
    skills?: readonly string[]
    /** Requested project directory, resolved within the configured workspace. */
    cwd?: string
}

async function resolveProjectDir(root: string, requested: string): Promise<string> {
    const [workspace, candidate] = await Promise.all([realpath(root), realpath(requested)]).catch(() => {
        throw new RuntimeError('Workspace or project directory does not exist', { code: 'INVALID_PROJECT_DIR', statusCode: 400 })
    })
    const fromRoot = relative(workspace, candidate)
    if (fromRoot === '..' || fromRoot.startsWith('..' + sep) || isAbsolute(fromRoot)) {
        throw new RuntimeError('Project directory is outside the configured workspace', { code: 'INVALID_PROJECT_DIR', statusCode: 400 })
    }
    const info = await stat(candidate).catch(() => undefined)
    if (!info?.isDirectory()) {
        throw new RuntimeError('Project path must be a directory', { code: 'INVALID_PROJECT_DIR', statusCode: 400 })
    }
    return candidate
}

/** Request-scoped runtime context the SDK populates from the gateway headers. */
interface RuntimeHeaderContext {
    getProjectId?: () => string | null
    getWorkspaceId?: () => string | null
    getUserId?: () => string | null
    getChannelId?: () => string | null
}

/** Read the gateway context the monitoring side consumes via environment variables. */
function readMonitoringContext(): MonitoringContext {
    const ctx = AgentArtsRuntimeContext as unknown as RuntimeHeaderContext
    const read = (getter?: () => string | null): string | null =>
        typeof getter === 'function' ? getter() : null
    return {
        projectId: read(ctx.getProjectId),
        workspaceId: read(ctx.getWorkspaceId),
        userId: read(ctx.getUserId),
        channelId: read(ctx.getChannelId),
    }
}

const deploymentCredentials: DeploymentCredentialSelection = { model: true, mcp: true, memory: true }
const projectCredentials: DeploymentCredentialSelection = { model: true, mcp: true, memory: false }

interface CredentialState {
    resolved: boolean
    setup?: Promise<void>
}

interface RequestScope {
    runtime: AcpRuntime
    memoryUserIsolationEnabled: boolean
}

export class DshRunner implements HarnessRunner {
    /** The deployment-scoped runtime. Project overlays never mutate this config. */
    readonly runtime: AcpRuntime
    private projectRuntime?: AcpRuntime
    private readonly preparePlugins: HostedDshConfig['preparePlugins']
    private readonly playgroundArgs: string[]
    private pluginSetup?: Promise<void>
    private plugins?: PluginMount
    private readonly prepareCredentials: HostedDshConfig['prepareCredentials']
    private readonly requiresCredentials: HostedDshConfig['requiresCredentials']
    private readonly prepareProject: HostedDshConfig['prepareProject']
    private readonly preparePlaygroundDefaults: HostedDshConfig['preparePlaygroundDefaults']
    private readonly credentialStates = new Map<AcpRuntime, CredentialState>()
    private projectSetup?: Promise<ProjectScoping>
    private projectSetupId?: string
    private projectScoping?: ProjectScoping
    private boundProjectId?: string
    private readonly memoryUserIsolationEnabled: boolean
    private readonly memoryActorIdLocked: boolean
    private readonly shutdown = new AbortController()
    private lastMonitoringLog?: string

    constructor({ preparePlugins, prepareCredentials, preparePlaygroundDefaults, prepareProject, requiresCredentials,
        memoryUserIsolationEnabled = false,
        memoryActorIdLocked = false, ...config }: HostedDshConfig,
        private readonly playgroundCredentials: CredentialProvider = SdkCredentialProvider.fromRegion()) {
        this.preparePlugins = preparePlugins
        this.playgroundArgs = config.acpArgs
        this.prepareCredentials = prepareCredentials
        this.requiresCredentials = requiresCredentials
        this.preparePlaygroundDefaults = preparePlaygroundDefaults
        this.prepareProject = prepareProject
        this.memoryUserIsolationEnabled = memoryUserIsolationEnabled
        this.memoryActorIdLocked = memoryActorIdLocked
        this.runtime = new AcpRuntime(config, true)
    }

    /** Fetch deployment assets at startup. The first request still starts the ACP child. */
    async start() {
        if (!this.preparePlugins) return
        this.shutdown.signal.throwIfAborted()
        this.pluginSetup ??= this.preparePlugins(this.shutdown.signal)
            .then(mount => {
                this.plugins = mount
                this.runtime.config.acpArgs = [...this.playgroundArgs, '--patch', mount.patch]
            })
            .catch(error => {
                this.pluginSetup = undefined
                throw error
            })
        await this.pluginSetup
    }

    get ready() { return !this.shutdown.signal.aborted && (!this.preparePlugins || !!this.plugins) }

    async dispose() {
        this.shutdown.abort(new RuntimeError('runtime is shutting down', { code: 'shutting_down', statusCode: 503 }))
        await this.pluginSetup?.catch(() => {})
        try {
            await Promise.all([this.runtime.dispose(), this.projectRuntime?.dispose()])
        } finally {
            await this.plugins?.dispose()
        }
    }

    async runTurn(request: HarnessRequest, signal?: AbortSignal) {
        let input
        try {
            const merged: Record<string, unknown> = { ...request.options, ...request }
            // Only transports assign DSH IDs. Never accept one from payload options.
            if (request.assignedSessionId === undefined) delete merged.assignedSessionId
            else merged.assignedSessionId = request.assignedSessionId
            input = normalizePayload(merged)
        } catch (cause) {
            throw new RuntimeError(cause instanceof Error ? cause.message : 'Invalid turn request',
                { code: 'invalid_request', statusCode: 400, cause })
        }
        const monitoring = readMonitoringContext()
        const scope = await this.selectScope(monitoring.projectId ?? null, signal)
        const monitoringEnv = this.monitoringEnv(monitoring)
        const turn = await scope.runtime.runTurn(input, signal, { turnControl: true, monitoringEnv })
            .catch(error => { throw toRuntimeError(error) })
        return {
            ...turn,
            events: (async function* () {
                for await (const event of turn.events) {
                    if (event.type !== 'error' && event.type !== 'run_finished') yield project(event)
                }
            })(),
        }
    }

    /** Start one Managed Chat execution. The signal is owned by the execution, not the SSE response. */
    async runManagedTurn(request: ManagedChatTurn, signal: AbortSignal) {
        const monitoring = readMonitoringContext()
        const scope = await this.selectScope(monitoring.projectId ?? null, signal)
        const workspace = scope.runtime.config.workspaceCwd
        const cwd = request.cwd === undefined ? undefined : await resolveProjectDir(workspace, request.cwd)
        const monitoringEnv = this.monitoringEnv(monitoring)
        const key = managedChatSessionKey(request.principal, request.sessionId)
        // userId never changes the DSH conversation. It only selects this turn's
        // memory actor when a trusted gateway has authenticated the caller.
        const memoryActorId = !this.memoryActorIdLocked && scope.memoryUserIsolationEnabled &&
            request.authMode === 'trusted_gateway' ? request.userId : undefined
        return scope.runtime.runTurn({ sessionId: key, assignedSessionId: request.sessionId, prompt: request.query, cwd },
            signal, { requestId: request.requestId,
                resolveCwd: async directory => directory === cwd ? cwd : resolveProjectDir(workspace, directory),
                committedTextOnly: true,
                interactivePermissions: true, turnControl: true, skills: request.skills, memoryActorId, monitoringEnv })
            .catch(error => { throw toRuntimeError(error) })
    }

    async runAgui(sessionId: string, assignedSessionId: string, prompt: string, signal: AbortSignal, committedTextOnly: boolean) {
        const monitoring = readMonitoringContext()
        const { runtime } = await this.selectScope(monitoring.projectId ?? null, signal)
        // Only an already permitted operation may be delegated to the UI.
        // Reject, cancel and external callback decisions stay with the deployment.
        const interactivePermissions = runtime.config.permission.mode === 'allow'
        return runtime.runTurn({ sessionId, assignedSessionId, prompt }, signal, {
            turnControl: true, interactivePermissions, committedTextOnly, monitoringEnv: this.monitoringEnv(monitoring),
        })
    }

    async runPlayground(body: ManagedAgentPlaygroundRequest, requestId: string, signal: AbortSignal,
        authMode: ProtocolAuthMode = 'bearer_token', committedTextOnly = false) {
        const execution = AbortSignal.any([signal, this.shutdown.signal])
        execution.throwIfAborted()
        // Only the transport's configured authentication mode can delegate resource authorization to the gateway.
        if (authMode !== 'trusted_gateway' && hasPlaygroundResourceOverrides(body)) {
            throw new RuntimeError('Playground resource overrides require a trusted gateway', {
                code: 'playground_gateway_authorization_required', statusCode: 403,
            })
        }
        return runPlaygroundTurn(body, {
            defaults: async () => {
                const inherited = this.prepareCredentials && await this.preparePlaygroundDefaults?.({
                    model: body.model_config === undefined,
                    mcp: body.tools?.mcp_config === undefined,
                    browser: body.tools?.browser === undefined,
                    // The general interpreter plugin is disabled in Playground.
                    codeInterpreter: false,
                }, execution)
                // Playground always derives from the deployment runtime, never the project runtime.
                return { ...this.runtime.config, acpArgs: this.playgroundArgs, ...inherited }
            },
            provider: this.playgroundCredentials,
            committedTextOnly,
            requestId,
            signal: execution,
        })
    }

    private async selectScope(projectId: string | null, signal?: AbortSignal): Promise<RequestScope> {
        if (this.preparePlugins && !this.plugins) {
            // Cancelling a turn must not cancel a shared deployment download.
            signal?.throwIfAborted()
            await waitForCredentialSetup(this.start(), signal ?? this.shutdown.signal)
        }
        if (!projectId) {
            await this.ensureCredentials(this.runtime, deploymentCredentials, undefined, signal)
            return { runtime: this.runtime, memoryUserIsolationEnabled: this.memoryUserIsolationEnabled }
        }
        if (this.boundProjectId !== undefined && this.boundProjectId !== projectId) {
            throw new RuntimeError('This runtime is already bound to a different project', {
                code: 'project_conflict', statusCode: 409,
            })
        }
        if (!this.prepareProject) {
            throw new RuntimeError('AgentArts project resolution is unavailable', {
                code: 'project_unavailable', statusCode: 502,
            })
        }
        const scoping = await this.ensureProject(projectId, signal)
        this.projectRuntime ??= new AcpRuntime(this.projectConfig(scoping), true)
        await this.ensureCredentials(this.projectRuntime, projectCredentials, scoping, signal)
        return {
            runtime: this.projectRuntime,
            // Project binding replaces the deployment memory gate: a project with no
            // memory has no per-user memory actor, even when the agent had one.
            memoryUserIsolationEnabled: scoping.memory !== undefined,
        }
    }

    private projectConfig(scoping: ProjectScoping): RuntimeConfig {
        let acpEnv = applyProjectKnowledgeBases(this.runtime.config.acpEnv, scoping.knowledgeBases)
        acpEnv = applyProjectMemory(acpEnv, scoping.memory)
        return { ...this.runtime.config, acpEnv }
    }

    private async ensureProject(projectId: string, signal?: AbortSignal): Promise<ProjectScoping> {
        if (this.projectSetupId !== undefined && this.projectSetupId !== projectId) {
            // The pending id is assigned before the first await, so a cancelled or
            // concurrent request can never receive another project's in-flight result.
            throw new RuntimeError('A different project is already being resolved', {
                code: 'project_conflict', statusCode: 409,
            })
        }
        if (this.projectScoping) return this.projectScoping
        this.shutdown.signal.throwIfAborted()
        const cancelled = () => new RuntimeError('round cancelled before prompt', { code: 'cancelled', statusCode: 499 })
        if (signal?.aborted) throw cancelled()

        this.projectSetupId ??= projectId
        this.projectSetup ??= this.prepareProject!(projectId, this.shutdown.signal)
            .then(scoping => {
                if (this.projectSetupId !== projectId) {
                    throw new RuntimeError('Project resolution changed while it was in flight', {
                        code: 'project_conflict', statusCode: 409,
                    })
                }
                this.shutdown.signal.throwIfAborted()
                this.boundProjectId = projectId
                this.projectScoping = scoping
                return scoping
            })
            .catch(error => {
                if (error instanceof ProjectError) {
                    throw new RuntimeError('AgentArts project unavailable', {
                        code: error.notFound ? 'project_not_found' : 'project_unavailable',
                        statusCode: error.notFound ? 404 : 502,
                        cause: error,
                    })
                }
                throw error
            })
            .finally(() => {
                this.projectSetup = undefined
                this.projectSetupId = undefined
            })

        try {
            if (signal) return await waitForCredentialSetup(this.projectSetup, signal)
            return await this.projectSetup
        } catch (error) {
            if (signal?.aborted) throw cancelled()
            throw error
        }
    }

    private async ensureCredentials(runtime: AcpRuntime, selection: DeploymentCredentialSelection,
        scoping: ProjectScoping | undefined, signal?: AbortSignal): Promise<void> {
        if (!this.prepareCredentials) return
        const state = this.credentialStates.get(runtime) ?? { resolved: false }
        this.credentialStates.set(runtime, state)
        if (state.resolved) return
        if (this.requiresCredentials && !this.requiresCredentials(selection)) {
            // A project can replace the only provider-backed resource (the agent
            // memory), in which case no WAT is needed for the remaining resources.
            state.resolved = true
            return
        }
        this.shutdown.signal.throwIfAborted()
        const cancelled = () => new RuntimeError('round cancelled before prompt', { code: 'cancelled', statusCode: 499 })
        if (signal?.aborted) throw cancelled()

        const workloadAccessToken = requireDeploymentWorkloadAccessToken()
        // Concurrent turns of one scope share the attempt. A failed attempt can be retried.
        state.setup ??= this.prepareCredentials(workloadAccessToken, this.shutdown.signal, selection)
            .then(config => {
                this.shutdown.signal.throwIfAborted()
                let acpEnv = config.acpEnv
                if (scoping) {
                    acpEnv = applyProjectKnowledgeBases(acpEnv, scoping.knowledgeBases)
                    acpEnv = applyProjectMemory(acpEnv, scoping.memory)
                }
                Object.assign(runtime.config, config, { acpEnv })
                state.resolved = true
            })
            .finally(() => { state.setup = undefined })

        try {
            if (signal) await waitForCredentialSetup(state.setup, signal)
            else await state.setup
        } catch (error) {
            if (signal?.aborted) throw cancelled()
            throw error
        }
    }

    private monitoringEnv(context: MonitoringContext): Record<string, string> {
        const line = `project=${context.projectId ?? ''} workspace=${context.workspaceId ?? ''} ` +
            `user=${context.userId ?? ''} channel=${context.channelId ?? ''}`
        if (line !== this.lastMonitoringLog) {
            console.log(`[agentarts] monitoring context: ${line}`)
            this.lastMonitoringLog = line
        }
        return applyMonitoringContext({}, context)
    }
}
