import { zipSync } from 'fflate'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgentArtsRuntimeContext } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import { loadConfig } from '@agentarts/harness-dsh-runtime'
import { expect, it, vi } from 'vitest'
import { loadHostedDshConfig } from '../src/acp-config.js'
import { DshRunner } from '../src/dsh.js'
import { playgroundLimits } from '../src/playground-resources.js'
import { createPlaygroundRequestParser } from '@huaweicloud/agentarts-protocol-managed-chat'
import { runPlaygroundTurn } from '../src/playground.js'

const acp = fileURLToPath(new URL('../../runtime/test/fixtures/fake-acp.mjs', import.meta.url))
const mcpId = '15218c5b-1bdb-48b2-9b96-778febc821d4'
const model = { type: 'model', name: 'debug-model', endpoint: 'https://proxy.example/inference/v1',
    use_model_proxy: true, credential_provider_name: 'shared' }

const { createInterpreterClient, stopSession } = vi.hoisted(() => ({
    createInterpreterClient: vi.fn(), stopSession: vi.fn(async () => ({})),
}))
vi.mock('@huaweicloud/agentarts-sdk/sdk/service/tools-http', () => ({
    DataToolsHttpClient: class {
        constructor(region: string, endpoint: string, authType: string) {
            createInterpreterClient(region, endpoint, authType)
        }
        stopSession = stopSession
    },
}))

it('starts an isolated ACP turn with the selected resources and cleans up its files', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'playground-test-'))
    const snapshot = join(workspace, 'snapshot.json')
    const defaults = loadConfig({
        DSH_AGENT_CWD: workspace, AGENTRUN_DIR: workspace, DSH_ACP_COMMAND: process.execPath,
        DSH_ACP_ARGS: JSON.stringify(acp), DSH_SYSTEM_PROMPT: 'deployed prompt',
        AGENTRUN_ACP_MCP_SERVERS: JSON.stringify([{ name: 'deployed', type: 'http', url: 'https://deployed.example/mcp' }]),
    })
    defaults.acpEnv.FAKE_ACP_PLAYGROUND_SNAPSHOT = snapshot
    defaults.acpEnv.FAKE_ACP_EXPECT_MODEL_API_KEY = 'test-resource-key'
    vi.stubEnv('HUAWEICLOUD_SDK_AK', 'test-ak')
    vi.stubEnv('HUAWEICLOUD_SDK_SK', 'test-sk')
    const plugin = { name: '@example/code-linter', id: 'source/../plugin-secret', type: 'custom-tool',
        obs_url: 'https://test-bucket.obs.cn-north-4.myhuaweicloud.com/plugin.zip' }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(Buffer.from(zipSync({
        'code-linter/package.json': Buffer.from('{"main":"./dist/entry.mjs"}'),
        'code-linter/dist/entry.mjs': Buffer.from('export function apply() {}'),
    })))))
    const signal = AbortSignal.timeout(10_000)
    const resolveApiKey = vi.fn(async () => 'test-resource-key')
    try {
        const turn = await AgentArtsRuntimeContext.runInNewContext(() => {
            AgentArtsRuntimeContext.setWorkloadAccessToken('turn-wat')
            return runPlaygroundTurn({
                query: 'check prompt', plugins: [plugin], system_prompt: 'debug prompt', allowed_tools: [],
                model_config: { name: 'debug-model', base_url: 'https://proxy.example',
                    use_model_proxy: true, credential_provider_name: 'shared' },
                tools: {
                    mcp_config: [{ id: mcpId, name: 'debug-mcp',
                        endpoint: 'https://mcp.example/mcp', auth_type: 'api_key', credential_provider_name: 'shared' }],
                    browser: { name: 'debug-browser', endpoint: 'https://browser.example', credential_provider_name: 'shared' },
                    code_interpreter: { name: 'debug-interpreter', endpoint: 'https://code.example' },
                },
            }, { defaults: async () => defaults, provider: { resolveApiKey }, requestId: 'debug-turn', signal })
        })
        expect(await turn.result).toMatchObject({ ok: true, output: 'debug prompt' })
        expect(resolveApiKey).toHaveBeenCalledExactlyOnceWith('shared', 'turn-wat', expect.any(AbortSignal))
        const launch = JSON.parse(await readFile(snapshot, 'utf8'))
        expect(launch).toMatchObject({
            allowedTools: '[]', browser: 'debug-browser', interpreter: true,
            generalInterpreterEnabled: 'false',
            mcp: [{ name: 'debug-mcp', url: 'https://mcp.example/mcp', authenticated: true }],
        })
        expect(launch.patch).toContain('https://proxy.example/inference/v1')
        expect(launch.patch).toContain('playground-plugin-0')
        expect(launch.patch).toMatch(/\/plugins\/plugin-[^/]+\/dist\/entry.mjs/)
        expect(launch.patch).not.toContain('plugin-secret')
        expect(launch.patch).not.toContain('test-resource-key')
        expect(launch.sandbox).not.toBe(workspace)
        await expect(stat(launch.sandbox)).rejects.toMatchObject({ code: 'ENOENT' })
        expect(defaults.acpEnv.AGENTRUN_DIR).toBe(workspace)
        expect(defaults.deployedMcpServers?.map(server => server.name)).toEqual(['deployed'])
        expect(defaults.systemPrompt?.text).toBe('deployed prompt')
    } finally {
        vi.unstubAllGlobals()
        vi.unstubAllEnvs()
        await rm(workspace, { recursive: true, force: true })
    }
})

it('requires the request WAT before resolving a credential provider', async () => {
    const resolveApiKey = vi.fn()
    await expect(runPlaygroundTurn({
        query: 'debug', model_config: { name: model.name, base_url: model.endpoint,
            use_model_proxy: true, credential_provider_name: 'shared' },
    }, { defaults: async () => loadConfig({}), provider: { resolveApiKey }, requestId: 'debug-turn',
        signal: AbortSignal.timeout(2_000) })).rejects.toMatchObject({ statusCode: 401 })
    expect(resolveApiKey).not.toHaveBeenCalled()
})

it('rejects direct resource overrides before starting any credential lookup', async () => {
    const resolveApiKey = vi.fn()
    const defaults = vi.fn()
    const runner = new DshRunner({ ...loadConfig({}), preparePlaygroundDefaults: defaults }, { resolveApiKey })
    try {
        await expect(runner.runPlayground({ query: 'debug', model_config: {
            name: model.name, base_url: model.endpoint, credential_provider_name: 'shared',
        } }, 'debug-turn', AbortSignal.timeout(2_000))).rejects.toMatchObject({
            code: 'playground_gateway_authorization_required', statusCode: 403,
        })
        expect(defaults).not.toHaveBeenCalled()
        expect(resolveApiKey).not.toHaveBeenCalled()
    } finally {
        await runner.dispose()
    }
})

it.each([false, true])('skips replaced deployment credentials with or without a WAT (WAT present: %s)', async hasWat => {
    const workspace = await mkdtemp(join(tmpdir(), 'playground-defaults-'))
    const resolveApiKey = vi.fn(async (name: string) => {
        if (name === 'memory-provider') return 'memory-key'
        throw new Error('Default resource could not be resolved')
    })
    const config = await loadHostedDshConfig({
        DSH_AGENT_CWD: workspace, AGENTRUN_DIR: workspace, DSH_ACP_COMMAND: process.execPath,
        DSH_ACP_ARGS: JSON.stringify(acp),
        DSH_ACP_CHILD_ENV: JSON.stringify({ FAKE_ACP_PLAYGROUND_SNAPSHOT: join(workspace, 'snapshot.json') }),
        agent_metadata: JSON.stringify({
            model_config: { name: 'default-model', credential_provider_name: 'default-model-provider' },
            mcp_config: [{ id: 'default-mcp', endpoint: 'https://deployed.example/mcp', credential_provider_name: 'mcp-provider' }],
            ...(hasWat ? { memory_config: { id: 'inherited-memory', credential_provider_name: 'memory-provider' } } : {}),
        }),
    }, { resolveApiKey })
    const runner = new DshRunner(config, { resolveApiKey })
    const signal = AbortSignal.timeout(10_000)
    try {
        await AgentArtsRuntimeContext.runInNewContext(async () => {
            if (hasWat) AgentArtsRuntimeContext.setWorkloadAccessToken('request-wat')
            const turn = await runner.runPlayground({
                query: 'hello', model_config: { name: 'debug-model', base_url: 'http://127.0.0.1:8123/v1' },
                tools: { mcp_config: [] },
            }, 'debug-turn', signal, 'trusted_gateway')
            expect(await turn.result).toMatchObject({ ok: true })
            expect(resolveApiKey.mock.calls.map(([name]) => name)).toEqual(hasWat ? ['memory-provider'] : [])

            await expect(runner.runTurn({ prompt: 'normal', sessionId: 'normal' }, signal)).rejects.toMatchObject({
                statusCode: hasWat ? 502 : 401,
            })
            expect(runner.runtime.config.acpEnv.HUAWEICLOUD_SDK_MEMORY_API_KEY).toBeUndefined()
        })
    } finally {
        await runner.dispose()
        await rm(workspace, { recursive: true, force: true })
    }
})

it.each(['API_KEY', 'IAM'])('inherits the deployment interpreter unless explicitly replaced (%s)', async authType => {
    const workspace = await mkdtemp(join(tmpdir(), 'playground-ci-defaults-'))
    const snapshot = join(workspace, 'snapshot.json')
    const storage = { obs_bucket: [{ bucket_name: 'test-bucket', mount_path: '/mnt/data' }] }
    const resolveApiKey = vi.fn(async () => 'deployed-key')
    const config = await loadHostedDshConfig({
        DSH_AGENT_CWD: workspace, AGENTRUN_DIR: workspace, DSH_ACP_COMMAND: process.execPath,
        DSH_ACP_ARGS: JSON.stringify(acp),
        DSH_ACP_CHILD_ENV: JSON.stringify({ FAKE_ACP_PLAYGROUND_SNAPSHOT: snapshot }),
        agent_metadata: JSON.stringify({
            browser_config: { name: 'default-browser', endpoint: 'https://browser.example', auth_type: 'IAM' },
            code_interpreter_config: { name: 'default-ci', endpoint: 'https://ci.example', auth_type: authType,
                credential_provider_name: 'ci-provider', storage_config: storage },
        }),
    }, { resolveApiKey })
    const runner = new DshRunner(config, { resolveApiKey })
    const signal = AbortSignal.timeout(10_000)
    const body = { query: 'check prompt', system_prompt: 'debug prompt' }
    try {
        if (authType === 'API_KEY') {
            await expect(runner.runPlayground(body, 'no-wat', signal)).rejects.toMatchObject({
                code: 'missing_workload_access_token', statusCode: 401,
            })
            expect(resolveApiKey).not.toHaveBeenCalled()
        }
        await AgentArtsRuntimeContext.runInNewContext(async () => {
            if (authType === 'API_KEY') AgentArtsRuntimeContext.setWorkloadAccessToken('request-wat')
            const turn = await runner.runPlayground(body, 'inherit', signal)
            expect(await turn.result).toMatchObject({ ok: true, output: 'debug prompt' })
            const launch = JSON.parse(await readFile(snapshot, 'utf8'))
            expect(launch).toMatchObject({
                browser: 'default-browser', interpreter: false, generalInterpreterEnabled: 'true',
                codeInterpreterName: 'default-ci', codeInterpreterEndpoint: 'https://ci.example',
                codeInterpreterAuth: authType, codeInterpreterStorage: JSON.stringify(storage),
            })
            const key = authType === 'API_KEY' ? 'deployed-key' : undefined
            expect(launch.codeInterpreterApiKey).toBe(key)
            expect(launch.codeInterpreterSdkApiKey).toBe(key)
            expect(launch.patch).not.toContain('playground-code-interpreter.mjs')
            if (key) {
                expect(resolveApiKey).toHaveBeenCalledExactlyOnceWith('ci-provider', 'request-wat', expect.any(AbortSignal))
            } else expect(resolveApiKey).not.toHaveBeenCalled()

            const browserOnly = await runner.runPlayground({ ...body, tools: {
                browser: { name: 'debug-browser', endpoint: 'https://debug-browser.example' },
            } }, 'browser-only', signal, 'trusted_gateway')
            expect(await browserOnly.result).toMatchObject({ ok: true })
            const updated = JSON.parse(await readFile(snapshot, 'utf8'))
            expect(updated).toMatchObject({ browser: 'debug-browser', interpreter: false,
                generalInterpreterEnabled: 'true', codeInterpreterName: 'default-ci' })
            expect(updated.codeInterpreterApiKey).toBe(key)
        })

        // An explicit IAM override must not require the deployment's WAT or expose its credentials.
        resolveApiKey.mockClear()
        const replaced = await runner.runPlayground({ ...body, tools: {
            code_interpreter: { name: 'debug-ci', endpoint: 'https://debug-ci.example' },
        } }, 'override', signal, 'trusted_gateway')
        expect(await replaced.result).toMatchObject({ ok: true })
        const launch = JSON.parse(await readFile(snapshot, 'utf8'))
        expect(launch).toMatchObject({ browser: 'default-browser', interpreter: true, generalInterpreterEnabled: 'false' })
        expect(launch.patch).toContain('playground-code-interpreter.mjs')
        for (const key of ['codeInterpreterName', 'codeInterpreterEndpoint', 'codeInterpreterAuth',
            'codeInterpreterStorage', 'codeInterpreterApiKey', 'codeInterpreterSdkApiKey']) {
            expect(launch[key]).toBeUndefined()
        }
        expect(resolveApiKey).not.toHaveBeenCalled()
        expect(runner.runtime.config.acpEnv.DSH_AGENTARTS_CODE_INTERPRETER_ENABLED).toBe('true')
        expect(runner.runtime.config.acpEnv.DSH_AGENTARTS_CODE_INTERPRETER_API_KEY).toBeUndefined()
    } finally {
        await runner.dispose()
        await rm(workspace, { recursive: true, force: true })
    }
})

it.each(['hello', 'permission'])('stops the interpreter session after a Playground turn (prompt: %s)', async query => {
    const workspace = await mkdtemp(join(tmpdir(), 'playground-interpreter-'))
    const defaults = loadConfig({
        DSH_AGENT_CWD: workspace, AGENTRUN_DIR: workspace, DSH_ACP_COMMAND: process.execPath, DSH_ACP_ARGS: JSON.stringify(acp),
    })
    defaults.acpEnv.FAKE_ACP_INTERPRETER_SESSION_ID = 'debug-session-1'
    createInterpreterClient.mockClear()
    stopSession.mockClear()
    const useApiKey = query === 'permission'
    const resolveApiKey = vi.fn(async () => 'interpreter-key')
    try {
        const turn = await AgentArtsRuntimeContext.runInNewContext(() => {
            if (useApiKey) AgentArtsRuntimeContext.setWorkloadAccessToken('request-wat')
            return runPlaygroundTurn({ query, tools: {
                code_interpreter: { name: 'debug-interpreter', endpoint: 'https://code.example/',
                    ...(useApiKey ? { credential_provider_name: 'shared' } : {}) },
            } }, { defaults: async () => defaults, provider: { resolveApiKey },
                requestId: 'debug-turn', signal: AbortSignal.timeout(10_000) })
        })
        if (useApiKey) {
            for await (const event of turn.events) {
                if (event.type !== 'permission_request') continue
                expect(stopSession).not.toHaveBeenCalled()
                turn.cancel()
                break
            }
        }
        const result = await turn.result
        expect(result.ok).toBe(!useApiKey)
        if (useApiKey) expect(result.stopReason).toBe('cancelled')
        expect(createInterpreterClient).toHaveBeenCalledExactlyOnceWith(
            expect.any(String), 'https://code.example', useApiKey ? 'API_KEY' : 'IAM',
        )
        expect(stopSession).toHaveBeenCalledExactlyOnceWith(
            'debug-interpreter', 'debug-session-1', useApiKey ? 'interpreter-key' : undefined,
        )
    } finally {
        await rm(workspace, { recursive: true, force: true })
    }
})

it('clears replaced browser settings and stray keys when no interpreter is configured', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'playground-resource-reset-'))
    const snapshot = join(workspace, 'snapshot.json')
    const defaults = loadConfig({
        DSH_AGENT_CWD: workspace, AGENTRUN_DIR: workspace, DSH_ACP_COMMAND: process.execPath,
        DSH_ACP_ARGS: JSON.stringify(acp),
    })
    Object.assign(defaults.acpEnv, {
        FAKE_ACP_PLAYGROUND_SNAPSHOT: snapshot,
        DSH_AGENTARTS_BROWSER_ID: 'browser-a',
        DSH_AGENTARTS_BROWSER_STORAGE_CONFIG: '{"mount_path":"/mnt/a"}',
        DSH_AGENTARTS_BROWSER_API_KEY: 'key-a',
        HUAWEICLOUD_SDK_BROWSER_API_KEY: 'sdk-key-a',
        DSH_AGENTARTS_CODE_INTERPRETER_API_KEY: 'ci-key-a',
        HUAWEICLOUD_SDK_CODE_INTERPRETER_API_KEY: 'ci-sdk-key-a',
        AGENTARTS_PLAYGROUND_INTERPRETER: '{"stale":true}',
    })
    const resolveApiKey = vi.fn()
    try {
        const turn = await runPlaygroundTurn({
            query: 'hello', tools: { browser: { name: 'browser-b', endpoint: 'https://browser-b.example' } },
        }, { defaults: async () => defaults, provider: { resolveApiKey },
            requestId: 'resource-reset', signal: AbortSignal.timeout(10_000) })
        expect(await turn.result).toMatchObject({ ok: true })
        const launch = JSON.parse(await readFile(snapshot, 'utf8'))
        expect(launch).toMatchObject({
            browser: 'browser-b', interpreter: false, generalInterpreterEnabled: 'false',
        })
        for (const key of ['browserId', 'browserStorage', 'browserSdkApiKey',
            'codeInterpreterApiKey', 'codeInterpreterSdkApiKey']) {
            expect(launch[key], `${key} must not leak from resource A`).toBeUndefined()
        }
        expect(launch.browserApiKey).toBe('')
        expect(resolveApiKey).not.toHaveBeenCalled()
    } finally {
        await rm(workspace, { recursive: true, force: true })
    }
})

it('compiles per-host nonnegative resource limits without changing SDK defaults', () => {
    const limits = playgroundLimits({ AGENTARTS_PLAYGROUND_MAX_PLUGINS: '100',
        AGENTARTS_PLAYGROUND_MAX_SKILLS: '101', AGENTARTS_PLAYGROUND_MAX_MCP_SERVERS: '102',
        AGENTARTS_PLAYGROUND_MAX_ALLOWED_TOOLS: '0' })
    expect(limits).toEqual({ maxPlugins: 100, maxSkills: 101, maxMcpServers: 102, maxAllowedTools: 0 })
    const parse = createPlaygroundRequestParser(limits)
    const plugins = Array.from({ length: 100 }, (_, i) => ({ name: '@test/p' + i,
        obs_url: 'https://demo.obs.cn-north-4.myhuaweicloud.com/' + i + '.zip' }))
    expect(parse({ query: 'test', plugins }).plugins).toHaveLength(100)
    expect(() => parse({ query: 'test', allowed_tools: ['bash'] })).toThrow()
    expect(() => createPlaygroundRequestParser()({ query: 'test', plugins: plugins.slice(0, 11) })).toThrow()
    expect(() => playgroundLimits({ AGENTARTS_PLAYGROUND_MAX_PLUGINS: '-1' })).toThrow()
})

it('reports credential failure counts without the provider, token, error or prompt', async () => {
    const logs = vi.spyOn(console, 'info').mockImplementation(() => {})
    vi.stubEnv('AGENTARTS_REASONING_DIAGNOSTICS', 'true')
    try {
        await expect(AgentArtsRuntimeContext.runInNewContext(() => {
            AgentArtsRuntimeContext.setWorkloadAccessToken('private-wat')
            return runPlaygroundTurn({ query: 'private-query', model_config: {
                name: 'test', base_url: model.endpoint, credential_provider_name: 'private-name',
            } }, { defaults: async () => loadConfig({}), requestId: 'private-request', signal: AbortSignal.timeout(5000),
                provider: { resolveApiKey: async () => { throw new Error('private-error') } } })
        })).rejects.toMatchObject({ statusCode: 502 })
        expect(logs.mock.calls.filter(([tag]) => tag === '[reasoning-diagnostics]')).toEqual([
            ['[reasoning-diagnostics]', { stage: 'credentials', wat: true, requested: 1, resolved: 0, timeout: false }],
        ])
    } finally {
        logs.mockRestore()
        vi.unstubAllEnvs()
    }
})
