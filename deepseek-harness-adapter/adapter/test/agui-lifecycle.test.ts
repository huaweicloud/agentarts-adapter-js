import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { createAguiProtocol } from '@agentarts/dsh-agentarts-agui'
import { AgentArtsRuntimeApp } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import { expect, it } from 'vitest'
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

async function aguiServer(env: Record<string, string>, runner: HarnessRunner) {
    const directory = await mkdtemp(join(tmpdir(), 'adapter-agui-lifecycle-'))
    const options = createProtocolOptions(runner, { ...env, AGENTARTS_PROTOCOL_STORAGE_DIR: directory })
    const app = new AgentArtsRuntimeApp()
    app.use(createAguiProtocol(options))
    const server = app.run('127.0.0.1', 0)
    await once(server, 'listening')
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const close = async () => {
        await app.shutdown()
        server.closeAllConnections()
        await new Promise<void>(resolve => server.close(() => resolve()))
        await rm(directory, { recursive: true, force: true })
    }
    return { base, close }
}

function post(base: string, request: unknown, signal = AbortSignal.timeout(5000)) {
    return fetch(base + '/ag-ui', {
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

it('detaches and reattaches an active run through the adapter environment switches', async () => {
    const fake = slowRunner()
    const { base, close } = await aguiServer({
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
    const { base, close } = await aguiServer({ AGENTARTS_PROTOCOL_TOKEN: TOKEN }, fake.runner)
    try {
        const response = await post(base, body)
        await fake.begun
        const stopped = await fetch(base + '/ag-ui/stop', {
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
