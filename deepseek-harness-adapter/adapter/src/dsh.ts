import { AsyncLocalStorage } from 'node:async_hooks'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { AgentArtsRuntimeContext, FileProtocolStorage, ProtocolHttpError, protocolFingerprint,
    type ExecutionPrincipal } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import { AcpRuntime, normalizePayload, project, RuntimeError, toRuntimeError,
    type TurnHandle, type TurnOptions, type TurnRequest } from '@agentarts/harness-dsh-runtime'
import type { HostedDshConfig } from './acp-config.js'
import { waitForCredentialSetup } from './credential.js'
import type { EventStoreRunner } from './event-store.js'
import { wsRounds } from './handlers/harness-ws.js'
import { alignedSessionKey, ManagedChatSessions, managedChatSessionKey, requirePlatformSessionId } from './managed-chat-sessions.js'
import { deploymentPrincipal } from './protocol-options.js'
import type { HarnessRequest, HarnessRunner } from './runner.js'

interface ManagedChatTurn {
    principal: ExecutionPrincipal
    sessionId: string
    requestId: string
    query: string
    skills?: readonly string[]
    trustedGateway?: boolean
    /** Requested project directory, resolved within the configured workspace. */
    cwd?: string
}

interface WebSocketTurn {
    request: HarnessRequest
    header: string | null | undefined
    events: EventStoreRunner
}

type RunManagedSession = (id: string, request: TurnRequest, signal: AbortSignal | undefined, options?: TurnOptions) => Promise<TurnHandle>

type ProtocolAdmission =
    | { kind: 'legacy' }
    | { kind: 'managed'; id: string; open: RunManagedSession; namespace: string }
    | { kind: 'failed'; error: ProtocolHttpError }

class HostedDshRuntime extends AcpRuntime {
    get lastManagedCapability(): boolean | undefined { return this.lastManagedSessionCapability }

    async withManagedConnection<T>(trustedGateway: boolean, signal: AbortSignal | undefined,
        run: (open?: RunManagedSession) => Promise<T>): Promise<T> {
        const client = trustedGateway ? await this.managedSessionClient(signal) : undefined
        return run(client && ((sessionId, request, turnSignal, options) =>
            this.executeTurn(request, turnSignal, options, { client, sessionId })))
    }
}

function alignWebSocketRequest(request: HarnessRequest, header: string | null | undefined): HarnessRequest {
    const id = requirePlatformSessionId(header)
    const body = request.options
    if (body?.acpSessionId !== undefined || (body?.sessionId !== undefined && body.sessionId !== id)) {
        throw new RuntimeError('The session is assigned by X-Hw-Agentarts-Session-Id', {
            code: 'invalid_request', statusCode: 400,
        })
    }
    return { ...request, sessionId: id }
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

export class DshRunner implements HarnessRunner {
    readonly runtime: AcpRuntime
    private readonly hostedRuntime: HostedDshRuntime
    private prepareCredentials: HostedDshConfig['prepareCredentials']
    private credentialSetup?: Promise<void>
    private managedSessions?: ManagedChatSessions
    private readonly shutdown = new AbortController()
    private readonly protocolAdmission = new AsyncLocalStorage<ProtocolAdmission>()

    constructor({ prepareCredentials, ...config }: HostedDshConfig) {
        this.prepareCredentials = prepareCredentials
        this.hostedRuntime = new HostedDshRuntime(config, true)
        this.runtime = this.hostedRuntime
    }

    async start() {
        if (!this.prepareCredentials) await this.runtime.start()
    }

    // A deployment waiting for its first authenticated turn must be able to receive it.
    get ready() { return !this.shutdown.signal.aborted && (this.prepareCredentials !== undefined || this.runtime.ready) }

    dispose() {
        this.shutdown.abort(new RuntimeError('runtime is shutting down', { code: 'shutting_down', statusCode: 503 }))
        return this.runtime.dispose()
    }

    async runTurn(request: HarnessRequest, signal?: AbortSignal) {
        return this.executeHarnessTurn(request, signal, input => this.runtime.runTurn(input, signal))
    }

    async runTrustedProtocolTurn(request: HarnessRequest, signal?: AbortSignal) {
        const admission = this.protocolAdmission.getStore()
        this.assertProtocolAdmission()
        return this.executeHarnessTurn(request, signal, input => admission?.kind === 'managed'
            ? this.runHostedTurn(input, admission.id, signal, admission.open)
            : this.runtime.runTurn(input, signal))
    }

    async withProtocolAdmission<T>(signal: AbortSignal, namespace: string, handle: () => T | Promise<T>): Promise<T> {
        const admission = await this.resolveProtocolAdmission(signal, namespace)
        return this.protocolAdmission.run(admission, handle)
    }

    trustedProtocolPrincipal(): ExecutionPrincipal {
        const admission = this.protocolAdmission.getStore()
        return admission?.kind === 'managed' ? {
            ...deploymentPrincipal,
            subject: protocolFingerprint([deploymentPrincipal.subject, admission.id]),
        } : deploymentPrincipal
    }

    protocolStorageScope(scope: string): string {
        this.assertProtocolAdmission()
        const admission = this.protocolAdmission.getStore()
        if (admission?.kind !== 'managed') return scope
        const principal = this.trustedProtocolPrincipal()
        if (scope !== protocolFingerprint([admission.namespace, principal.tenantId, principal.subject])) {
            throw new ProtocolHttpError(502, 'acp_error', 'Unexpected protocol storage scope')
        }
        // Keep the original persisted keys while exposing the scoped principal to the SDK's in-memory checks.
        const original = protocolFingerprint([admission.namespace, deploymentPrincipal.tenantId, deploymentPrincipal.subject])
        return protocolFingerprint([original, admission.id])
    }

    private assertProtocolAdmission(): void {
        const admission = this.protocolAdmission.getStore()
        if (admission?.kind === 'failed') throw admission.error
    }

    private async resolveProtocolAdmission(signal: AbortSignal, namespace: string): Promise<ProtocolAdmission> {
        try {
            await this.ensureCredentials(signal)
            return await this.hostedRuntime.withManagedConnection<ProtocolAdmission>(true, signal, async open => open
                ? { kind: 'managed', id: requirePlatformSessionId(AgentArtsRuntimeContext.getSessionId()), open, namespace }
                : { kind: 'legacy' })
        } catch (error) {
            const failure = toRuntimeError(error)
            // SDKs sanitize errors thrown by authenticators. Report admission failures through their storage path.
            return { kind: 'failed', error: new ProtocolHttpError(failure.statusCode, failure.code, failure.message) }
        }
    }

    async runWebSocketTurn({ request, header, events }: WebSocketTurn, signal?: AbortSignal) {
        const previousMode = this.hostedRuntime.lastManagedCapability
        if (!this.runtime.ready && request.eventId && previousMode !== undefined) {
            const resolved = previousMode ? alignWebSocketRequest(request, header) : request
            const replay = await events.replayCompleted(resolved)
            if (replay) return wsRounds({ runTurn: async () => replay }).run(resolved, signal)
        }
        await this.ensureCredentials(signal)
        return this.hostedRuntime.withManagedConnection(true, signal, open => {
            if (!open) return wsRounds(events).run(request, signal)
            const resolved = alignWebSocketRequest(request, header)
            const rounds = wsRounds({ runTurn: (admitted, abort) => events.runAdmittedTurn(admitted, abort,
                (input, turnSignal) => this.executeHarnessTurn(input, turnSignal,
                    turn => this.runHostedTurn(turn, resolved.sessionId, turnSignal, open))) })
            return rounds.run(resolved, signal)
        }).catch(error => { throw toRuntimeError(error) })
    }

    private runHostedTurn(input: TurnRequest, header: string | null | undefined, signal: AbortSignal | undefined,
        open: RunManagedSession | undefined): Promise<TurnHandle> {
        if (!open) return this.runtime.runTurn(input, signal)
        const id = requirePlatformSessionId(header)
        const workspace = this.runtime.config.workspaceCwd
        return open(id, { ...input, sessionId: alignedSessionKey(deploymentPrincipal, id) }, signal,
            { resolveCwd: directory => resolveProjectDir(workspace, directory) })
    }

    private async executeHarnessTurn(request: HarnessRequest, signal: AbortSignal | undefined,
        execute: (input: TurnRequest) => Promise<TurnHandle>) {
        let input
        try {
            input = normalizePayload({ ...request.options, ...request })
        } catch (cause) {
            throw new RuntimeError(cause instanceof Error ? cause.message : 'Invalid turn request',
                { code: 'invalid_request', statusCode: 400, cause })
        }
        await this.ensureCredentials(signal)
        const turn = await execute(input).catch(error => { throw toRuntimeError(error) })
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
        const workspace = this.runtime.config.workspaceCwd
        const cwd = request.cwd === undefined ? undefined : await resolveProjectDir(workspace, request.cwd)
        await this.ensureCredentials(signal)
        return this.hostedRuntime.withManagedConnection(request.trustedGateway === true, signal, open => {
            const keyFor = open ? alignedSessionKey : managedChatSessionKey
            const key = keyFor(request.principal, request.sessionId)
            const input = { sessionId: key, prompt: request.query, cwd }
            const options: TurnOptions = { requestId: request.requestId,
                resolveCwd: async directory => directory === cwd ? cwd : resolveProjectDir(workspace, directory),
                committedTextOnly: true,
                interactivePermissions: true, turnControl: true, skills: request.skills }
            return open ? open(requirePlatformSessionId(request.sessionId), input, signal, options)
                : this.runtime.runTurn(input, signal, { ...options, sessionStore: this.getManagedSessions() })
        }).catch(error => { throw toRuntimeError(error) })
    }

    getManagedSession(principal: ExecutionPrincipal, sessionId: string) {
        return this.getManagedSessions().get(managedChatSessionKey(principal, sessionId))
    }

    private getManagedSessions() {
        return this.managedSessions ??= new ManagedChatSessions(new FileProtocolStorage(
            join(this.runtime.config.acpEnv.AGENTRUN_DIR ?? '.', '.agentarts-managed-chat'),
        ))
    }

    private async ensureCredentials(signal?: AbortSignal): Promise<void> {
        if (!this.prepareCredentials) return
        this.shutdown.signal.throwIfAborted()
        const cancelled = () => new RuntimeError('round cancelled before prompt', { code: 'cancelled', statusCode: 499 })
        if (signal?.aborted) throw cancelled()

        const workloadAccessToken = AgentArtsRuntimeContext.getWorkloadAccessToken()
        if (!workloadAccessToken) {
            throw new RuntimeError('A workload access token is required to resolve deployment credentials', {
                code: 'missing_workload_access_token', statusCode: 401,
            })
        }
        // Concurrent authenticated turns share the attempt. A failed attempt leaves the next turn free to retry.
        this.credentialSetup ??= this.prepareCredentials(workloadAccessToken, this.shutdown.signal)
            .then(config => {
                this.shutdown.signal.throwIfAborted()
                Object.assign(this.runtime.config, config)
                this.prepareCredentials = undefined
            })
            .finally(() => { this.credentialSetup = undefined })

        try {
            if (signal) await waitForCredentialSetup(this.credentialSetup, signal)
            else await this.credentialSetup
        } catch (error) {
            if (signal?.aborted) throw cancelled()
            throw error
        }
    }
}
