import { describe, expect, it } from 'vitest'

import { bootstrapSession } from '../index.mjs'

/** In-memory stand-in for the SessionStore and JSONL persistence seam. */
function setup({ materialized = [], live = [], flushError } = {}) {
    const stored = new Map(materialized.map(header => [header.id, header]))
    const pending = new Map()
    const calls = []
    const persistence = {
        async stat(id) {
            const header = stored.get(id) ?? pending.get(id)
            return header === undefined ? undefined : { header }
        },
        async create(header) {
            calls.push('create')
            if (stored.has(header.id) || pending.has(header.id)) throw new Error('session already exists')
            pending.set(header.id, header)
            return {
                async flush() {
                    calls.push('flush')
                    if (flushError !== undefined) throw flushError
                    stored.set(header.id, header)
                    pending.delete(header.id)
                },
                async close() {
                    calls.push('close')
                    pending.delete(header.id)
                },
            }
        },
    }
    const sessions = {
        get(id) {
            return live.includes(id) ? { id } : undefined
        },
        prepare(id, options) {
            return {
                header: { version: 4, id, createdAt: 1, cwd: options.meta.cwd, isSeeded: false },
                inheritedEventCount: 0,
            }
        },
    }
    return { services: { sessions, persistence }, calls, stored, pending }
}

const request = (overrides = {}) => ({ v: 1, sessionId: 'upstream-1', cwd: '/workspace', ...overrides })

describe('bootstrapSession', () => {
    it('materializes the header, flushes it, and releases the writer', async () => {
        const state = setup()
        await expect(bootstrapSession(state.services, request())).resolves.toEqual({
            ok: true, sessionId: 'upstream-1', cwd: '/workspace', reused: false,
        })
        expect(state.calls).toEqual(['create', 'flush', 'close'])
        expect(state.stored.get('upstream-1')).toMatchObject({ cwd: '/workspace' })
    })

    it('reuses an id that is already durable without touching persistence', async () => {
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

    it('releases the writer and reports storage failure when the flush fails', async () => {
        const state = setup({ flushError: new Error('disk full') })
        await expect(bootstrapSession(state.services, request())).rejects.toMatchObject({ code: 'store_unavailable' })
        expect(state.calls).toEqual(['create', 'flush', 'close'])
        expect(state.pending.has('upstream-1')).toBe(false)
    })

    it('accepts an id another process materialized during the create race', async () => {
        const header = { id: 'upstream-1', cwd: '/workspace' }
        let visible = false
        const services = {
            sessions: {
                get: () => undefined,
                prepare: () => ({ header: { version: 4, ...header, createdAt: 1, isSeeded: false }, inheritedEventCount: 0 }),
            },
            persistence: {
                stat: async () => visible ? { header } : undefined,
                create: async () => {
                    visible = true
                    throw Object.assign(new Error('session is already owned'), { name: 'SessionAlreadyOwnedError' })
                },
            },
        }
        await expect(bootstrapSession(services, request())).resolves.toMatchObject({ reused: true })
    })

    it('reports storage failure when the create race leaves nothing observable', async () => {
        const services = {
            sessions: {
                get: () => undefined,
                prepare: () => ({ header: { version: 4, id: 'upstream-1', cwd: '/workspace', createdAt: 1, isSeeded: false }, inheritedEventCount: 0 }),
            },
            persistence: {
                stat: async () => undefined,
                create: async () => { throw new Error('storage offline') },
            },
        }
        await expect(bootstrapSession(services, request())).rejects.toMatchObject({ code: 'store_unavailable' })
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
