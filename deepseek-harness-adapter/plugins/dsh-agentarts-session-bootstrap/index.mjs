/**
 * Session bootstrap mailbox.
 *
 * The ACP bridge can only attach an externally assigned DSH session id through
 * `session/resume`, which requires the session to be durable, resumable, and
 * not yet live in this process. ACP's `session/new` mints a random id, so the
 * Adapter cannot get an upstream id through that entry point.
 *
 * This Host plugin materializes the session for a caller-supplied id before the
 * Adapter sends `session/resume`:
 *
 *   agents.create({ sessionId, meta: { cwd } })  create the session and its
 *                                                Agent through the normal
 *                                                factory (same path as
 *                                                session/new)
 *   sessions.flush(agent.session)                durability barrier: the
 *                                                attached log writer
 *                                                materializes the header
 *   handle.dispose()                             stop the Agent, close its
 *                                                write handle, and remove both
 *                                                registries
 *
 * Disposal is awaited before the reply because `session/resume` rejects an id
 * that is still live in this process. Callers that want no Agent at all can
 * substitute `sessions.prepare` + `sessionPersistence` + flush/close, but the
 * Agent path is the one DSH's own `session/new` uses.
 *
 * Requests and responses are files in the child-private directory named by
 * DSH_AGENTARTS_BOOTSTRAP_DIR (same pattern as the turn-control mailbox):
 * `<uuid>.request` is published atomically, `<uuid>.response` answers it, and
 * `ready` appears once the mailbox is observed.
 *
 * @module @agentarts/dsh-agentarts-session-bootstrap
 */

import { createHash, randomUUID } from 'node:crypto'
import {
    cpSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, watch, writeFileSync,
} from 'node:fs'
import { realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'

export const name = 'dsh-agentarts-session-bootstrap'
export const inject = ['agents', 'sessions', 'sessionPersistence']

/** Request bodies are tiny; anything larger is not ours. */
const MAX_REQUEST_BYTES = 64 * 1024
const MAX_SESSION_ID_LENGTH = 1024
const REQUEST = /^[a-f0-9-]{36}\.request$/
/** A request the Adapter abandoned must not be answered forever. */
const STALE_MS = 5 * 60 * 1000
/** Give a concurrent creator time to publish its artifact before reporting a conflict. */
const RACE_WAIT_MS = 2000
const RACE_POLL_MS = 25

class BootstrapFailure extends Error {
    constructor(code, message) {
        super(message)
        this.name = 'BootstrapFailure'
        this.code = code
    }
}

function fail(code, message) {
    return new BootstrapFailure(code, message)
}

function validRequest(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw fail('invalid_request', 'Invalid session bootstrap request')
    }
    if (value.v !== 1) throw fail('invalid_request', 'Unsupported session bootstrap request version')
    const { sessionId, cwd } = value
    if (typeof sessionId !== 'string' || sessionId === '' || sessionId.length > MAX_SESSION_ID_LENGTH) {
        throw fail('invalid_request', 'Invalid session id')
    }
    if (typeof cwd !== 'string' || cwd === '' || !isAbsolute(cwd)) {
        throw fail('invalid_request', 'cwd must be an absolute path')
    }
    return { sessionId, cwd }
}

/** Compare an existing header cwd with the requested one exactly as resume does. */
async function sameDirectory(left, right) {
    if (typeof left !== 'string') return false
    try {
        const [a, b] = await Promise.all([realpath(left), realpath(right)])
        return a === b
    } catch {
        return resolve(left) === resolve(right)
    }
}

async function assertResumable(persistence, sessionId, cwd) {
    const stored = await persistence.stat(sessionId)
    if (stored === undefined) return false
    if (stored.header.origin === 'subagent') throw fail('not_resumable', `session is not resumable: ${sessionId}`)
    if (!await sameDirectory(stored.header.cwd, cwd)) throw fail('cwd_mismatch', 'session cwd does not match')
    return true
}

async function waitForMaterialized(persistence, sessionId, cwd, signal) {
    const deadline = Date.now() + RACE_WAIT_MS
    for (;;) {
        throwIfAborted(signal)
        // A definitive header conflict (cwd/subagent) propagates; only absence keeps waiting.
        if (await assertResumable(persistence, sessionId, cwd)) return true
        if (Date.now() >= deadline) return false
        await new Promise(done => setTimeout(done, RACE_POLL_MS))
    }
}

function throwIfAborted(signal) {
    if (signal?.aborted) throw fail('cancelled', 'session bootstrap was cancelled')
}

function detail(error) {
    return error instanceof Error ? error.message : String(error)
}

/** The persistence layer's explicit "this id already exists / is owned" errors. */
const CREATE_CONFLICTS = new Set(['SessionAlreadyExistsError', 'SessionAlreadyOwnedError'])
function isCreateConflict(error) {
    // Never classify by message: startup listeners can throw arbitrary text such
    // as "plugin already registered", which must stay a real failure.
    return CREATE_CONFLICTS.has(error?.name)
}

/**
 * Durable per-id preparation records. A pending record means one bootstrap
 * attempt started but never completed its create/flush/release sequence; an
 * archive it left behind must not be resumed blindly.
 */
export class BootstrapState {
    constructor(directory) {
        this.directory = directory
        for (const name of ['pending', 'completed', 'quarantine']) {
            mkdirSync(join(directory, name), { recursive: true, mode: 0o700 })
        }
    }

    key(sessionId) {
        return createHash('sha256').update(sessionId).digest('hex')
    }

    pendingPath(sessionId) {
        return join(this.directory, 'pending', this.key(sessionId) + '.json')
    }

    completedPath(sessionId) {
        return join(this.directory, 'completed', this.key(sessionId) + '.json')
    }

    pending(sessionId) {
        return readMarker(this.pendingPath(sessionId))
    }

    completed(sessionId) {
        return readMarker(this.completedPath(sessionId))
    }

    /** Record a new attempt before touching the DSH session registry. */
    begin(sessionId, cwd) {
        rmSync(this.completedPath(sessionId), { force: true })
        writeAtomic(this.pendingPath(sessionId), { sessionId, cwd, attempt: randomUUID(), startedAt: Date.now() })
    }

    /** Mark the id recoverable only after create, flush, and release all succeeded. */
    complete(sessionId) {
        try {
            renameSync(this.pendingPath(sessionId), this.completedPath(sessionId))
        } catch (error) {
            if (error?.code !== 'ENOENT') throw error
        }
    }

    abandon(sessionId) {
        rmSync(this.pendingPath(sessionId), { force: true })
    }

    /**
     * Move an archive left by an unfinished attempt out of the store, keeping it
     * under quarantine instead of deleting it.
     * @returns true when a durable artifact was moved.
     */
    recover(sessionId, snapshot) {
        const location = snapshot?.location?.path
        if (typeof location !== 'string' || location === '') {
            this.abandon(sessionId)
            return false
        }
        const target = join(this.directory, 'quarantine', `${this.key(sessionId)}-${Date.now()}`)
        moveDirectory(dirname(location), target)
        this.abandon(sessionId)
        return true
    }

    /** Drop old pending/completed markers; quarantined archives are never deleted. */
    sweep(maxAgeMs = 30 * 24 * 60 * 60 * 1000) {
        const deadline = Date.now() - maxAgeMs
        for (const name of ['pending', 'completed']) {
            const directory = join(this.directory, name)
            for (const entry of readdirSync(directory)) {
                try {
                    if (statSync(join(directory, entry)).mtimeMs < deadline) {
                        rmSync(join(directory, entry), { force: true })
                    }
                } catch {
                    // Removed concurrently.
                }
            }
        }
    }
}

function readMarker(file) {
    try {
        return JSON.parse(readFileSync(file, 'utf8'))
    } catch (error) {
        if (error?.code === 'ENOENT') return undefined
        throw error
    }
}

/** Move a directory across volumes while preserving its contents. */
function moveDirectory(source, target) {
    try {
        renameSync(source, target)
        return
    } catch (error) {
        if (error?.code !== 'EXDEV') throw error
    }
    cpSync(source, target, { recursive: true })
    rmSync(source, { recursive: true, force: true })
}

/**
 * Materialize one externally assigned session id through the Agent factory.
 * @param services - live `agents`, `sessions`, `persistence`, and optional `state` services.
 * @param request - `{ v, sessionId, cwd }` from the Adapter mailbox.
 * @param signal - mailbox withdrawal; forwarded to Agent creation and checked at every phase.
 * @returns `{ ok: true, sessionId, cwd, reused }` once the id is resumable.
 * @throws {BootstrapFailure} with a stable `code` the Adapter maps to HTTP.
 */
export async function bootstrapSession({ agents, sessions, persistence, state }, request, signal) {
    const { sessionId, cwd } = validRequest(request)
    const live = () => sessions.get(sessionId) !== undefined || agents.get(sessionId) !== undefined
    throwIfAborted(signal)

    // A live session in this process cannot be resumed; the ACP bridge would reject it too.
    if (live()) throw fail('conflict', 'session is already active')

    // An unfinished attempt must not be resumed: quarantine what it left behind.
    if (state?.pending(sessionId) !== undefined) {
        if (state.completed(sessionId) !== undefined) {
            state.abandon(sessionId)
        } else {
            let snapshot
            try {
                snapshot = await persistence.stat(sessionId)
            } catch (error) {
                throw fail('store_unavailable', detail(error))
            }
            try {
                state.recover(sessionId, snapshot)
            } catch (error) {
                throw fail('incomplete', `unfinished session bootstrap could not be recovered: ${detail(error)}`)
            }
        }
        throwIfAborted(signal)
    }

    if (await assertResumable(persistence, sessionId, cwd)) {
        return { ok: true, sessionId, cwd, reused: true }
    }

    // Re-check right before creating: the durability probe above may have taken time.
    throwIfAborted(signal)
    state?.begin(sessionId, cwd)
    let handle
    try {
        handle = await agents.create({
            sessionId,
            meta: { cwd },
            ...(signal === undefined ? {} : { signal }),
        })
    } catch (error) {
        // A withdrawn request must not fall through to the concurrent-create branch.
        throwIfAborted(signal)
        if (!isCreateConflict(error)) throw fail('store_unavailable', detail(error))
        // The id belongs to another creator; the pending record is not ours to recover.
        state?.abandon(sessionId)
        // Only a known create conflict may mean another creator already materialized it.
        if (await waitForMaterialized(persistence, sessionId, cwd, signal) && !live()) {
            return { ok: true, sessionId, cwd, reused: true }
        }
        if (live()) throw fail('conflict', 'session is still active after bootstrap')
        throw fail('store_unavailable', detail(error))
    }

    // Creation succeeded. Flush and disposal failures are storage failures; a readable
    // header is not evidence that the barrier or the release succeeded.
    let primary
    try {
        throwIfAborted(signal)
        // `session/new` relies on the same barrier: the attached log writer is what
        // materializes the session, and flush reports whether a listener took part.
        const durable = await sessions.flush(handle.agent.session)
        if (durable === false) throw new Error('session persistence did not participate in the durability barrier')
        throwIfAborted(signal)
    } catch (error) {
        primary = error
    }
    try {
        await handle.dispose()
    } catch (error) {
        primary ??= error
    }
    // The id becomes reusable only after create, flush, and release all succeeded.
    // A failed attempt keeps its pending record; the next request quarantines it.
    if (primary === undefined && !live()) {
        try {
            state?.complete(sessionId)
        } catch (error) {
            primary = error
        }
    }
    throwIfAborted(signal)
    if (primary !== undefined) {
        if (live()) throw fail('conflict', 'session is still active after bootstrap')
        throw fail('store_unavailable', detail(primary))
    }

    // dispose() must have released both registries before resume may run.
    if (live()) throw fail('conflict', 'session is still active after bootstrap')
    // Flush is the durability barrier; re-read the stored header to prove it landed.
    if (!await assertResumable(persistence, sessionId, cwd)) {
        throw fail('store_unavailable', 'session was not materialized')
    }
    return { ok: true, sessionId, cwd, reused: false }
}

function writeAtomic(file, value) {
    const temporary = file + '.' + randomUUID()
    try {
        writeFileSync(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
        renameSync(temporary, file)
    } finally {
        rmSync(temporary, { force: true })
    }
}

/** Preparation records live under DSH_HOME so a restarted child still knows about unfinished attempts. */
function stateDirectory(mailbox) {
    const home = process.env.DSH_HOME
    return home === undefined || home === '' ? join(mailbox, 'state') : join(home, 'agentarts-session-bootstrap')
}

/**
 * Mount the mailbox poller until the plugin is disposed.
 * @param ctx - Cordis context carrying the injected Agent, Session, and persistence services.
 */
export function apply(ctx) {
    const mailbox = process.env.DSH_AGENTARTS_BOOTSTRAP_DIR
    // Without the Adapter-provided mailbox this plugin is inert.
    if (!mailbox) return
    const state = new BootstrapState(stateDirectory(mailbox))
    try {
        state.sweep()
    } catch (error) {
        ctx.logger.warn(`DSH session bootstrap state sweep failed: ${detail(error)}`)
    }
    const services = { agents: ctx.agents, sessions: ctx.sessions, persistence: ctx.sessionPersistence, state }
    const inflight = new Map()
    const responsePath = name => join(mailbox, name.replace(/\.request$/, '.response'))

    async function respond(filename, signal) {
        const base = filename.slice(0, -'.request'.length)
        let outcome
        let nonce
        try {
            const contents = readFileSync(join(mailbox, filename), 'utf8')
            if (contents.length > MAX_REQUEST_BYTES) throw fail('invalid_request', 'Session bootstrap request is too large')
            const parsed = JSON.parse(contents)
            if (typeof parsed?.nonce === 'string') nonce = parsed.nonce
            outcome = await bootstrapSession(services, parsed, signal)
        } catch (error) {
            if (error?.code === 'ENOENT') return
            const known = error instanceof BootstrapFailure
            if (!known) {
                ctx.logger.warn(`DSH session bootstrap failed: ${error instanceof Error ? error.message : String(error)}`)
            }
            outcome = {
                ok: false,
                code: known ? error.code : 'store_unavailable',
                message: error instanceof Error ? error.message : 'DSH session bootstrap failed',
            }
        }
        // A withdrawn request must not leave a response behind.
        if (signal.aborted) return
        writeAtomic(join(mailbox, `${base}.response`), nonce === undefined ? outcome : { ...outcome, nonce })
    }

    function scan() {
        try {
            const files = new Set(readdirSync(mailbox).filter(name => REQUEST.test(name)))
            for (const [name, controller] of inflight) {
                if (files.has(name)) continue
                controller.abort()
                rmSync(responsePath(name), { force: true })
                inflight.delete(name)
            }
            const now = Date.now()
            for (const name of readdirSync(mailbox)) {
                if (!name.endsWith('.request') && !name.endsWith('.response')) continue
                if (inflight.has(name)) continue
                try {
                    if (now - statSync(join(mailbox, name)).mtimeMs > STALE_MS) {
                        rmSync(join(mailbox, name), { force: true })
                    }
                } catch {
                    // Removed by the Adapter between readdir and stat.
                }
            }
            for (const name of files) {
                if (inflight.has(name)) continue
                const controller = new AbortController()
                inflight.set(name, controller)
                void respond(name, controller.signal)
                    .catch(error => ctx.logger.warn(`DSH session bootstrap response: ${error instanceof Error ? error.message : String(error)}`))
                // The request stays in `inflight` until the Adapter withdraws the
                // file; otherwise our own response write would wake the watcher and
                // re-answer the same request.
            }
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                ctx.logger.warn(`DSH session bootstrap mailbox: ${error instanceof Error ? error.message : String(error)}`)
            }
        }
    }

    // The interval also covers coalesced filesystem notifications.
    const watcher = watch(mailbox, { persistent: false }, scan)
    watcher.on('error', error => ctx.logger.warn(`DSH session bootstrap watcher: ${error instanceof Error ? error.message : String(error)}`))
    const timer = setInterval(scan, 500)
    timer.unref()
    writeFileSync(join(mailbox, 'ready'), '', { mode: 0o600 })
    ctx.on('dispose', () => {
        watcher.close()
        clearInterval(timer)
        for (const controller of inflight.values()) controller.abort()
        inflight.clear()
        rmSync(join(mailbox, 'ready'), { force: true })
    })
}
