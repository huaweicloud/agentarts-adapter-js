import { on, once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgentArtsRuntimeContext, FileProtocolStorage, protocolFingerprint } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import { expect, it, vi } from 'vitest'
import WebSocketClient from 'ws'
import { startHostedHarness } from '../src/app.js'
import { loadHostedDshConfig } from '../src/acp-config.js'
import { DshRunner } from '../src/dsh.js'
import { ManagedChatSessions, managedChatSessionKey } from '../src/managed-chat-sessions.js'
import { createManagedChatAuthenticator } from '../src/protocol-options.js'
import type { HarnessRunner } from '../src/runner.js'

it('hosts a non-DSH runner and shuts it down once with an idle websocket', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hosted-runner-'))
    vi.stubEnv('AGENTARTS_EVENT_STORAGE_DIR', dir)
    for (const name of ['AGENTARTS_PROTOCOL_TOKEN', 'A2A_PORT', 'AGENTARTS_PROTOCOL_PUBLIC_ORIGIN', 'AGENTARTS_PROTOCOL_STORAGE_DIR']) {
        vi.stubEnv(name, '')
    }
    const dispose = vi.fn(async () => {})
    const receivedTokens: Array<string | null> = []
    const runner: HarnessRunner = { ready: true, async start() {}, dispose,
        async runTurn(request) {
            receivedTokens.push(AgentArtsRuntimeContext.getWorkloadAccessToken())
            return { events: (async function* () {})(), cancel() {},
                result: Promise.resolve({ ok: true, sessionId: request.sessionId, output: request.prompt, stopReason: 'end_turn', error: null }) }
        },
    }
    const service = startHostedHarness(runner, { host: '127.0.0.1', port: 0, maxConcurrency: 1 })
    try {
        await once(service.main, 'listening')
        const port = (service.main.address() as { port: number }).port
        const ws = new WebSocketClient('ws://127.0.0.1:' + port + '/ws', {
            headers: { 'X-HW-AgentGateway-Workload-Access-Token': 'identity-wat' },
        })
        await once(ws, 'open')
        const frames = on(ws, 'message', { signal: AbortSignal.timeout(5000) })
        ws.send(JSON.stringify({ prompt: 'from another harness' }))
        for await (const [data] of frames) {
            const frame = JSON.parse(String(data))
            if (frame.type !== 'final') continue
            expect(frame.text).toBe('from another harness')
            break
        }
        expect(receivedTokens).toEqual(['identity-wat'])
        const base = 'http://127.0.0.1:' + port
        expect((await fetch(base + '/invocations', { method: 'POST', body: '{' })).status).toBe(404)
        expect((await fetch(base + '/invocations')).status).toBe(404)
        await Promise.all([service.stop(), service.stop()])
        expect(dispose).toHaveBeenCalledTimes(1)
    } finally {
        await service.stop()
        vi.unstubAllEnvs()
        await rm(dir, { recursive: true, force: true })
    }
})

it.each([true, false])('resolves and replays trusted WebSocket events with managed capability %s', async managed => {
    const dir = await mkdtemp(join(tmpdir(), 'hosted-ws-session-'))
    const fakeAcp = fileURLToPath(new URL('../../runtime/test/fixtures/fake-acp.mjs', import.meta.url))
    vi.stubEnv('AGENTARTS_PROTOCOL_AUTH_MODE', 'trusted_gateway')
    vi.stubEnv('AGENTARTS_EVENT_STORAGE_DIR', dir)
    vi.stubEnv('AGENTARTS_PROTOCOL_STORAGE_DIR', dir)
    let ws: WebSocketClient | undefined
    let service: ReturnType<typeof startHostedHarness> | undefined
    try {
        const config = await loadHostedDshConfig({
            DSH_ACP_COMMAND: process.execPath, DSH_ACP_ARGS: JSON.stringify(fakeAcp.replaceAll('\\', '/')),
            DSH_ACP_CHILD_ENV: JSON.stringify({ FAKE_ACP_MANAGED: managed ? '1' : '0' }), DSH_AGENT_CWD: dir,
        })
        const dsh = new DshRunner(config)
        service = startHostedHarness(dsh, { ...config, host: '127.0.0.1', port: 0 })
        await once(service.main, 'listening')
        const port = (service.main.address() as { port: number }).port
        ws = new WebSocketClient(`ws://127.0.0.1:${port}/ws`, { headers: { 'X-Hw-Agentarts-Session-Id': 'Sandbox_One' } })
        await once(ws, 'open')
        if (managed) {
            const error = once(ws, 'message', { signal: AbortSignal.timeout(5000) })
            ws.send(JSON.stringify({ prompt: 'hello', sessionId: 'body-session' }))
            expect(JSON.parse(String((await error)[0]))).toMatchObject({ type: 'error', code: 'invalid_request' })
        }
        const request = { prompt: 'hello', eventId: 'event-one', sessionId: managed ? 'Sandbox_One' : 'body-session' }
        const frames = on(ws, 'message', { signal: AbortSignal.timeout(5000) })
        ws.send(JSON.stringify(request))
        let final
        for await (const [data] of frames) {
            const frame = JSON.parse(String(data))
            expect(frame.type).not.toBe('error')
            if (frame.type === 'final') {
                final = frame
                break
            }
        }
        expect(final).toMatchObject({ type: 'final', sessionId: request.sessionId })
        await dsh.runtime.dispose()
        const replay = once(ws, 'message', { signal: AbortSignal.timeout(5000) })
        ws.send(JSON.stringify(request))
        expect(JSON.parse(String((await replay)[0]))).toEqual(final)
        if (!managed) {
            ws.close()
            await service.stop()
            const cold = new DshRunner(config)
            await cold.runtime.dispose()
            service = startHostedHarness(cold, { ...config, host: '127.0.0.1', port: 0 })
            await once(service.main, 'listening')
            const coldPort = (service.main.address() as { port: number }).port
            ws = new WebSocketClient(`ws://127.0.0.1:${coldPort}/ws`)
            await once(ws, 'open')
            const failure = once(ws, 'message', { signal: AbortSignal.timeout(5000) })
            ws.send(JSON.stringify(request))
            expect(JSON.parse(String((await failure)[0]))).toMatchObject({ type: 'error', code: 'shutting_down' })
        }
    } finally {
        ws?.close()
        await service?.stop()
        vi.unstubAllEnvs()
        await rm(dir, { recursive: true, force: true })
    }
})

it.each(['/a2a', '/ag-ui'])('scopes %s replays to the authorized Memory session', async route => {
    const dir = await mkdtemp(join(tmpdir(), 'hosted-protocol-session-'))
    const fakeAcp = fileURLToPath(new URL('../../runtime/test/fixtures/fake-acp.mjs', import.meta.url))
    vi.stubEnv('AGENTARTS_PROTOCOL_AUTH_MODE', 'trusted_gateway')
    vi.stubEnv('AGENTARTS_PROTOCOL_STORAGE_DIR', dir)
    vi.stubEnv('AGENTARTS_EVENT_STORAGE_DIR', dir)
    let service: ReturnType<typeof startHostedHarness> | undefined
    try {
        const config = await loadHostedDshConfig({
            DSH_ACP_COMMAND: process.execPath, DSH_ACP_ARGS: JSON.stringify(fakeAcp.replaceAll('\\', '/')),
            DSH_ACP_CHILD_ENV: '{"FAKE_ACP_MANAGED":"1"}', DSH_AGENT_CWD: dir,
        })
        const dsh = new DshRunner(config)
        const run = dsh.runTrustedProtocolTurn.bind(dsh)
        const execute = vi.spyOn(dsh, 'runTrustedProtocolTurn')
        service = startHostedHarness(dsh, { ...config, host: '127.0.0.1', port: 0 })
        await once(service.main, 'listening')
        let port = (service.main.address() as { port: number }).port
        const body = route === '/a2a'
            ? { jsonrpc: '2.0', id: 1, method: 'SendMessage', params: {
                message: { messageId: 'message-one', role: 'ROLE_USER', parts: [{ text: 'hello' }] },
                configuration: { returnImmediately: false },
            } }
            : { threadId: 'thread-one', runId: 'run-one', messages: [{ id: 'user-one', role: 'user', content: 'hello' }] }
        const post = (id?: string, input: unknown = body) => fetch(`http://127.0.0.1:${port}${route}`, {
            method: 'POST', body: JSON.stringify(input), signal: AbortSignal.timeout(8000),
            headers: { 'content-type': 'application/json', 'a2a-version': '1.0',
                ...(id === undefined ? {} : { 'X-Hw-Agentarts-Session-Id': id }) },
        })
        for (const id of ['Sandbox_One', 'Sandbox_Two', 'Sandbox_One']) {
            const response = await post(id)
            expect(response.ok).toBe(true)
            const content = await response.text()
            if (route === '/a2a') expect(JSON.parse(content)).toHaveProperty('result')
            else expect(content).toContain('RUN_FINISHED')
        }
        expect(execute).toHaveBeenCalledTimes(2)
        const namespace = route === '/a2a' ? 'a2a:agent' : 'agui:' + route
        const originalScope = protocolFingerprint([namespace, 'deployment', 'protocol-client'])
        const storage = new FileProtocolStorage(dir)
        for (const id of ['Sandbox_One', 'Sandbox_Two']) {
            expect(await storage.list(protocolFingerprint([originalScope, id]))).not.toHaveLength(0)
        }
        const invalid = await post()
        const invalidContent = await invalid.text()
        if (route === '/a2a') expect(JSON.parse(invalidContent)).not.toHaveProperty('result')
        else expect(invalidContent).not.toContain('RUN_FINISHED')
        expect(execute).toHaveBeenCalledTimes(2)

        if ('params' in body) {
            const entered = Promise.withResolvers<void>()
            execute.mockImplementationOnce(async (request, signal) => {
                const turn = await run(request, signal)
                entered.resolve()
                return turn
            })
            const pending = await (await post('Sandbox_One', { ...body, params: {
                message: { ...body.params.message, messageId: 'cancel-me', parts: [{ text: 'hang' }] },
                configuration: { returnImmediately: true },
            } })).json()
            const taskId = pending.result?.task?.id
            expect(taskId).toBeTruthy()
            await entered.promise
            const result = await (await post('Sandbox_One', {
                jsonrpc: '2.0', id: 2, method: 'CancelTask', params: { id: taskId },
            })).json()
            expect(result.result?.status?.state).toBe('TASK_STATE_CANCELED')
        }

        if ('runId' in body) {
            const entered = Promise.withResolvers<void>()
            const release = Promise.withResolvers<void>()
            execute.mockImplementationOnce(async (request, signal) => {
                entered.resolve()
                await release.promise
                return run(request, signal)
            })
            const concurrent = { ...body, runId: 'run-concurrent' }
            const first = post('Sandbox_One', concurrent).then(response => response.text())
            try {
                await entered.promise
                expect(await (await post('Sandbox_Two', concurrent)).text()).toContain('RUN_FINISHED')
            } finally {
                release.resolve()
                expect(await first).toContain('RUN_FINISHED')
            }
        }

        const beforeOutage = 'params' in body
            ? { ...body, params: { ...body.params, message: { ...body.params.message, messageId: 'before-outage' } } }
            : { ...body, runId: 'before-outage' }
        execute.mockImplementationOnce(async (request, signal) => {
            const turn = await run(request, signal)
            await turn.result
            await dsh.runtime.dispose()
            return turn
        })
        const finish = await post('Sandbox_One', beforeOutage)
        const finished = await finish.text()
        if (route === '/a2a') expect(JSON.parse(finished)).toHaveProperty('result')
        else expect(finished).toContain('RUN_FINISHED')
        await service.stop()

        const recovered = new DshRunner(config)
        const executeAfterRestart = vi.spyOn(recovered, 'runTrustedProtocolTurn')
        service = startHostedHarness(recovered, { ...config, host: '127.0.0.1', port: 0 })
        await once(service.main, 'listening')
        port = (service.main.address() as { port: number }).port
        const replay = await (await post('Sandbox_One', beforeOutage)).text()
        if (route === '/a2a') expect(JSON.parse(replay)).toHaveProperty('result')
        else expect(replay).toContain('RUN_FINISHED')
        expect(executeAfterRestart).not.toHaveBeenCalled()
    } finally {
        await service?.stop()
        vi.unstubAllEnvs()
        await rm(dir, { recursive: true, force: true })
    }
})

it('passes the disabled token stream setting to hosted ACP with the stream bundle enabled', async () => {
    const fakeAcp = fileURLToPath(new URL('../../runtime/test/fixtures/fake-acp.mjs', import.meta.url))
    const config = await loadHostedDshConfig({
        DSH_ACP_COMMAND: process.execPath,
        DSH_ACP_ARGS: `"${fakeAcp}"`,
        DSH_ACP_CHILD_ENV: '{"DSH_ACP_TOKEN_STREAM":"1","FAKE_ACP_EXPECT_TOKEN_STREAM":"0"}',
        DSH_ACP_TOKEN_STREAM: '0',
        DSH_CLOUD_PERF: 'stream',
        agent_metadata: '{"model_config":{"name":"fixture-model","api_key":"fixture-model-key"}}',
    })
    const runner = new DshRunner(config)
    try {
        await runner.start()
        expect(runner.runtime.ready).toBe(true)
    } finally {
        await runner.dispose()
    }
})

it('rejects an unrecognized Managed Chat authentication mode', () => {
    expect(() => createManagedChatAuthenticator({ AGENTARTS_MANAGED_CHAT_AUTH_MODE: 'auto' }))
        .toThrow('AGENTARTS_MANAGED_CHAT_AUTH_MODE must be bearer_token or trusted_gateway')
})

it('allows Managed Chat to override the shared authentication mode', async () => {
    const token = 'local-protocol-token-for-managed-chat'
    const authenticate = createManagedChatAuthenticator({ AGENTARTS_PROTOCOL_AUTH_MODE: 'trusted_gateway',
        AGENTARTS_MANAGED_CHAT_AUTH_MODE: 'bearer_token', AGENTARTS_PROTOCOL_TOKEN: token })
    const signal = new AbortController().signal
    expect(await authenticate({ headers: {}, signal })).toBeNull()
    expect(await authenticate({ headers: { authorization: 'Bearer ' + token }, signal })).toEqual({
        tenantId: 'deployment', subject: 'protocol-client',
    })
})

it.each([
    { mode: undefined, protocolToken: undefined, allowed: false },
    { mode: 'bearer_token', protocolToken: 'local-protocol-token-for-managed-chat', allowed: false },
    { mode: 'trusted_gateway', protocolToken: undefined, allowed: true },
])('handles forwarded Managed Chat requests with auth mode $mode', async ({ mode, protocolToken, allowed }) => {
    const dir = await mkdtemp(join(tmpdir(), 'hosted-chat-auth-'))
    const fakeAcp = fileURLToPath(new URL('../../runtime/test/fixtures/fake-acp.mjs', import.meta.url))
    vi.stubEnv('AGENTARTS_PROTOCOL_AUTH_MODE', undefined)
    vi.stubEnv('AGENTARTS_MANAGED_CHAT_AUTH_MODE', mode)
    vi.stubEnv('AGENTARTS_PROTOCOL_TOKEN', protocolToken)
    vi.stubEnv('AGENTARTS_EVENT_STORAGE_DIR', dir)
    vi.stubEnv('AGENTARTS_PROTOCOL_STORAGE_DIR', dir)
    vi.stubEnv('AGENTARTS_PROTOCOL_PUBLIC_ORIGIN', undefined)
    let service: ReturnType<typeof startHostedHarness> | undefined
    try {
        const config = await loadHostedDshConfig({ AGENTRUN_DIR: dir, DSH_AGENT_CWD: dir,
            DSH_ACP_COMMAND: process.execPath, DSH_ACP_ARGS: JSON.stringify(fakeAcp.replaceAll('\\', '/')) })
        const dsh = new DshRunner(config)
        const turn = vi.spyOn(dsh, 'runManagedTurn')
        service = startHostedHarness(dsh, { ...config, host: '127.0.0.1', port: 0 })
        await once(service.main, 'listening')
        const base = `http://127.0.0.1:${(service.main.address() as { port: number }).port}/v1/chat`
        const request = (route: string, body?: object, authorization = 'Bearer gateway-api-key', userId = 'user-one') =>
            fetch(`${base}/${route}`, {
                method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
                headers: { 'content-type': 'application/json', 'x-hw-agentarts-session-id': 'chat-auth',
                    'x-hw-agentgateway-user-id': userId, ...(authorization ? { authorization } : {}) },
                signal: AbortSignal.timeout(8000),
            })

        // SDK 0.0.11 requires the original header before it invokes the authenticator.
        const stripped = await request('history?page_idx=1', undefined, '')
        expect(stripped.status).toBe(401)
        await stripped.text()

        const chat = await request('completions', { query: 'chat gateway auth fixture' })
        const chatBody = await chat.text()
        const history = await request('history?page_idx=1', undefined, undefined, 'user-two')
        const interruption = await request('interrupt', { intent: 'cancel' })
        expect([chat.status, history.status, interruption.status]).toEqual(Array(3).fill(allowed ? 200 : 401))
        const [historyBody, interruptionBody] = await Promise.all([history.text(), interruption.json()])
        if (allowed) {
            expect(turn).toHaveBeenCalledWith(expect.objectContaining({
                principal: { tenantId: 'deployment', subject: 'protocol-client' },
            }), expect.any(AbortSignal))
            expect(chatBody).toContain('event: chat.final')
            expect(historyBody).toContain('chat gateway auth fixture')
            expect(interruptionBody).toMatchObject({ ok: false, data: { result: { message: 'No active turn' } } })
        } else {
            expect(turn).not.toHaveBeenCalled()
        }
    } finally {
        await service?.stop()
        vi.unstubAllEnvs()
        await rm(dir, { recursive: true, force: true })
    }
})

it('binds Managed Chat to the physical workspace and preserves a selected subdirectory on continuation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hosted-workspace-'))
    const workspace = join(dir, 'workspace')
    const alias = join(dir, 'alias')
    const project = join(workspace, 'project')
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    const fakeAcp = fileURLToPath(new URL('../../runtime/test/fixtures/fake-acp.mjs', import.meta.url))
    let runner: DshRunner | undefined
    try {
        await mkdir(project, { recursive: true })
        await symlink(workspace, alias, linkType)
        const other = join(dir, 'other')
        const outside = join(workspace, 'outside')
        await mkdir(other)
        await symlink(other, outside, linkType)
        const config = await loadHostedDshConfig({
            DSH_ACP_COMMAND: process.execPath, DSH_ACP_ARGS: `"${fakeAcp}"`,
            DSH_AGENT_CWD: alias, AGENTRUN_DIR: dir,
        })
        const dsh = runner = new DshRunner(config)
        const principal = { tenantId: 'tenant', subject: 'client' }
        const signal = new AbortController().signal
        const request = { principal, sessionId: 'root', requestId: 'first', query: 'hello' }
        const first = await (await dsh.runManagedTurn(request, signal)).result
        const canonical = await realpath(workspace)
        expect(first).toMatchObject({ ok: true, cwd: canonical })
        expect(await dsh.getManagedSession(principal, 'root')).toMatchObject({ cwd: canonical })

        const continued = await dsh.runManagedTurn({ ...request, requestId: 'second', cwd: alias }, signal)
        expect(await continued.result).toMatchObject({ ok: true, cwd: canonical, acpSessionId: first.acpSessionId })
        await expect(dsh.runManagedTurn({ ...request, requestId: 'third', cwd: project }, signal))
            .rejects.toMatchObject({ code: 'session_cwd_mismatch', statusCode: 409 })
        await expect(dsh.runManagedTurn({ ...request, sessionId: 'outside', cwd: outside }, signal))
            .rejects.toMatchObject({ statusCode: 400 })

        const inProject = await (await dsh.runManagedTurn({ ...request, sessionId: 'subdir', cwd: project }, signal)).result
        const continuedProject = await dsh.runManagedTurn({ ...request, sessionId: 'subdir', requestId: 'again' }, signal)
        expect(await continuedProject.result).toMatchObject({
            ok: true, cwd: await realpath(project), acpSessionId: inProject.acpSessionId,
        })

        const sessions = new ManagedChatSessions(new FileProtocolStorage(join(dir, '.agentarts-managed-chat')))
        const previous = { ...request, sessionId: 'saved-alias', cwd: canonical }
        await sessions.bind(managedChatSessionKey(principal, previous.sessionId), { acpSessionId: 'saved-acp', cwd: alias })
        const resumed = await dsh.runManagedTurn(previous, signal)
        expect(await resumed.result).toMatchObject({ ok: true, cwd: canonical, acpSessionId: 'saved-acp' })
    } finally {
        await runner?.dispose()
        await rm(dir, { recursive: true, force: true })
    }
})

it.each(['HTTP', 'WebSocket'])('bootstraps deployment credentials from the first %s turn', async transport => {
    const dir = await mkdtemp(join(tmpdir(), 'hosted-dsh-'))
    vi.stubEnv('AGENTARTS_EVENT_STORAGE_DIR', dir)
    for (const name of ['AGENTARTS_PROTOCOL_PUBLIC_ORIGIN']) {
        vi.stubEnv(name, '')
    }
    const token = 'test-protocol-token-with-32-bytes-minimum'
    vi.stubEnv('AGENTARTS_PROTOCOL_TOKEN', token)
    vi.stubEnv('AGENTARTS_PROTOCOL_STORAGE_DIR', dir)
    const watHeader = 'X-HW-AgentGateway-Workload-Access-Token'
    const fakeAcp = fileURLToPath(new URL('../../runtime/test/fixtures/fake-acp.mjs', import.meta.url))
    let releaseCredentials!: () => void
    const credentialsReady = new Promise<void>(resolve => { releaseCredentials = resolve })
    const resolveApiKey = vi.fn(async (_provider: string, wat: string) => {
        if (wat === 'rejected-wat') throw new Error('upstream details for rejected-wat')
        if (transport === 'HTTP') await credentialsReady
        return 'fixture-model-key'
    })
    const config = await loadHostedDshConfig({
        DSH_ACP_COMMAND: process.execPath,
        DSH_ACP_ARGS: `"${fakeAcp}"`,
        DSH_ACP_CHILD_ENV: '{"FAKE_ACP_EXPECT_MODEL_API_KEY":"fixture-model-key"}',
        agent_metadata: '{"model_config":{"credential_provider_name":"model-provider"}}',
        AGENTRUN_DIR: dir,
    }, { resolveApiKey })
    const dsh = new DshRunner(config)
    const service = startHostedHarness(dsh, { ...config, host: '127.0.0.1', port: 0 })
    try {
        await once(service.main, 'listening')
        const port = (service.main.address() as { port: number }).port
        const base = `http://127.0.0.1:${port}`
        const invoke = (query: string, wat?: string, session = 'retry') => fetch(`${base}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`,
                'x-hw-agentarts-session-id': session, ...(wat ? { [watHeader]: wat } : {}) },
            body: JSON.stringify({ query }),
        })

        expect(await (await fetch(`${base}/ping`)).json()).toMatchObject({ status: 'Healthy' })
        expect(dsh.runtime.ready).toBe(false)
        const missing = await invoke('hello')
        expect(missing.status).toBe(401)
        expect(await missing.json()).toMatchObject({ code: 401 })
        expect(resolveApiKey).not.toHaveBeenCalled()

        const failed = await invoke('hello', 'rejected-wat')
        expect(failed.status).toBe(502)
        const failure = await failed.text()
        expect(JSON.parse(failure)).toMatchObject({ code: 502 })
        expect(failure).not.toContain('rejected-wat')
        expect(dsh.runtime.ready).toBe(false)

        if (transport === 'HTTP') {
            const runTurn = vi.spyOn(dsh, 'runManagedTurn')
            const concurrent = Promise.all([
                invoke('hello', 'request-wat'),
                invoke('hello', 'second-wat', 'other'),
            ])
            void concurrent.catch(() => {})
            await vi.waitFor(() => expect(runTurn).toHaveBeenCalledTimes(2))
            expect(resolveApiKey).toHaveBeenCalledTimes(2)
            releaseCredentials()
            for (const response of await concurrent) {
                expect(response.status).toBe(200)
                expect(await response.text()).toContain('event: chat.final')
                expect(response.headers.has(watHeader)).toBe(false)
            }
        } else {
            const socket = new WebSocketClient(`ws://127.0.0.1:${port}/ws`, { headers: { [watHeader]: 'request-wat' } })
            await once(socket, 'open')
            const messages = on(socket, 'message', { signal: AbortSignal.timeout(5000) })
            socket.send(JSON.stringify({ prompt: 'hello' }))
            let terminal
            for await (const [data] of messages) {
                const frame = JSON.parse(String(data))
                if (frame.type === 'error' || frame.type === 'final') {
                    terminal = frame
                    break
                }
            }
            expect(terminal).toMatchObject({ type: 'final', text: 'Hello' })
            socket.close()
        }

        expect(await (await invoke('next turn')).text()).toContain('event: chat.final')
        expect(resolveApiKey.mock.calls).toEqual([
            ['model-provider', 'rejected-wat', expect.any(AbortSignal)],
            ['model-provider', expect.stringMatching(/^(request|second)-wat$/), expect.any(AbortSignal)],
        ])
    } finally {
        releaseCredentials()
        await service.stop()
        vi.unstubAllEnvs()
        await rm(dir, { recursive: true, force: true })
    }
})
