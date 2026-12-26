import { parse } from 'yaml'
import { zipSync } from 'fflate'
import { createHash } from 'node:crypto'
import { on, once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgentArtsRuntimeContext, FileProtocolStorage } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import { expect, it, vi } from 'vitest'
import WebSocketClient from 'ws'
import { startHostedHarness } from '../src/app.js'
import { loadHostedDshConfig } from '../src/acp-config.js'
import { DshRunner } from '../src/dsh.js'
import { managedChatSessionKey } from '../src/managed-chat-sessions.js'
import { createManagedChatAuth, createProtocolOptions } from '../src/protocol-options.js'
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
        expect(runner.ready).toBe(true)
        expect(runner.runtime.ready).toBe(false)
        await runner.runtime.start()
        expect(runner.runtime.ready).toBe(true)
    } finally {
        await runner.dispose()
    }
})

it('rejects an unrecognized Managed Chat authentication mode', () => {
    expect(() => createManagedChatAuth({ AGENTARTS_MANAGED_CHAT_AUTH_MODE: 'auto' }))
        .toThrow('AGENTARTS_MANAGED_CHAT_AUTH_MODE must be bearer_token or trusted_gateway')
})

it('allows Managed Chat to override the shared authentication mode', async () => {
    const token = 'local-protocol-token-for-managed-chat'
    const { authenticate, mode } = createManagedChatAuth({ AGENTARTS_PROTOCOL_AUTH_MODE: 'trusted_gateway',
        AGENTARTS_MANAGED_CHAT_AUTH_MODE: 'bearer_token', AGENTARTS_PROTOCOL_TOKEN: token })
    expect(mode).toBe('bearer_token')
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

        // Managed Chat requires the original header with this adapter configuration.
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
        // The Managed Chat header owns the DSH session id.
        expect(first).toMatchObject({ ok: true, cwd: canonical, acpSessionId: 'root' })
        const storage = new FileProtocolStorage(join(dir, '.agentarts-managed-chat'))
        expect(await storage.get('managed-chat-sessions', managedChatSessionKey(principal, 'root'))).toBeUndefined()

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

        // Stale pre-upgrade files must never redirect a platform-assigned ID.
        const key = managedChatSessionKey(principal, 'platform-id')
        await storage.update('managed-chat-sessions', key, () => ({ acpSessionId: 'saved-acp', cwd: project }))
        const fresh = await dsh.runManagedTurn({ ...request, sessionId: 'platform-id' }, signal)
        expect(await fresh.result).toMatchObject({ ok: true, cwd: canonical, acpSessionId: 'platform-id' })
    } finally {
        await runner?.dispose()
        await rm(dir, { recursive: true, force: true })
    }
})

it('derives a stable headerless DSH id scoped by protocol, tenant, subject and conversation', async () => {
    const requests: Array<{ sessionId: string; assignedSessionId?: string }> = []
    const runner: HarnessRunner = {
        ready: true,
        async start() {},
        async dispose() {},
        async runTurn(request) {
            requests.push(request)
            return { events: (async function* () {})(), cancel() {},
                result: Promise.resolve({ ok: true, sessionId: request.sessionId, output: 'ok', stopReason: 'end_turn', error: null }) }
        },
    }
    const run = async (protocol: 'a2a' | 'agui', tenantId: string, subject: string, id: string) => {
        const options = createProtocolOptions(runner, {})
        await options.executeTurn(protocol, { tenantId, subject }, id, 'hi', new AbortController().signal, () => {})
        return requests.at(-1)?.assignedSessionId
    }
    const first = await run('a2a', 'tenant', 'alice', 'same')
    // Pin the persisted key format. A change here would strand existing conversations.
    expect(first).toBe(createHash('sha256').update('["a2a","tenant","alice","same"]').digest('hex'))
    expect(await run('a2a', 'tenant', 'alice', 'same')).toBe(first)
    expect(new Set([first,
        await run('agui', 'tenant', 'alice', 'same'),
        await run('a2a', 'tenant', 'bob', 'same'),
        await run('a2a', 'other', 'alice', 'same'),
        await run('a2a', 'tenant', 'alice', 'other'),
    ]).size).toBe(5)
})

function diagnosticData(value: unknown) {
    return typeof value === 'string' ? JSON.parse(value) : value
}

it.each(['managed-chat', 'agui'])('streams both %s Playground channels before commit and reconciles retries', async protocol => {
    const dir = await mkdtemp(join(tmpdir(), 'live-playground-'))
    const gate = join(dir, 'commit')
    const agui = protocol === 'agui'
    const fakeAcp = fileURLToPath(new URL('../../runtime/test/fixtures/fake-acp.mjs', import.meta.url))
    vi.stubEnv('AGENTARTS_PROTOCOL_AUTH_MODE', 'trusted_gateway')
    vi.stubEnv('AGENTARTS_PROTOCOL_PUBLIC_ORIGIN', undefined)
    vi.stubEnv('AGENTARTS_PROTOCOL_STORAGE_DIR', dir)
    vi.stubEnv('AGENTARTS_EVENT_STORAGE_DIR', dir)
    vi.stubEnv('AGENTARTS_REASONING_DIAGNOSTICS', 'true')
    const logs = vi.spyOn(console, 'info').mockImplementation(() => {})
    let service: ReturnType<typeof startHostedHarness> | undefined
    try {
        const config = await loadHostedDshConfig({ AGENTRUN_DIR: dir, DSH_AGENT_CWD: dir,
            DSH_ACP_COMMAND: process.execPath, DSH_ACP_ARGS: JSON.stringify(fakeAcp.replaceAll('\\', '/')) })
        config.acpEnv.FAKE_ACP_STREAM_GATE = gate
        service = startHostedHarness(new DshRunner(config), { ...config, host: '127.0.0.1', port: 0, maxConcurrency: 2 })
        await once(service.main, 'listening')
        const base = 'http://127.0.0.1:' + (service.main.address() as { port: number }).port
        const request = async (query: string, size = 0) => {
            const history = size ? [{ role: 'user', id: 'prior', content: 'x'.repeat(size) }] : []
            const response = await fetch(base + (agui ? '/ag-ui/playground' : '/v1/chat/playground'), {
                method: 'POST', signal: AbortSignal.timeout(8000),
                headers: { 'content-type': 'application/json', authorization: 'Bearer fixture', 'x-hw-agentarts-session-id': query },
                body: JSON.stringify(agui ? { threadId: query + size, runId: query + size, messages: [...history, { id: 'u', role: 'user', content: query }] } : { query }),
            })
            expect(response.status).toBe(200)
            return response
        }
        for (const query of ['live-preview', 'live-retry', 'live-diverge']) {
            const response = await request(query)
            let buffer = '', thought = '', message = '', changes = 0, done = false, released = false
            const stream = response.body!.pipeThrough(new TextDecoderStream())
            for await (const part of stream) {
                const blocks = (buffer + part).split(/\r?\n\r?\n/)
                buffer = blocks.pop()!
                for (const block of blocks) {
                    const data = JSON.parse(block.match(/^data: (.+)$/m)![1])
                    const type = agui ? data.type : block.match(/^event: (.+)$/m)![1]
                    if (type === 'MESSAGES_SNAPSHOT') {
                        const messages: { role: string; content: string }[] = data.messages
                        thought = messages.filter(m => m.role === 'reasoning').map(m => m.content).join('')
                        message = messages.filter(m => m.role === 'assistant').map(m => m.content).join('')
                        changes++
                    }
                    if (type === 'chat.reasoning' || type === 'REASONING_MESSAGE_CONTENT')
                        thought = (data.replace ? '' : thought) + (data.delta ?? data.content)
                    if (type === 'chat.delta' || type === 'TEXT_MESSAGE_CONTENT')
                        message = (data.replace ? '' : message) + (data.delta ?? data.content)
                    if (data.replace) changes++
                    if (type === 'RUN_FINISHED' || type === 'chat.final') done = true
                    if (query === 'live-preview' && !released && thought === 'think😀' && message === 'hihi') {
                        expect(done).toBe(false)
                        await writeFile(gate, '')
                        released = true
                    }
                }
            }
            expect(done).toBe(true)
            expect(released).toBe(query === 'live-preview')
            expect(changes).toBe(query === 'live-preview' ? 0 : query === 'live-retry' && !agui ? 2 : 1)
            expect(thought).toBe(query === 'live-diverge' ? 'correct' : 'think😀')
            expect(message).toBe(query === 'live-diverge' ? 'hihi!' : 'hihi')
            if (agui) {
                const replay = await (await request(query)).text()
                expect(replay).not.toContain('discard-')
                expect(replay.match(/hihi/g)).toHaveLength(1)
                expect(replay.match(/think😀|correct/g)).toHaveLength(1)
                expect(replay).toContain(thought)
            }
        }
        const diagnostics = logs.mock.calls.filter(args => args[0] === '[reasoning-diagnostics]').map(args => diagnosticData(args[1]))
        expect(JSON.stringify(diagnostics)).not.toMatch(/discard-|think|hihi/)
        expect(diagnostics.filter(d => d.stage === protocol)).toMatchObject([
            { chars: 7, messageChars: 4, thought: { previewChunks: 2, firstDeltaMs: expect.any(Number) } },
            { thought: { resets: 1 }, message: { resets: 1 } },
            { thought: { replacements: 1 }, message: { fallbackChars: 1 } },
        ])
        if (agui) {
            const prefixed = await (await request('live-prefix-retries', 100000)).text()
            expect(prefixed.match(/MESSAGES_SNAPSHOT/g)).toHaveLength(2)
            expect(prefixed).toContain('RUN_FINISHED')
            expect(prefixed).toContain('"delta":"hihi"')
            expect(prefixed).toContain('"delta":"think😀"')
            const restored = await (await request('live-prefix-retries', 100000)).text()
            expect(restored).not.toMatch(/discard-|cancelled|RUN_ERROR/)
            for (const part of ['prefix', 'plan-', 'hihi', 'think😀']) {
                expect(restored.split('"' + part + '"')).toHaveLength(2)
            }
            const multiple = await (await request('live-many-retries', 100000)).text()
            expect(multiple.match(/MESSAGES_SNAPSHOT/g)).toHaveLength(2)
            expect(multiple).toContain('RUN_FINISHED')
            const retried = await (await request('live-many-retries', 100000)).text()
            expect(retried).not.toContain('discard-')
            expect(retried).toContain('hihi')
            expect(retried).toContain('think😀')
            for (const [query, size] of [['live-retry', 300000], ['live-retry', 530000], ['live-diverge', 530000]] as const) {
                const first = await (await request(query, size)).text()
                expect(first).not.toMatch(/MESSAGES_SNAPSHOT|discard-|RUN_ERROR/)
                const replay = await (await request(query, size)).text()
                expect(replay).toContain('x'.repeat(size))
                for (const frames of [first, replay]) {
                    expect(frames).toContain('RUN_FINISHED')
                    expect(frames).not.toMatch(/discard-|RUN_ERROR/)
                    expect(frames).toContain(query === 'live-retry' ? 'think😀' : 'correct')
                    expect(frames).toContain(query === 'live-retry' ? 'hihi' : 'hihi!')
                }
            }
        }
    } finally {
        logs.mockRestore()
        await service?.stop()
        vi.unstubAllEnvs()
        await rm(dir, { recursive: true, force: true })
    }
}, 30000)

it('runs isolated AG-UI Playground turns, resumes permissions and validates plugins', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hosted-session-ids-'))
    const fakeAcp = fileURLToPath(new URL('../../runtime/test/fixtures/fake-acp.mjs', import.meta.url))
    vi.stubEnv('AGENTARTS_PROTOCOL_AUTH_MODE', 'trusted_gateway')
    vi.stubEnv('AGENTARTS_PROTOCOL_PUBLIC_ORIGIN', undefined)
    vi.stubEnv('AGENTARTS_PROTOCOL_STORAGE_DIR', dir)
    vi.stubEnv('AGENTARTS_EVENT_STORAGE_DIR', dir)
    let service: ReturnType<typeof startHostedHarness> | undefined
    try {
        const config = await loadHostedDshConfig({ AGENTRUN_DIR: dir, DSH_AGENT_CWD: dir,
            DSH_ACP_PROMPT_TIMEOUT_MS: '3000', DSH_ACP_APPROVAL_TIMEOUT_MS: '2500', DSH_ACP_PERMISSION_MODE: 'allow',
            DSH_ACP_COMMAND: process.execPath, DSH_ACP_ARGS: JSON.stringify(fakeAcp.replaceAll('\\', '/')) })
        const dsh = new DshRunner(config)
        const debug = vi.spyOn(dsh, 'runPlayground')
        service = startHostedHarness(dsh, { ...config, host: '127.0.0.1', port: 0, maxConcurrency: 2 })
        await once(service.main, 'listening')
        const base = 'http://127.0.0.1:' + (service.main.address() as { port: number }).port
        const send = async (route: string, body: object, header?: string) => {
            const response = await fetch(base + route, {
                method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
                headers: { 'content-type': 'application/json', 'a2a-version': '1.0',
                    ...(route === '/v1/chat/playground' ? { authorization: 'Bearer fixture' } : {}),
                    ...(header ? { 'x-hw-agentarts-session-id': header } : {}) },
            })
            const text = await response.text()
            expect(response.status, text).toBe(200)
            return text
        }
        const frames = (sse: string) => sse.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5)))
        const input = { threadId: 'debug', runId: 'first',
            messages: [{ id: 'u', role: 'user', content: 'permission-after-text' }],
            forwardedProps: { playground: { system_prompt: 'debug only', query: 'ignored', allowed_tools: [] } } }
        const first = await send('/ag-ui/playground', input)
        expect(first).toContain('permission_interrupt')
        expect(debug).toHaveBeenCalledWith({ query: 'permission-after-text', system_prompt: 'debug only', allowed_tools: [] },
            expect.any(String), expect.any(AbortSignal), 'trusted_gateway', false)
        const { id: interruptId, expiresAt } = frames(first).at(-1).outcome.interrupts[0]
        expect(Date.parse(expiresAt) - Date.now()).toBeLessThanOrEqual(2500)
        expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now())
        const before = frames(first).filter(frame => frame.type === 'MESSAGES_SNAPSHOT')
        expect(before).toHaveLength(1)
        expect(before[0].messages).toMatchObject([...input.messages,
            { role: 'reasoning', content: 'plan' }, { role: 'assistant', content: 'BEFORE' }])
        const rejected = await send('/ag-ui/playground', { threadId: 'debug', runId: 'bad-answer', messages: [],
            resume: [{ interruptId, status: 'resolved', payload: [{ selected_options: ['Always allow'] }] }] })
        expect(rejected).toContain('RUN_ERROR')
        const answer = { threadId: 'debug', runId: 'second',
            messages: before[0].messages,
            resume: [{ interruptId, status: 'resolved', payload: [{ selected_options: ['Allow once'] }] }] }
        const resumed = await send('/ag-ui/playground', answer)
        expect(resumed).not.toContain('BEFORE')
        const replay = await send('/ag-ui/playground', answer)
        expect(replay).toContain('allow-once')
        expect(replay.match(/BEFORE/g)).toHaveLength(1)
        expect(replay).not.toContain('-preview')
        expect(replay.match(/"plan"/g)).toHaveLength(1)
        expect(resumed).toContain('allow-once')
        expect(resumed).toContain('RUN_FINISHED')
        const invalid = await send('/ag-ui/playground', { ...input, runId: 'third',
            forwardedProps: { playground: { plugins: [{}] } } })
        expect(invalid).toContain('RUN_ERROR')
        expect(debug).toHaveBeenCalledTimes(1)
        // Approval arrives 1.7s into a 3s prompt, leaving less than the 2.5s approval budget.
        const lateApproval = async (runId: string) => {
            const stream = await send('/ag-ui/playground', { ...input, runId,
                messages: [{ id: runId, role: 'user', content: 'late-permission' }] })
            const interrupt = frames(stream).at(-1).outcome.interrupts[0]
            const remaining = Date.parse(interrupt.expiresAt) - Date.now()
            expect(remaining).toBeGreaterThan(0)
            expect(remaining).toBeLessThanOrEqual(1350)
            return interrupt
        }
        const normal = await send('/ag-ui', input)
        const approvalId = frames(normal).at(-1).outcome.interrupts[0].id
        expect(normal).toContain('permission_interrupt')
        const approval = await send('/ag-ui', { ...answer, messages: [],
            resume: [{ ...answer.resume[0], interruptId: approvalId }] })
        expect(approval).toContain('allow-once')
        expect(debug).toHaveBeenCalledTimes(1)
        for (const route of ['/ag-ui', '/ag-ui/playground']) {
            const ask = { threadId: 'ask', runId: 'ask1', messages: [{ id: 'q', role: 'user', content: 'agui-question' }] }
            const first = frames(await send(route, ask))
            const usage = [{ inputTokens: 7, outputTokens: 3, totalTokens: 10 }, { inputTokens: 9, outputTokens: 3, totalTokens: 12 }]
            expect(first.filter(event => event.name === 'chat.usage_metadata')).toHaveLength(2)
            expect(first.at(-1).usage).toEqual(usage)
            const replay = frames(await send(route, ask))
            expect(replay.at(-1).usage).toEqual(usage)
            expect(replay.some(event => event.name === 'chat.usage_metadata')).toBe(false)
            const resume = { interruptId: first.at(-1).outcome.interrupts[0].id, status: 'resolved',
                payload: [{ selected_options: ['Yes'] }] }
            const after = await send(route, { threadId: 'ask', runId: 'ask2', messages: [], resume: [resume] })
            expect(after).toContain('answered')
            expect(frames(after).at(-1).usage).toEqual([{ inputTokens: 3, outputTokens: 3, totalTokens: 6 }])
            const failure = { threadId: 'fail', runId: 'err', messages: [{ id: 'e', role: 'user', content: 'agui-error' }] }
            const failed = await send(route, failure)
            expect(failed).not.toMatch(/hidden-secret|private\/credentials/)
            expect(frames(failed).at(-1)).toMatchObject({ type: 'RUN_ERROR', usage })
            expect(frames(await send(route, failure)).at(-1)).toEqual(frames(failed).at(-1))
        }
        const retry = await send('/ag-ui', { threadId: 'retry', runId: 'retry', messages: [{ id: 'r', role: 'user', content: 'live-retry' }] })
        expect(retry).toContain('MESSAGES_SNAPSHOT')
        const retriedFrames = frames(retry)
        expect(retriedFrames.slice(retriedFrames.findIndex(e => e.type === 'MESSAGES_SNAPSHOT'))
            .filter(e => e.type === 'REASONING_MESSAGE_CONTENT').map(e => e.delta).join('')).toBe('think😀')
        const timeout = await send('/ag-ui', { threadId: 'timeout', runId: 'r', messages: [{ id: 'u', role: 'user', content: 'hang' }] })
        expect(frames(timeout).at(-1)).toMatchObject({ type: 'RUN_ERROR', code: 'PROMPT_TIMEOUT' })
        expect(retry).toContain('RUN_FINISHED')
        const late = await lateApproval('late')
        const accepted = await send('/ag-ui/playground', { threadId: 'debug', runId: 'accept-late', messages: [],
            resume: [{ interruptId: late.id, status: 'resolved', payload: [{ selected_options: ['Allow once'] }] }] })
        expect(accepted).toContain('allow-once')
        expect(accepted).toContain('RUN_FINISHED')
        const expired = await lateApproval('expiring')
        await new Promise(resolve => setTimeout(resolve, Date.parse(expired.expiresAt) - Date.now() + 50))
        const cancelled = await send('/ag-ui/playground', { threadId: 'debug', runId: 'cancel', messages: [],
            resume: [{ interruptId: expired.id, status: 'cancelled' }] })
        expect(cancelled).toContain('RUN_FINISHED')
        const logs = vi.spyOn(console, 'info').mockImplementation(() => {})
        try {
            vi.stubEnv('AGENTARTS_REASONING_DIAGNOSTICS', undefined)
            const thought = await send('/ag-ui/playground', { ...input, runId: 'thought',
                messages: [{ id: 'reason', role: 'user', content: 'public-reasoning' }] })
            expect(thought.match(/PUBLIC_FIXTURE/g)).toHaveLength(1)
            expect(thought.match(/"type":"REASONING_[A-Z_]+"/g)).toEqual([
                'REASONING_START', 'REASONING_MESSAGE_START', 'REASONING_MESSAGE_CONTENT',
                'REASONING_MESSAGE_END', 'REASONING_END',
            ].map(type => JSON.stringify({ type }).slice(1, -1)))
            expect(thought).toContain('RUN_FINISHED')
            const spec = parse(await readFile(new URL('../../plugins/dsh-agentarts-agui/managedagent-agui-dataplane-api.yaml', import.meta.url), 'utf8'))
            for (const frame of [...frames(thought), ...frames(replay)])
                expect(spec.components.schemas.RunEvent.properties.type.enum).toContain(frame.type)
            expect(thought).not.toContain('hidden-secret')
            expect(thought.match(/chat.tool_update/g)).toHaveLength(2)
            const names = ['mcp__gateway-wqs__gaodemcp_maps_geo', 'plugin_lint']
            for (const name of names) {
                expect(frames(thought).filter(e => e.toolCallId === name || e.value?.tool_call_id === name)
                    .map(e => e.name ?? e.type)).toEqual(['TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END',
                        'chat.tool_update', 'TOOL_CALL_RESULT'])
                expect(thought).toContain('"toolCallName":"' + name + '"')
                expect(thought).toContain('"tool_call_id":"' + name + '"')
            }
            const diagnostics = () => logs.mock.calls.filter(args => args[0] === '[reasoning-diagnostics]')
            expect(diagnostics()).toEqual([])
            vi.stubEnv('AGENTARTS_REASONING_DIAGNOSTICS', 'true')
            const chat = await send('/v1/chat/playground', { query: 'public-reasoning' }, 'chat-debug')
            const activity = chat.split(/\r?\n\r?\n/).filter(block => block.includes('event: chat.tool_'))
            expect(activity.map(block => {
                const [data] = frames(block)
                return [block.match(/event: (chat\.tool_\w+)/)?.[1], data.tool_call?.tool_call_id ?? data.tool_call_id]
            })).toEqual([
                ...names.flatMap(id => [['chat.tool_call', id], ['chat.tool_update', id], ['chat.tool_result', id]]),
                ['chat.tool_call', 'call-1'], ['chat.tool_result', 'call-1'],
            ])
            expect(chat.match(/event: chat.reasoning/g)).toHaveLength(1)
            expect(chat.match(/PUBLIC_FIXTURE/g)).toHaveLength(1)
            expect(diagnostics().map(args => diagnosticData(args[1]))).toEqual([
                { stage: 'acp', token: false, chars: 14 }, expect.objectContaining({ stage: 'managed-chat', chars: 14,
                        message: expect.objectContaining({ previewChunks: 2, streamedChars: 5, fallbackChars: 0 }) }),
            ])
        } finally {
            logs.mockRestore()
            vi.stubEnv('AGENTARTS_REASONING_DIAGNOSTICS', undefined)
        }
        vi.stubEnv('HUAWEICLOUD_SDK_AK', 'test-ak')
        vi.stubEnv('HUAWEICLOUD_SDK_SK', 'test-sk')
        const obs_url = 'https://test-bucket.obs.cn-north-4.myhuaweicloud.com/demo.zip'
        const plugin = { name: '@demo/package', obs_url }
        const http = globalThis.fetch
        const download = vi.fn(() => new Response(Buffer.from(zipSync({ 'index.mjs': Buffer.from('export function apply() {}') }))))
        vi.stubGlobal('fetch', (url: string, init: RequestInit) => new URL(url).origin === base ? http(url, init) : download())
        try {
            const debugInput = { threadId: 'debug', runId: 'plugin', messages: [{ id: 'u', role: 'user', content: 'hello' }],
                forwardedProps: { playground: { plugins: [plugin] } } }
            const output = await send('/ag-ui/playground', debugInput)
            expect(output).toContain('RUN_FINISHED')
            expect(output).not.toContain('Signature')
            expect(download).toHaveBeenCalledOnce()
            expect(debug.mock.calls.at(-1)?.[0].plugins).toEqual([plugin])
        } finally { vi.unstubAllGlobals() }
    } finally {
        await service?.stop()
        vi.unstubAllEnvs()
        await rm(dir, { recursive: true, force: true })
    }
}, 30000)

it('delivers platform and headerless identifiers to DSH for concurrent A2A and AG-UI requests', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hosted-session-ids-'))
    const fakeAcp = fileURLToPath(new URL('../../runtime/test/fixtures/fake-acp.mjs', import.meta.url))
    vi.stubEnv('AGENTARTS_PROTOCOL_AUTH_MODE', 'trusted_gateway')
    vi.stubEnv('AGENTARTS_PROTOCOL_PUBLIC_ORIGIN', undefined)
    vi.stubEnv('AGENTARTS_PROTOCOL_STORAGE_DIR', dir)
    vi.stubEnv('AGENTARTS_EVENT_STORAGE_DIR', dir)
    let service: ReturnType<typeof startHostedHarness> | undefined
    try {
        const config = await loadHostedDshConfig({ AGENTRUN_DIR: dir, DSH_AGENT_CWD: dir,
            DSH_ACP_COMMAND: process.execPath, DSH_ACP_ARGS: JSON.stringify(fakeAcp.replaceAll('\\', '/')) })
        const dsh = new DshRunner(config)
        const run = vi.spyOn(dsh.runtime, 'runTurn')
        service = startHostedHarness(dsh, { ...config, host: '127.0.0.1', port: 0, maxConcurrency: 2 })
        await once(service.main, 'listening')
        const base = 'http://127.0.0.1:' + (service.main.address() as { port: number }).port
        const send = async (route: string, body: object, header?: string) => {
            const response = await fetch(base + route, {
                method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
                headers: { 'content-type': 'application/json', 'a2a-version': '1.0',
                    ...(header ? { 'x-hw-agentarts-session-id': header } : {}) },
            })
            const text = await response.text()
            expect(response.status, text).toBe(200)
            return text
        }
        const a2a = (id: string, header?: string) => send('/a2a', { jsonrpc: '2.0', id: 1, method: 'SendMessage',
            params: { message: { contextId: id, messageId: 'm-' + id, role: 'ROLE_USER', parts: [{ text: 'a2a-' + id }] },
                configuration: { returnImmediately: false } } }, header)
        const agui = (id: string, header?: string) => send('/ag-ui', { threadId: id, runId: 'r-' + id,
            messages: [{ id: 'u', role: 'user', content: 'agui-' + id }], forwardedProps: { playground: { plugins: [{}] } } }, header)
        const [task, stream] = await Promise.all([a2a('context', 'platform-a2a'), agui('thread', 'platform-agui')])
        expect(task).toContain('Hello')
        expect(stream).toContain('RUN_FINISHED')
        const [noHeaderTask, noHeaderStream] = await Promise.all([a2a('same'), agui('same')])
        expect(noHeaderTask).toContain('Hello')
        expect(noHeaderStream).toContain('RUN_FINISHED')
        const calls = run.mock.calls.map(([input]) => input)
        expect(calls).toEqual(expect.arrayContaining([
            expect.objectContaining({ prompt: 'a2a-context', assignedSessionId: 'platform-a2a' }),
            expect.objectContaining({ prompt: 'agui-thread', assignedSessionId: 'platform-agui' }),
        ]))
        const results = await Promise.all(run.mock.results.map(async result => (await result.value).result))
        const ids = results.map(result => result.acpSessionId)
        expect(ids).toEqual(expect.arrayContaining(['platform-a2a', 'platform-agui']))
        expect(ids.filter(id => /^[a-f0-9]{64}$/.test(id))).toHaveLength(2)
        expect(new Set(ids).size).toBe(4)
        const policy = await send('/ag-ui', { threadId: 'policy', runId: 'p',
            messages: [{ id: 'u', role: 'user', content: 'permission' }] })
        expect(policy).not.toContain('permission_interrupt')
        expect(policy).not.toContain('allow-once')
        expect(policy).toContain('RUN_FINISHED')
    } finally {
        await service?.stop()
        vi.unstubAllEnvs()
        await rm(dir, { recursive: true, force: true })
    }
}, 20000)

it('rejects the same payload session replayed with a different header id', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hosted-ws-header-'))
    const fakeAcp = fileURLToPath(new URL('../../runtime/test/fixtures/fake-acp.mjs', import.meta.url))
    let service: ReturnType<typeof startHostedHarness> | undefined
    try {
        const config = await loadHostedDshConfig({
            DSH_ACP_COMMAND: process.execPath,
            DSH_ACP_ARGS: `"${fakeAcp}"`,
            DSH_AGENT_CWD: dir,
            AGENTRUN_DIR: dir,
        })
        service = startHostedHarness(new DshRunner(config), { ...config, host: '127.0.0.1', port: 0 })
        await once(service.main, 'listening')
        const port = (service.main.address() as { port: number }).port
        const connect = (header?: string) => new WebSocketClient(`ws://127.0.0.1:${port}/ws`, {
            ...(header === undefined ? {} : { headers: { 'x-hw-agentarts-session-id': header } }),
        })
        const round = async (socket: WebSocketClient) => {
            socket.send(JSON.stringify({ sessionId: 'body-session', prompt: 'hello' }))
            for await (const [data] of on(socket, 'message', { signal: AbortSignal.timeout(5000) })) {
                const frame = JSON.parse(String(data))
                if (frame.type === 'error' || frame.type === 'final') return frame
            }
            throw new Error('no terminal frame')
        }

        const first = connect('header-a')
        await once(first, 'open')
        expect(await round(first)).toMatchObject({ type: 'final', text: 'Hello' })
        first.close()

        // Same payload session id, different header id: the live entry must not be reused.
        const second = connect('header-b')
        await once(second, 'open')
        expect(await round(second)).toMatchObject({ type: 'error', code: 'session_conflict' })
        second.close()

        // Dropping the header is the same conflict: the entry was opened with one.
        const third = connect()
        await once(third, 'open')
        expect(await round(third)).toMatchObject({ type: 'error', code: 'session_conflict' })
        third.close()
    } finally {
        await service?.stop()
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

it('checks platform ownership and separates DSH keys for identical protocol IDs', async () => {
    const keys: string[] = []
    const runner: HarnessRunner = {
        ready: true,
        async start() {},
        async dispose() {},
        async runTurn(request) {
            keys.push(request.sessionId)
            return { events: (async function* () {})(), cancel() {},
                result: Promise.resolve({ ok: true, sessionId: request.sessionId, output: 'ok', stopReason: 'end_turn', error: null }) }
        },
    }
    const principal = { tenantId: 'tenant', subject: 'alice' }
    const signal = new AbortController().signal
    const header = 'x-hw-agentarts-session-id'
    const owns = vi.fn(async (_principal, id) => id === 'a' || id === 'b')
    const options = createProtocolOptions(runner, {}, 'trusted_gateway', { owns, allowBrowserHeader: true })
    const context = vi.spyOn(AgentArtsRuntimeContext, 'getSessionId')
    try {
        expect(options.extraAllowedHeaders).toEqual([header])
        expect(createProtocolOptions(runner, {}).resolveSessionScope).toBeUndefined()
        const resolve = options.resolveSessionScope!
        await expect(resolve({ headers: {}, signal }, principal)).resolves.toBeUndefined()
        context.mockReturnValue('foreign')
        await expect(resolve({ headers: { [header]: 'a' }, signal }, principal)).rejects.toThrow()
        expect(owns).not.toHaveBeenCalled()
        await expect(resolve({ headers: { [header]: 'foreign' }, signal }, principal)).rejects.toThrow()
        expect(owns).toHaveBeenCalledWith(principal, 'foreign', signal)
        for (const id of ['a', 'b', 'a']) {
            context.mockReturnValue(id)
            await expect(resolve({ headers: { [header]: id }, signal }, principal)).resolves.toBe(id)
            await options.executeTurn('a2a', principal, 'same', 'hi', signal, () => {})
        }
        expect(keys[0]).not.toBe(keys[1])
        expect(keys[0]).toBe(keys[2])
    } finally {
        context.mockRestore()
    }
})
