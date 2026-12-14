import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { BootstrapState, bootstrapSession } from '../index.mjs'

const dirs = []
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir() {
    const dir = mkdtempSync(join(tmpdir(), 'bootstrap-state-'))
    dirs.push(dir)
    return dir
}

/** In-memory stand-in for the Agent registry, SessionStore, and persistence seam. */
function setup({ materialized = [], live = [], flush = 'ok', disposeFails = false, createError } = {}) {
    const stored = new Map(materialized.map(header => [header.id, header]))
    const active = new Map(live.map(id => [id, {
        header: { version: 4, id, createdAt: 1, cwd: '/workspace', isSeeded: false },
    }]))
    const calls = []
    const agents = {
        get(id) {
            const session = active.get(id)
            return session === undefined ? undefined : { session }
        },
        async create({ sessionId, meta, signal }) {
            calls.push('create')
            if (signal?.aborted) throw Object.assign(new Error('creation aborted'), { name: 'AbortError' })
            if (createError !== undefined) throw createError
            if (active.has(sessionId)) throw new Error('agent is already registered')
            const session = {
                header: { version: 4, id: sessionId, createdAt: 1, cwd: meta.cwd, isSeeded: false },
            }
            active.set(sessionId, session)
            return {
                agent: { session },
                async dispose() {
                    calls.push('dispose')
                    if (disposeFails) throw new Error('dispose failed')
                    active.delete(sessionId)
                },
            }
        },
    }
    const sessions = {
        get(id) {
            return active.get(id)
        },
        async flush(session) {
            calls.push('flush')
            if (flush === 'throw') throw new Error('flush failed')
            if (flush === 'skip') return false
            stored.set(session.header.id, session.header)
            if (flush === 'throw-after-store') throw new Error('flush failed after the header became readable')
            return true
        },
    }
    const persistence = {
        async stat(id) {
            const header = stored.get(id)
            return header === undefined ? undefined : { header }
        },
    }
    return { services: { agents, sessions, persistence }, calls, stored, active }
}

const request = (overrides = {}) => ({ v: 1, sessionId: 'upstream-1', cwd: '/workspace', ...overrides })

describe('bootstrapSession', () => {
    it('creates through the Agent factory, flushes, and disposes before replying', async () => {
        const state = setup()
        await expect(bootstrapSession(state.services, request())).resolves.toEqual({
            ok: true, sessionId: 'upstream-1', cwd: '/workspace', reused: false,
        })
        expect(state.calls).toEqual(['create', 'flush', 'dispose'])
        expect(state.stored.get('upstream-1')).toMatchObject({ cwd: '/workspace' })
        // Both registries must be empty so session/resume does not see the id as active.
        expect(state.active.has('upstream-1')).toBe(false)
    })

    it('reuses an id that is already durable without creating an Agent', async () => {
        const state = setup({ materialized: [{ id: 'upstream-1', cwd: '/workspace' }] })
        await expect(bootstrapSession(state.services, request())).resolves.toMatchObject({ reused: true })
        expect(state.calls).toEqual([])
    })

    it('refuses a persisted subagent session', async () => {
        const state = setup({ materialized: [{ id: 'upstream-1', cwd: '/workspace', origin: 'subagent' }] })
        await expect(bootstrapSession(state.services, request())).rejects.toMatchObject({ code: 'not_resumable' })
    })

    it('refuses a cwd that differs from the persisted header', async () => {
        const state = setup({ materialized: [{ id: 'upstream-1', cwd: '/other' }] })
        await expect(bootstrapSession(state.services, request())).rejects.toMatchObject({ code: 'cwd_mismatch' })
    })

    it('refuses an id that is live in the DSH process', async () => {
        const state = setup({ live: ['upstream-1'] })
        await expect(bootstrapSession(state.services, request())).rejects.toMatchObject({ code: 'conflict' })
        expect(state.calls).toEqual([])
    })

    it('disposes the Agent and reports storage failure when the flush fails', async () => {
        const state = setup({ flush: 'throw' })
        await expect(bootstrapSession(state.services, request())).rejects.toMatchObject({ code: 'store_unavailable' })
        expect(state.calls).toEqual(['create', 'flush', 'dispose'])
        expect(state.active.has('upstream-1')).toBe(false)
    })

    it('treats a durability barrier with no participant as a failure', async () => {
        const state = setup({ flush: 'skip' })
        await expect(bootstrapSession(state.services, request())).rejects.toMatchObject({ code: 'store_unavailable' })
        expect(state.calls).toEqual(['create', 'flush', 'dispose'])
    })

    it('reports a conflict when disposal leaves the id live', async () => {
        const state = setup({ disposeFails: true })
        await expect(bootstrapSession(state.services, request())).rejects.toMatchObject({ code: 'conflict' })
        expect(state.calls).toEqual(['create', 'flush', 'dispose'])
    })

    it('accepts an id another process materialized during the create race', async () => {
        const header = { id: 'upstream-1', cwd: '/workspace' }
        let visible = false
        const services = {
            agents: {
                get: () => undefined,
                create: async () => {
                    visible = true
                    throw Object.assign(new Error('session is already owned'), { name: 'SessionAlreadyOwnedError' })
                },
            },
            sessions: { get: () => undefined },
            persistence: { stat: async () => visible ? { header } : undefined },
        }
        await expect(bootstrapSession(services, request())).resolves.toMatchObject({ reused: true })
    })

    it('does not treat a startup listener failure as a create race', async () => {
        const header = { id: 'upstream-1', cwd: '/workspace' }
        let seen = 0
        const services = {
            agents: {
                get: () => undefined,
                create: async () => { throw new Error('plugin already registered') },
            },
            sessions: { get: () => undefined },
            persistence: { stat: async () => (++seen > 1 ? { header } : undefined) },
        }
        await expect(bootstrapSession(services, request())).rejects.toMatchObject({ code: 'store_unavailable' })
    })

    it('reports storage failure when the create race leaves nothing observable', async () => {
        const services = {
            agents: {
                get: () => undefined,
                create: async () => { throw new Error('storage offline') },
            },
            sessions: { get: () => undefined },
            persistence: { stat: async () => undefined },
        }
        await expect(bootstrapSession(services, request())).rejects.toMatchObject({ code: 'store_unavailable' })
    })

    it('does not treat a readable header as proof that the flush succeeded', async () => {
        const state = setup({ flush: 'throw-after-store' })
        await expect(bootstrapSession(state.services, request())).rejects.toMatchObject({ code: 'store_unavailable' })
        expect(state.calls).toEqual(['create', 'flush', 'dispose'])
    })

    it('does not treat a readable header as proof that a non-conflict create error is a race', async () => {
        const header = { id: 'upstream-1', cwd: '/workspace' }
        let seen = 0
        const services = {
            agents: {
                get: () => undefined,
                create: async () => { throw new Error('storage offline') },
            },
            sessions: { get: () => undefined },
            // Missing on the pre-check, readable only after the failed create.
            persistence: { stat: async () => (++seen > 1 ? { header } : undefined) },
        }
        await expect(bootstrapSession(services, request())).rejects.toMatchObject({ code: 'store_unavailable' })
    })

    it('propagates a definitive header conflict found during the create race', async () => {
        let seen = 0
        const services = {
            agents: {
                get: () => undefined,
                create: async () => {
                    throw Object.assign(new Error('session already exists'), { name: 'SessionAlreadyExistsError' })
                },
            },
            sessions: { get: () => undefined },
            persistence: {
                stat: async () => (++seen > 1 ? { header: { id: 'upstream-1', cwd: '/other' } } : undefined),
            },
        }
        await expect(bootstrapSession(services, request())).rejects.toMatchObject({ code: 'cwd_mismatch' })
    })

    it('quarantines an unfinished bootstrap archive before retrying', async () => {
        const root = tempDir()
        const state = new BootstrapState(join(root, 'state'))
        const firstCwd = join(root, 'first')
        const secondCwd = join(root, 'second')
        const firstLog = join(root, 'sessions', 'first', 'upstream-1', 'session.v4.jsonl.zstd')
        const archives = new Map()
        let flushes = 0
        const services = {
            agents: {
                get: () => undefined,
                async create({ sessionId, meta }) {
                    const session = {
                        header: { version: 4, id: sessionId, createdAt: 1, cwd: meta.cwd, isSeeded: false },
                    }
                    return { agent: { session }, async dispose() {} }
                },
            },
            sessions: {
                get: () => undefined,
                async flush(session) {
                    flushes += 1
                    const id = session.header.id
                    if (flushes === 1) {
                        // A startup listener appended/flushed, then failed: the archive
                        // exists but this bootstrap never completed.
                        mkdirSync(join(root, 'sessions', 'first', id), { recursive: true })
                        writeFileSync(firstLog, 'partial')
                        archives.set(id, {
                            header: session.header,
                            location: { kind: 'jsonl', path: firstLog },
                        })
                        throw new Error('startup listener failed')
                    }
                    const log = join(root, 'sessions', 'second', id, 'session.v4.jsonl.zstd')
                    mkdirSync(join(root, 'sessions', 'second', id), { recursive: true })
                    writeFileSync(log, 'complete')
                    archives.set(id, {
                        header: session.header,
                        location: { kind: 'jsonl', path: log },
                    })
                    return true
                },
            },
            persistence: {
                async stat(id) {
                    const entry = archives.get(id)
                    if (entry === undefined) return undefined
                    if (!existsSync(entry.location.path)) {
                        archives.delete(id)
                        return undefined
                    }
                    return entry
                },
            },
            state,
        }

        await expect(bootstrapSession(services, request({ cwd: firstCwd })))
            .rejects.toMatchObject({ code: 'store_unavailable' })
        expect(state.pending('upstream-1')).toBeDefined()
        expect(existsSync(firstLog)).toBe(true)

        // The retry must not resume the unfinished archive; it is moved aside and recreated.
        await expect(bootstrapSession(services, request({ cwd: secondCwd }))).resolves
            .toMatchObject({ ok: true, cwd: secondCwd, reused: false })
        expect(existsSync(firstLog)).toBe(false)
        expect(readdirSync(join(root, 'state', 'quarantine'))).toHaveLength(1)
        expect(state.completed('upstream-1')).toBeDefined()
        expect(state.pending('upstream-1')).toBeUndefined()
        expect(flushes).toBe(2)
    })

    it('stops a withdrawn request before it materializes and allows a retry', async () => {
        const stored = new Map()
        const state = new BootstrapState(join(tempDir(), 'state'))
        const controller = new AbortController()
        let calls = 0
        const services = {
            agents: {
                get: () => undefined,
                create({ sessionId, meta, signal }) {
                    calls += 1
                    if (calls === 1) {
                        return new Promise((_resolve, reject) => {
                            const stop = () => reject(Object.assign(new Error('creation aborted'), { name: 'AbortError' }))
                            if (signal?.aborted) stop()
                            else signal?.addEventListener('abort', stop, { once: true })
                        })
                    }
                    const session = {
                        header: { version: 4, id: sessionId, createdAt: 1, cwd: meta.cwd, isSeeded: false },
                    }
                    return { agent: { session }, async dispose() {} }
                },
            },
            sessions: {
                get: () => undefined,
                async flush(session) {
                    stored.set(session.header.id, session.header)
                    return true
                },
            },
            persistence: {
                async stat(id) {
                    const header = stored.get(id)
                    return header === undefined ? undefined : { header }
                },
            },
            state,
        }
        const first = bootstrapSession(services, request({ cwd: '/first' }), controller.signal)
        await new Promise(done => setTimeout(done, 10))
        controller.abort()
        await expect(first).rejects.toMatchObject({ code: 'cancelled' })
        expect(stored.size).toBe(0)
        // The withdrawn attempt left a pending record; the retry clears it and proceeds.
        expect(state.pending('upstream-1')).toBeDefined()
        // A later run for the same id with another cwd must not collide with an aborted creation.
        await expect(bootstrapSession(services, request({ cwd: '/second' }))).resolves
            .toMatchObject({ ok: true, cwd: '/second', reused: false })
        expect(state.pending('upstream-1')).toBeUndefined()
        expect(state.completed('upstream-1')).toBeDefined()
    })

    it.each([
        ['unsupported version', { v: 2 }],
        ['missing session id', { sessionId: '' }],
        ['relative cwd', { cwd: 'workspace' }],
        ['non-object request', null],
    ])('rejects an invalid request (%s)', async (_label, body) => {
        const state = setup()
        await expect(bootstrapSession(state.services, body)).rejects.toMatchObject({ code: 'invalid_request' })
    })
})
