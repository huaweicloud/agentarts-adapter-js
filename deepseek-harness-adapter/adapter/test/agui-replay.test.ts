import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { createAguiProtocol } from '@agentarts/dsh-agentarts-agui'
import { AgentArtsRuntimeApp } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import { expect, it, vi } from 'vitest'
import { createProtocolOptions, readAguiAttachRunning, readAguiDetachOnDisconnect, readAguiReplayByRunId } from '../src/protocol-options.js'
import type { HarnessRunner } from '../src/runner.js'

const TOKEN = 'a'.repeat(32)

function fakeRunner() {
    const runs: Array<{ sessionId: string; prompt: string }> = []
    const runner: HarnessRunner = {
        ready: true,
        async start() {},
        async dispose() {},
        async runTurn(request) {
            runs.push({ sessionId: request.sessionId, prompt: request.prompt })
            return {
                events: (async function* () {})(),
                cancel() {},
                result: Promise.resolve({
                    ok: true, sessionId: request.sessionId, output: `answer:${request.prompt}`,
                    stopReason: 'end_turn', error: null,
                }),
            }
        },
    }
    return { runner, runs }
}

async function aguiServer(env: Record<string, string>, runner: HarnessRunner) {
    const directory = await mkdtemp(join(tmpdir(), 'adapter-agui-replay-'))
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

async function frames(response: Response) {
    expect(response.status).toBe(200)
    return (await response.text())
        .split('\n\n')
        .filter(frame => frame.startsWith('data:'))
        .map(frame => JSON.parse(frame.slice(5).trim()))
}

function post(base: string, body: unknown) {
    return fetch(base + '/ag-ui', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
    })
}

it('reads the AG-UI lifecycle environment switches', () => {
    for (const [key, read] of [
        ['AGENTARTS_AGUI_DETACH_ON_DISCONNECT', readAguiDetachOnDisconnect],
        ['AGENTARTS_AGUI_ATTACH_RUNNING', readAguiAttachRunning],
    ] as const) {
        expect(read({})).toBe(false)
        expect(read({ [key]: '' })).toBe(false)
        expect(read({ [key]: '0' })).toBe(false)
        expect(read({ [key]: 'false' })).toBe(false)
        expect(read({ [key]: '1' })).toBe(true)
        expect(read({ [key]: 'TRUE' })).toBe(true)
        expect(() => read({ [key]: 'yes' })).toThrow(key)
    }
})

it('forwards the AG-UI lifecycle switches', () => {
    const env = {
        AGENTARTS_PROTOCOL_TOKEN: TOKEN,
        AGENTARTS_AGUI_DETACH_ON_DISCONNECT: '1',
        AGENTARTS_AGUI_ATTACH_RUNNING: 'true',
    }
    const options = createProtocolOptions(fakeRunner().runner, env)
    expect(options.detachOnDisconnect).toBe(true)
    expect(options.attachRunning).toBe(true)
    const defaults = createProtocolOptions(fakeRunner().runner, { AGENTARTS_PROTOCOL_TOKEN: TOKEN })
    expect(defaults.detachOnDisconnect).toBe(false)
    expect(defaults.attachRunning).toBe(false)
})

it('validates the AG-UI execution timeout without setting the shared SDK timeout', () => {
    const runner = fakeRunner().runner
    const key = 'AGENTARTS_AGUI_EXECUTION_TIMEOUT_MS'
    const options = (value: string) => createProtocolOptions(runner, { [key]: value })
    expect(options('  ').aguiExecutionTimeoutMs).toBeUndefined()
    expect(options(' 600000 ').aguiExecutionTimeoutMs).toBe(600_000)
    expect(options('1').aguiExecutionTimeoutMs).toBe(1)
    expect(options('2147483647').aguiExecutionTimeoutMs).toBe(2_147_483_647)
    expect(options('600000')).not.toHaveProperty('executionTimeoutMs')
    for (const value of ['0', '-1', '1.5', '1e3', '0x10', '120s', 'NaN', '2147483648']) {
        expect(() => options(value)).toThrow(key)
    }
})

it('reads the AG-UI replay environment switch', () => {
    expect(readAguiReplayByRunId({})).toBe(false)
    expect(readAguiReplayByRunId({ AGENTARTS_AGUI_REPLAY_BY_RUN_ID: '' })).toBe(false)
    expect(readAguiReplayByRunId({ AGENTARTS_AGUI_REPLAY_BY_RUN_ID: '0' })).toBe(false)
    expect(readAguiReplayByRunId({ AGENTARTS_AGUI_REPLAY_BY_RUN_ID: 'false' })).toBe(false)
    expect(readAguiReplayByRunId({ AGENTARTS_AGUI_REPLAY_BY_RUN_ID: '1' })).toBe(true)
    expect(readAguiReplayByRunId({ AGENTARTS_AGUI_REPLAY_BY_RUN_ID: 'TRUE' })).toBe(true)
    expect(() => readAguiReplayByRunId({ AGENTARTS_AGUI_REPLAY_BY_RUN_ID: 'yes' }))
        .toThrow('AGENTARTS_AGUI_REPLAY_BY_RUN_ID')
})

it('forwards the debug switch and warns when it is enabled', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
        const env = { AGENTARTS_PROTOCOL_TOKEN: TOKEN, AGENTARTS_AGUI_REPLAY_BY_RUN_ID: '1' }
        expect(createProtocolOptions(fakeRunner().runner, env).replayByRunId).toBe(true)
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('AGENTARTS_AGUI_REPLAY_BY_RUN_ID'))
        expect(createProtocolOptions(fakeRunner().runner, { AGENTARTS_PROTOCOL_TOKEN: TOKEN }).replayByRunId).toBe(false)
    } finally {
        warn.mockRestore()
    }
})

it('replays a retained run by runId through the adapter when enabled', async () => {
    const { runner, runs } = fakeRunner()
    const { base, close } = await aguiServer({
        AGENTARTS_PROTOCOL_TOKEN: TOKEN,
        AGENTARTS_AGUI_REPLAY_BY_RUN_ID: '1',
    }, runner)
    try {
        const first = await frames(await post(base, {
            threadId: 'thread', runId: 'run-1',
            messages: [{ id: 'u1', role: 'user', content: 'hello' }],
        }))
        expect(first.at(-1)?.type).toBe('RUN_FINISHED')
        expect(runs).toHaveLength(1)

        const replay = await frames(await post(base, { threadId: 'thread', runId: 'run-1' }))
        expect(replay.map(event => event.type)).toEqual([
            'RUN_STARTED', 'MESSAGES_SNAPSHOT', 'STATE_SNAPSHOT', 'RUN_FINISHED',
        ])
        expect(replay[1].messages).toEqual([
            expect.objectContaining({ role: 'user', content: 'hello' }),
            expect.objectContaining({ role: 'assistant', content: 'answer:hello' }),
        ])
        expect(runs).toHaveLength(1)
    } finally {
        await close()
    }
})

it('keeps strict replay validation through the adapter when disabled', async () => {
    const { runner } = fakeRunner()
    const { base, close } = await aguiServer({ AGENTARTS_PROTOCOL_TOKEN: TOKEN }, runner)
    try {
        await frames(await post(base, {
            threadId: 'thread', runId: 'run-1',
            messages: [{ id: 'u1', role: 'user', content: 'hello' }],
        }))
        const lookup = await post(base, { runId: 'run-1' })
        expect(lookup.status).toBe(400)
        await lookup.json()
    } finally {
        await close()
    }
})
