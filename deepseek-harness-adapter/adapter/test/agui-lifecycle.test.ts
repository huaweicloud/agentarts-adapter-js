import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { mountHostedA2a } from '@agentarts/dsh-agentarts-a2a'
import { createAguiPlaygroundProtocol, createAguiProtocol } from '@agentarts/dsh-agentarts-agui'
import { AgentArtsRuntimeApp } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import { expect, it, vi } from 'vitest'
import { createProtocolOptions } from '../src/protocol-options.js'
import type { HarnessRunner } from '../src/runner.js'

const TOKEN = 'a'.repeat(32)
const body = {
    threadId: 'thread',
    runId: 'run-1',
    messages: [{ id: 'u1', role: 'user', content: 'hello' }],
}

function slowRunner() {
    let runs = 0
    let seenAbort = false
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let started!: () => void
    const begun = new Promise<void>((resolve) => { started = resolve })
    let aborted!: () => void
    const abortedSignal = new Promise<void>((resolve) => { aborted = resolve })
    const runner: HarnessRunner = {
        ready: true,
        async start() {},
        async dispose() {},
        async runTurn(request, signal) {
            runs += 1
            signal?.addEventListener('abort', () => {
                seenAbort = true
                aborted()
                release()
            }, { once: true })
            const events = (async function* () {
                yield { type: 'text_delta', channel: 'message', delta: 'working' }
                started()
                await gate
                yield { type: 'text_delta', channel: 'message', delta: ' done' }
            })()
            const result = gate.then(() => ({
                ok: true,
                sessionId: request.sessionId,
                output: 'working done',
                stopReason: 'end_turn',
                error: null,
            }))
            return { events, result, cancel: release }
        },
    }
    return {
        runner,
        begun,
        abortedSignal,
        get runs() { return runs },
        get seenAbort() { return seenAbort },
        release: () => release(),
    }
}

async function protocolServer(env: Record<string, string>, runner: HarnessRunner, route: '/ag-ui' | '/ag-ui/playground' | '/a2a' = '/ag-ui') {
    const directory = await mkdtemp(join(tmpdir(), 'adapter-agui-lifecycle-'))
    const options = createProtocolOptions(runner, { ...env, AGENTARTS_PROTOCOL_STORAGE_DIR: directory })
    const app = new AgentArtsRuntimeApp()
    if (route === '/a2a') {
        mountHostedA2a(app, options, 'http://127.0.0.1')
    } else if (route === '/ag-ui/playground') {
        app.use(createAguiPlaygroundProtocol({
            ...options,
            executePlayground: options.executePlayground ?? ((prompt, _, signal, publish) =>
                options.executeTurn('agui', { tenantId: 'test', subject: 'user' }, body.threadId, prompt, signal, publish)),
        }))
    } else {
        app.use(createAguiProtocol(options))
    }
    const server = app.run('127.0.0.1', 0)
    await once(server, 'listening')
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}${route}`
    const close = async () => {
        await app.shutdown()
        server.closeAllConnections()
        await new Promise<void>(resolve => server.close(() => resolve()))
        await rm(directory, { recursive: true, force: true })
    }
    return { base, close }
}

function post(base: string, request: unknown, signal = AbortSignal.timeout(5000)) {
    return fetch(base, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify(request),
        signal,
    })
}

async function frames(response: Response) {
    expect(response.status).toBe(200)
    return (await response.text())
        .split('\n\n')
        .filter(frame => frame.startsWith('data:'))
        .map(frame => JSON.parse(frame.slice(5).trim()))
}

it.each([
    ['/ag-ui', undefined, 300_000],
    ['/ag-ui/playground', undefined, 300_000],
    ['/ag-ui', '600000', 600_000],
    ['/ag-ui', '15000', 15_000],
    ['/ag-ui/playground', '600000', 600_000],
] as const)('enforces the run deadline on %s with timeout override %s', async (route, override, deadline) => {
    const fake = slowRunner()
    const { base, close } = await protocolServer({
        AGENTARTS_PROTOCOL_TOKEN: TOKEN,
        ...(override && { AGENTARTS_AGUI_EXECUTION_TIMEOUT_MS: override }),
        AGENTARTS_AGUI_DETACH_ON_DISCONNECT: '1',
    }, fake.runner, route)
    try {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        const response = await post(base, body)
        await fake.begun
        vi.advanceTimersByTime(deadline - 1)
        expect(fake.seenAbort).toBe(false)
        vi.advanceTimersByTime(1)
        expect(fake.seenAbort).toBe(true)
        expect((await frames(response)).at(-1)).toMatchObject({ type: 'RUN_FINISHED', outcome: { type: 'cancelled' } })
    } finally {
        vi.useRealTimers()
        fake.release()
        await close()
    }
})

it('allows a run to complete past the former two-minute deadline', async () => {
    const fake = slowRunner()
    const { base, close } = await protocolServer({ AGENTARTS_PROTOCOL_TOKEN: TOKEN }, fake.runner)
    try {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        const response = await post(base, body)
        await fake.begun
        vi.advanceTimersByTime(121_000)
        fake.release()
        expect((await frames(response)).at(-1)).toMatchObject({ type: 'RUN_FINISHED', outcome: { type: 'success' } })
    } finally {
        vi.useRealTimers()
        fake.release()
        await close()
    }
})

it('keeps the A2A execution deadline independent of the AG-UI override', async () => {
    const fake = slowRunner()
    const { base, close } = await protocolServer({
        AGENTARTS_PROTOCOL_TOKEN: TOKEN, AGENTARTS_AGUI_EXECUTION_TIMEOUT_MS: '600000',
    }, fake.runner, '/a2a')
    try {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        const response = fetch(base, {
            method: 'POST', signal: AbortSignal.timeout(5000),
            headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json', 'a2a-version': '1.0' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: {
                message: { contextId: 'context', messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'hello' }] },
                configuration: { returnImmediately: false },
            } }),
        })
        await fake.begun
        vi.advanceTimersByTime(119_999)
        expect(fake.seenAbort).toBe(false)
        vi.advanceTimersByTime(1)
        expect(fake.seenAbort).toBe(true)
        const result = await response
        expect(result.status).toBe(200)
        expect(await result.text()).toContain('TASK_STATE_CANCELED')
    } finally {
        vi.useRealTimers()
        fake.release()
        await close()
    }
})

it('still cancels a disconnected run by default with an extended deadline', async () => {
    const fake = slowRunner()
    const { base, close } = await protocolServer({
        AGENTARTS_PROTOCOL_TOKEN: TOKEN, AGENTARTS_AGUI_EXECUTION_TIMEOUT_MS: '600000',
    }, fake.runner)
    try {
        const abort = new AbortController()
        await post(base, body, abort.signal)
        await fake.begun
        abort.abort()
        await fake.abortedSignal
        expect(fake.seenAbort).toBe(true)
    } finally {
        fake.release()
        await close()
    }
})

it('detaches and reattaches an active run through the adapter environment switches', async () => {
    const fake = slowRunner()
    const { base, close } = await protocolServer({
        AGENTARTS_PROTOCOL_TOKEN: TOKEN,
        AGENTARTS_AGUI_DETACH_ON_DISCONNECT: '1',
        AGENTARTS_AGUI_ATTACH_RUNNING: '1',
    }, fake.runner)
    try {
        const abort = new AbortController()
        await post(base, body, abort.signal)
        await fake.begun
        abort.abort()
        await new Promise(resolve => setTimeout(resolve, 100))
        expect(fake.seenAbort).toBe(false)

        const attached = frames(await post(base, body))
        fake.release()
        const events = await attached
        expect(events[0]).toMatchObject({ type: 'RUN_STARTED', threadId: 'thread', runId: 'run-1' })
        expect(events.filter(event => event.type === 'TEXT_MESSAGE_CONTENT')
            .map(event => event.delta).join('')).toBe('working done')
        expect(events.at(-1)).toMatchObject({ type: 'RUN_FINISHED', outcome: { type: 'success' } })
        expect(fake.runs).toBe(1)
    } finally {
        fake.release()
        await close()
    }
})

it('cancels an active run through the adapter stop route', async () => {
    const fake = slowRunner()
    const { base, close } = await protocolServer({ AGENTARTS_PROTOCOL_TOKEN: TOKEN }, fake.runner)
    try {
        const response = await post(base, body)
        await fake.begun
        const stopped = await fetch(base + '/stop', {
            method: 'POST',
            headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
            body: JSON.stringify({ threadId: 'thread', runId: 'run-1' }),
            signal: AbortSignal.timeout(5000),
        })
        expect(stopped.status).toBe(200)
        expect(await stopped.json()).toMatchObject({
            ok: true,
            data: { result: { success: true, outcome: { type: 'cancelled' } } },
        })
        await fake.abortedSignal
        expect(fake.seenAbort).toBe(true)
        expect((await frames(response)).at(-1))
            .toMatchObject({ type: 'RUN_FINISHED', outcome: { type: 'cancelled' } })
    } finally {
        fake.release()
        await close()
    }
})

it.each(['/ag-ui', '/ag-ui/playground'] as const)('retains usage after stopping and replaying %s', async route => {
    const { runner } = slowRunner()
    const started = Promise.withResolvers<void>()
    const stopped = Promise.withResolvers<void>()
    const start = async () => ({
        events: (async function* () {
            yield { type: 'model_usage', model: 'test', usage: { inputTokens: 7, outputTokens: 3 }, resultType: 'answer' } as const
            started.resolve()
            await stopped.promise
        })(),
        cancel: stopped.resolve,
        answerPermission: () => false,
        result: stopped.promise.then(() => ({
            ok: false, sessionId: 'thread', acpSessionId: 'acp', cwd: '.', error: null,
            stopReason: 'cancelled', output: '', thought: '',
        })),
    })
    runner.runAgui = start
    runner.runPlayground = start
    const { base, close } = await protocolServer({ AGENTARTS_PROTOCOL_TOKEN: TOKEN }, runner, route)
    try {
        const response = await post(base, body)
        await started.promise
        expect((await post(base + '/stop', { threadId: body.threadId, runId: body.runId })).status).toBe(200)
        const live = await frames(response)
        expect(live.filter(event => event.name === 'chat.usage_metadata')).toHaveLength(1)
        const replay = await frames(await post(base, body))
        expect(replay.some(event => event.name === 'chat.usage_metadata')).toBe(false)
        const terminal = {
            type: 'RUN_FINISHED', outcome: { type: 'cancelled' },
            usage: [{ inputTokens: 7, outputTokens: 3, totalTokens: 10 }],
        }
        expect([live.at(-1), replay.at(-1)]).toMatchObject([terminal, terminal])
    } finally {
        stopped.resolve()
        await close()
    }
})
