import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgentArtsRuntimeContext } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import { AcpRuntime, loadConfig } from '@agentarts/harness-dsh-runtime'
import { expect, it, vi } from 'vitest'
import { loadHostedDshConfig, type HostedDshConfig } from '../src/acp-config.js'
import { DshRunner } from '../src/dsh.js'
import { ProjectError, type ProjectScoping } from '../src/project-client.js'

const acp = fileURLToPath(new URL('../../runtime/test/fixtures/fake-acp.mjs', import.meta.url))
const projectScoping: ProjectScoping = {
    memory: {
        spaceId: 'project-space', name: 'Project memory',
        endpoint: 'memory.cn-north-4.huaweicloud-agentarts.com', authType: 'iam',
    },
    knowledgeBases: [{ id: 'project-kb', name: 'Project KB', auth_type: 'IAM', endpoint: 'kb.example.com' }],
}

function turnResult(sessionId: string) {
    return {
        events: (async function* () {})(),
        result: Promise.resolve({ ok: true, output: 'ok', thought: '', stopReason: 'end_turn',
            sessionId, acpSessionId: sessionId, cwd: '/workspace', error: null }),
        cancel() {},
        answerPermission() { return true },
    }
}

async function inContext(values: { project?: string; workspace?: string; user?: string; channel?: string },
    run: () => Promise<void>): Promise<void> {
    await AgentArtsRuntimeContext.runInNewContext(async () => {
        if (values.project !== undefined) AgentArtsRuntimeContext.setProjectId(values.project)
        if (values.workspace !== undefined) AgentArtsRuntimeContext.setWorkspaceId(values.workspace)
        if (values.user !== undefined) AgentArtsRuntimeContext.setUserId(values.user)
        if (values.channel !== undefined) AgentArtsRuntimeContext.setChannelId(values.channel)
        await run()
    })
}

it('starts project ACP lazily and keeps Playground on the deployment resources', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'project-scope-'))
    const projectSnapshot = join(dir, 'project.json')
    const playgroundSnapshot = join(dir, 'playground.json')
    const config = await loadHostedDshConfig({
        DSH_ACP_COMMAND: process.execPath, DSH_ACP_ARGS: JSON.stringify(acp),
        DSH_AGENT_CWD: dir, AGENTRUN_DIR: dir,
        agent_metadata: JSON.stringify({
            model_config: { name: 'inline-model', api_key: 'inline-key' },
            memory_config: { id: 'agent-space', api_key: 'agent-memory-key',
                public_access: { domain_name: 'agent-memory.example.com' } },
            knowledge_config: [{ id: 'agent-kb', name: 'Agent KB', auth_type: 'IAM', endpoint: 'agent-kb.example.com' }],
        }),
    })
    config.acpEnv.FAKE_ACP_ENV_SNAPSHOT = projectSnapshot
    config.acpEnv.FAKE_ACP_PLAYGROUND_SNAPSHOT = playgroundSnapshot
    config.acpEnv.FAKE_ACP_MONITOR_SNAPSHOT = join(dir, 'monitor.json')
    config.acpEnv.FAKE_ACP_MODEL = 'inline-model'
    const prepareProject = vi.fn(async () => projectScoping)
    config.prepareProject = prepareProject
    const runner = new DshRunner(config)
    try {
        await runner.start()
        expect(runner.runtime.ready).toBe(false)
        await inContext({ project: 'project-1', workspace: 'workspace-1', user: 'alice', channel: 'web' }, async () => {
            await (await runner.runTurn({ sessionId: 'project-turn', prompt: 'hello' })).result
        })
        expect(prepareProject).toHaveBeenCalledTimes(1)
        const launched = JSON.parse(await readFile(projectSnapshot, 'utf8'))
        expect(launched).toMatchObject({
            memorySpace: 'project-space', memoryAuthType: 'iam',
            knowledgeBases: JSON.stringify(projectScoping.knowledgeBases),
            monitoring: {},
        })
        expect(launched.monitoring).toEqual({})
        expect(JSON.parse(await readFile(join(dir, 'monitor.json'), 'utf8'))).toMatchObject({
            AGENTARTS_AGENT_PROJECT_ID: 'project-1', AGENTARTS_WORKSPACE_ID: 'workspace-1',
            AGENTARTS_USER_ID: 'alice', AGENTARTS_CHANNEL_ID: 'web',
        })
        expect(launched.memoryApiKey).toBeUndefined()
        expect(runner.runtime.config.acpEnv.AGENTARTS_MEMORY_SPACE_ID).toBe('agent-space')
        expect(runner.runtime.config.acpEnv.DSH_KNOWLEDGE_BASE_CONFIG).toContain('agent-kb')

        // A following project request updates the monitoring context for that turn.
        const monitorSnapshot = join(dir, 'monitor.json')
        await inContext({ project: 'project-1', workspace: 'workspace-1', user: 'bob', channel: 'mobile' }, async () => {
            await (await runner.runTurn({ sessionId: 'project-turn', prompt: 'again' })).result
        })
        expect(JSON.parse(await readFile(monitorSnapshot, 'utf8'))).toMatchObject({
            AGENTARTS_USER_ID: 'bob', AGENTARTS_CHANNEL_ID: 'mobile',
        })

        // Debugging has no project header and must not inherit the project runtime config.
        const playground = await runner.runPlayground({
            query: 'hello', model_config: { name: 'debug-model', base_url: 'https://debug.example/v1' },
        }, 'debug-turn', AbortSignal.timeout(10_000), 'trusted_gateway')
        expect(await playground.result).toMatchObject({ ok: true })
        const debug = JSON.parse(await readFile(playgroundSnapshot, 'utf8'))
        expect(debug).toMatchObject({ memorySpace: 'agent-space', knowledgeBases: expect.stringContaining('agent-kb') })
        expect(debug.memoryAuthType).not.toBe('iam')
        expect(debug.monitoring.AGENTARTS_AGENT_PROJECT_ID).toBeUndefined()
        expect(debug.monitoring.AGENTARTS_USER_ID).toBeUndefined()
    } finally {
        await runner.dispose()
        await rm(dir, { recursive: true, force: true })
    }
})

it('does not resolve the replaced agent memory credential for a project turn', async () => {
    const resolveApiKey = vi.fn(async () => 'should-not-be-used')
    const config = await loadHostedDshConfig({
        agent_metadata: JSON.stringify({
            model_config: { name: 'inline-model', api_key: 'inline-key' },
            memory_config: { id: 'agent-space', credential_provider_name: 'agent-memory-provider' },
        }),
    }, { resolveApiKey })
    const prepareProject = vi.fn(async () => projectScoping)
    config.prepareProject = prepareProject
    const runner = new DshRunner(config)
    const runTurn = vi.spyOn(AcpRuntime.prototype, 'runTurn')
        .mockImplementation(async function (this: AcpRuntime, request) {
            return turnResult(request.sessionId)
        })
    try {
        // No WAT is present: model/MCP are inline and project memory is IAM.
        await inContext({ project: 'project-1' }, async () => {
            await runner.runTurn({ sessionId: 'project-turn', prompt: 'hello' })
        })
        expect(prepareProject).toHaveBeenCalledTimes(1)
        expect(resolveApiKey).not.toHaveBeenCalled()

        // The deployment-scoped path still needs the agent memory credential.
        await expect(inContext({}, async () => {
            await runner.runTurn({ sessionId: 'agent-turn', prompt: 'hello' })
        })).rejects.toMatchObject({ code: 'missing_workload_access_token', statusCode: 401 })
    } finally {
        runTurn.mockRestore()
        await runner.dispose()
    }
})

it('binds project memory actors and monitoring values per request', async () => {
    const config = {
        ...loadConfig({}),
        memoryUserIsolationEnabled: false,
        prepareProject: vi.fn(async () => projectScoping),
    } satisfies HostedDshConfig
    const runner = new DshRunner(config)
    const calls: Array<{ memoryActorId?: string; monitoringEnv?: Record<string, string> }> = []
    const runTurn = vi.spyOn(AcpRuntime.prototype, 'runTurn')
        .mockImplementation(async function (this: AcpRuntime, request, _signal, options) {
            calls.push({ memoryActorId: options?.memoryActorId, monitoringEnv: options?.monitoringEnv })
            return turnResult(request.sessionId)
        })
    const principal = { tenantId: 'tenant', subject: 'client' }
    try {
        for (const user of ['alice', 'bob']) {
            await inContext({ project: 'project-1', user, channel: `channel-${user}` }, async () => {
                await runner.runManagedTurn({ principal, sessionId: `session-${user}`, requestId: user,
                    query: 'hello', userId: user, authMode: 'trusted_gateway' }, AbortSignal.timeout(2_000))
            })
        }
        expect(calls.map(call => call.memoryActorId)).toEqual(['alice', 'bob'])
        expect(calls.map(call => call.monitoringEnv?.AGENTARTS_USER_ID)).toEqual(['alice', 'bob'])
        expect(calls.map(call => call.monitoringEnv?.AGENTARTS_CHANNEL_ID)).toEqual(['channel-alice', 'channel-bob'])
    } finally {
        runTurn.mockRestore()
        await runner.dispose()
    }
})

it('never shares an in-flight resolution across different project ids', async () => {
    let resolveFirst!: (scoping: ProjectScoping) => void
    const prepareProject = vi.fn(() => new Promise<ProjectScoping>(resolve => { resolveFirst = resolve }))
    const runner = new DshRunner({ ...loadConfig({}), prepareProject })
    const runTurn = vi.spyOn(AcpRuntime.prototype, 'runTurn')
        .mockImplementation(async function (this: AcpRuntime, request) { return turnResult(request.sessionId) })
    const cancellation = new AbortController()
    try {
        const first = AgentArtsRuntimeContext.runInNewContext(async () => {
            AgentArtsRuntimeContext.setProjectId('project-1')
            await runner.runTurn({ sessionId: 'first', prompt: 'hello' }, cancellation.signal)
        })
        await vi.waitFor(() => expect(prepareProject).toHaveBeenCalledTimes(1))
        cancellation.abort()
        await expect(first).rejects.toMatchObject({ code: 'cancelled', statusCode: 499 })

        // The first caller was cancelled, but its query is still in flight. A
        // different id must not wait on or receive that eventual result.
        await expect(inContext({ project: 'project-2' }, async () => {
            await runner.runTurn({ sessionId: 'second', prompt: 'hello' })
        })).rejects.toMatchObject({ code: 'project_conflict', statusCode: 409 })
        expect(prepareProject).toHaveBeenCalledTimes(1)
        expect(runTurn).not.toHaveBeenCalled()

        resolveFirst(projectScoping)
        await new Promise(resolve => setImmediate(resolve))
        await expect(inContext({ project: 'project-2' }, async () => {
            await runner.runTurn({ sessionId: 'third', prompt: 'hello' })
        })).rejects.toMatchObject({ code: 'project_conflict', statusCode: 409 })
    } finally {
        resolveFirst?.(projectScoping)
        runTurn.mockRestore()
        await runner.dispose()
    }
})

it('fails the whole project request for non-IAM memory without starting a turn', async () => {
    const prepareProject = vi.fn(async () => {
        throw new ProjectError(502, 'unsupported_memory_auth', 'Project memory auth type api_key is unsupported')
    })
    const runner = new DshRunner({ ...loadConfig({}), prepareProject })
    const runTurn = vi.spyOn(AcpRuntime.prototype, 'runTurn')
    try {
        await expect(inContext({ project: 'project-1' }, async () => {
            await runner.runTurn({ sessionId: 'non-iam', prompt: 'must not run' })
        })).rejects.toMatchObject({ code: 'project_unavailable', statusCode: 502 })
        expect(prepareProject).toHaveBeenCalledTimes(1)
        expect(runTurn).not.toHaveBeenCalled()
    } finally {
        runTurn.mockRestore()
        await runner.dispose()
    }
})

it('clears a failed pending project binding so another id can retry', async () => {
    const prepareProject = vi.fn()
        .mockRejectedValueOnce(new Error('first failed'))
        .mockResolvedValueOnce(projectScoping)
    const runner = new DshRunner({ ...loadConfig({}), prepareProject })
    const runTurn = vi.spyOn(AcpRuntime.prototype, 'runTurn')
        .mockImplementation(async function (this: AcpRuntime, request) { return turnResult(request.sessionId) })
    try {
        await expect(inContext({ project: 'project-1' }, async () => {
            await runner.runTurn({ sessionId: 'first', prompt: 'hello' })
        })).rejects.toThrow('first failed')
        await inContext({ project: 'project-2' }, async () => {
            await runner.runTurn({ sessionId: 'second', prompt: 'hello' })
        })
        expect(prepareProject).toHaveBeenCalledTimes(2)
        expect(runTurn).toHaveBeenCalledTimes(1)
    } finally {
        runTurn.mockRestore()
        await runner.dispose()
    }
})
