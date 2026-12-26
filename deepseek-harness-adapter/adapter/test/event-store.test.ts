import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileProtocolStorage, protocolFingerprint } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import { EventStoreRunner } from '../src/event-store.js'
import type { HarnessRunner, HarnessResult } from '../src/runner.js'

const dirs: string[] = []
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }) })

it('replays a headerless event written with the previous two-element fingerprint', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentarts-event-'))
    dirs.push(dir)
    const storage = new FileProtocolStorage(dir)
    const request = { sessionId: 's', eventId: 'legacy', prompt: 'hello' }
    const saved: HarnessResult = { ok: true, sessionId: 's', output: 'legacy replay', stopReason: 'end_turn', error: null }
    // The previous release stored [prompt, options] without a third element.
    await storage.update(
        protocolFingerprint(['invocations', 's']),
        protocolFingerprint('legacy'),
        () => ({
            owner: 'previous-release',
            fingerprint: protocolFingerprint(['hello', {}]),
            attempt: 1,
            result: saved,
        }),
    )
    let calls = 0
    const inner: HarnessRunner = {
        ready: true, async start() {}, async dispose() {},
        async runTurn() { calls++; throw new Error('the previous result must be replayed') },
    }
    const replay = await new EventStoreRunner(inner, storage).runTurn({ ...request, prompt: 'updated', assignedSessionId: 'new' })
    expect(await replay.result).toEqual(saved)
    expect(calls).toBe(0)
})

it('claims concurrent retries once and restores the result from disk after reopening', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentarts-event-'))
    dirs.push(dir)
    let calls = 0
    let finish!: (value: HarnessResult) => void
    const inner: HarnessRunner = {
        ready: true, async start() {}, async dispose() {},
        async runTurn() {
            calls++
            return { events: (async function* () {})(), result: new Promise<HarnessResult>(resolve => { finish = resolve }), cancel() {} }
        },
    }
    const first = new EventStoreRunner(inner, new FileProtocolStorage(dir))
    const request = { sessionId: 's', eventId: 'e', prompt: 'hello' }
    const handle = await first.runTurn(request)
    await expect(first.runTurn({ ...request, attempt: 2, prompt: 'changed', options: { traceId: 'new' } })).rejects.toMatchObject({ code: 'event_pending' })
    finish({ ok: true, sessionId: 's', output: 'saved', stopReason: 'end_turn', error: null })
    await handle.result
    const reopened = new EventStoreRunner(inner, new FileProtocolStorage(dir))
    const replay = await reopened.runTurn({ ...request, stream: false, attempt: 3 })
    expect((await replay.result).output).toBe('saved')
    const changed = await reopened.runTurn({ ...request, prompt: 'different', assignedSessionId: 'other-header',
        options: { traceId: 'new', timestamp: 100, model: 'other' } })
    expect((await changed.result).output).toBe('saved')
    expect(calls).toBe(1)
})

it.each([502, 503, 504, 'rejected'] as const)('only a higher attempt can retry %s', async (failure) => {
    const dir = await mkdtemp(join(tmpdir(), 'agentarts-event-'))
    dirs.push(dir)
    const request = { sessionId: 's', eventId: 'e', prompt: 'hello', attempt: 1 }
    const success: HarnessResult = { ok: true, sessionId: 's', output: 'retried', stopReason: 'end_turn', error: null }
    let calls = 0
    let finish!: (result: HarnessResult) => void
    const inner: HarnessRunner = {
        ready: true,
        async start() {},
        async dispose() {},
        async runTurn() {
            calls++
            const result = calls > 1
                ? new Promise<HarnessResult>(resolve => { finish = resolve })
                : failure === 'rejected'
                  ? Promise.reject(new Error('runner lost connection'))
                  : Promise.resolve({ ...success, ok: false, error: { code: 'retryable', message: 'failed', statusCode: failure } })
            return { events: (async function* () {})(), result, cancel() {} }
        },
    }
    let runner = new EventStoreRunner(inner, new FileProtocolStorage(dir))
    expect((await (await runner.runTurn(request)).result).ok).toBe(false)
    runner = new EventStoreRunner(inner, new FileProtocolStorage(dir))
    expect((await (await runner.runTurn(request)).result).ok).toBe(false)
    expect(calls).toBe(1)
    const run = vi.spyOn(inner, 'runTurn')
    const latest = { ...request, prompt: 'edited', options: { traceId: 'new' }, attempt: 2 }
    run.mockRejectedValueOnce(Object.assign(new Error('Invalid timeout'), { statusCode: 400 }))
    await expect(runner.runTurn({ ...latest, options: { timeoutMs: 0 } })).rejects.toMatchObject({ statusCode: 400 })
    runner = new EventStoreRunner(inner, new FileProtocolStorage(dir))
    const replay = await runner.runTurn(request)
    expect((await replay.result).error?.statusCode).toBe(failure === 'rejected' ? 502 : failure)
    expect(run).toHaveBeenCalledTimes(1)
    const retry = await runner.runTurn(latest)
    expect(run).toHaveBeenCalledWith(latest, undefined)
    await expect(runner.runTurn({ ...request, attempt: 3 })).rejects.toMatchObject({ code: 'event_pending' })
    finish(success)
    expect(await retry.result).toEqual(success)
    expect(await (await runner.runTurn(request)).result).toEqual(success)
    expect(await (await runner.runTurn({ ...request, attempt: 4 })).result).toEqual(success)
    expect(calls).toBe(2)
})

it('isolates sessions and event IDs and never retries a non-retryable failure', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agentarts-event-'))
    dirs.push(dir)
    const inner: HarnessRunner = {
        ready: true, async start() {}, async dispose() {},
        async runTurn(request) {
            return { events: (async function* () {})(), cancel() {}, result: Promise.resolve({
                ok: false, output: request.prompt, sessionId: request.sessionId, stopReason: 'error',
                error: { code: 'invalid', message: 'invalid', statusCode: 400 },
            }) }
        },
    }
    const run = vi.spyOn(inner, 'runTurn')
    const runner = new EventStoreRunner(inner, new FileProtocolStorage(dir))
    const request = { sessionId: 's', eventId: 'e', prompt: 'first' }
    const first = await (await runner.runTurn(request)).result
    expect(await (await runner.runTurn({ ...request, prompt: 'second', attempt: 5 })).result).toEqual(first)
    for (const override of [{ sessionId: 'other' }, { eventId: 'other' }, { eventId: undefined }, { eventId: undefined }]) {
        const turn = await runner.runTurn({ ...request, ...override, prompt: 'new' })
        expect((await turn.result).output).toBe('new')
    }
    expect(run).toHaveBeenCalledTimes(5)
})
