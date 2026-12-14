import { describe, expect, it } from 'vitest'

import { bootstrapSession } from '../index.mjs'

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
                    throw Object.assign(new Error('session is already active'), { name: 'AgentAlreadyRegistered' })
                },
            },
            sessions: { get: () => undefined },
            persistence: { stat: async () => visible ? { header } : undefined },
        }
        await expect(bootstrapSession(services, request())).resolves.toMatchObject({ reused: true })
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

    it('stops a withdrawn request before it materializes and allows a retry', async () => {
        const stored = new Map()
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
        }
        const first = bootstrapSession(services, request({ cwd: '/first' }), controller.signal)
        await new Promise(done => setTimeout(done, 10))
        controller.abort()
        await expect(first).rejects.toMatchObject({ code: 'cancelled' })
        expect(stored.size).toBe(0)
        // A later run for the same id with another cwd must not collide with an aborted creation.
        await expect(bootstrapSession(services, request({ cwd: '/second' }))).resolves
            .toMatchObject({ ok: true, cwd: '/second', reused: false })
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
