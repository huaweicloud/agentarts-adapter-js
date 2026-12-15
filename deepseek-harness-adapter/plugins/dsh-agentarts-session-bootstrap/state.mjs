import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export class BootstrapFailure extends Error {
    constructor(code, message) {
        super(message)
        this.name = 'BootstrapFailure'
        this.code = code
    }
}

export function fail(code, message) {
    return new BootstrapFailure(code, message)
}

export function writeAtomic(file, value) {
    const temporary = file + '.' + randomUUID()
    try {
        writeFileSync(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
        renameSync(temporary, file)
    } finally {
        rmSync(temporary, { force: true })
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

const hash = value => createHash('sha256').update(value).digest('hex')
const SQLITE_BUSY = 5
const incomplete = () => fail('incomplete', 'the preparation requires recovery; delete that session to release the id')

/** State follows the store, independently of the lifetime of the child mailbox. */
export class BootstrapState {
    static forStore(persistence, env = process.env) {
        // DSH's native and optimized JSONL implementations expose the same
        // store through config.root and rootDir respectively.
        const root = persistence.rootDir ?? persistence.config?.root
        const legacy = env.DSH_HOME && join(env.DSH_HOME, 'agentarts-session-bootstrap', 'pending')
        if (typeof root === 'string' && root) {
            return new BootstrapState(join(resolve(root), '.agentarts-session-bootstrap'), root, legacy)
        }
        const base = env.AGENTRUN_DIR || env.DSH_HOME || join(homedir(), '.dsh')
        const namespace = persistence.storageNamespace ?? JSON.stringify([
            persistence.name, env.AGENTARTS_MEMORY_DATA_ENDPOINT, env.AGENTARTS_MEMORY_SPACE_ID,
        ])
        return new BootstrapState(join(base, 'agentarts-session-bootstrap', hash(namespace)), undefined, legacy)
    }

    constructor(directory, root, legacy) {
        this.directory = directory
        this.legacy = legacy
        for (const name of ['locks', 'pending', 'quarantine']) {
            mkdirSync(join(directory, name), { recursive: true, mode: 0o700 })
        }
        if (root) this.root = realpathSync(root)
    }

    pendingPath(id) {
        return join(this.directory, 'pending', hash(id) + '.json')
    }

    pending(id) {
        // Old markers were not store-scoped. They cannot authorize a move.
        if (this.legacy && readMarker(join(this.legacy, hash(id) + '.json')) !== undefined) throw incomplete()
        const marker = readMarker(this.pendingPath(id))
        if (marker !== undefined && (marker?.sessionId !== id || !marker.attempt)) throw incomplete()
        return marker
    }

    /** Claim before the first stat, including for check-only requests and retries. */
    async exclusive(id, run) {
        // Use only SQLite's OS-backed writer lock. No session data is stored
        // here. Keep the file in place so all contenders lock the same inode.
        const lock = new DatabaseSync(join(this.directory, 'locks', hash(id) + '.sqlite'), { timeout: 0 })
        try {
            try {
                lock.exec('BEGIN IMMEDIATE')
            } catch (error) {
                if (error.errcode === SQLITE_BUSY) throw fail('conflict', 'session bootstrap is busy')
                throw error
            }
            return await run(randomUUID())
        } finally {
            // Closing rolls back the empty transaction. If the host dies, the
            // OS releases the lock and the next host still checks pending.
            lock.close()
        }
    }

    begin(id, cwd, attempt) {
        if (this.pending(id)) throw incomplete()
        writeAtomic(this.pendingPath(id), { sessionId: id, cwd, attempt })
    }

    // An absent marker is the only completed state. Never expire a pending
    // claim by age, or let a late completion clear another attempt's record.
    finish(id, attempt) {
        if (!attempt || this.pending(id)?.attempt !== attempt) throw incomplete()
        rmSync(this.pendingPath(id))
    }

    /**
     * Bind recovery to the factory's own session and the exact failed log.
     *
     * The creation time of the factory's session anchors the ownership and is
     * written as soon as the session exists - before the log does. An attempt
     * that dies between the flush and this record still leaves proof that the
     * stored session is the one it created.
     */
    remember(id, attempt, header, snapshot) {
        const pending = this.pending(id)
        if (pending?.attempt !== attempt || header?.id !== id || header.cwd !== pending.cwd ||
            !Number.isFinite(header.createdAt)) return
        const anchor = { ...pending, createdAt: header.createdAt }
        const archive = this.identify(anchor, snapshot)
        writeAtomic(this.pendingPath(id), archive ? { ...anchor, archive } : anchor)
    }

    identify(pending, snapshot) {
        if (!snapshot) return
        const { header, location, revision } = snapshot
        if (!this.root || location?.kind !== 'jsonl' || !location.path || !revision ||
            header.id !== pending.sessionId || header.cwd !== pending.cwd || header.origin === 'subagent') return
        // The log may not exist yet: the attempt that died before the flush
        // still has to be able to name the file it would have written.
        const file = this.resolveFile(location.path)
        // Only the current JSONL log at <root>/<project>/<session>/<log>.
        // Never move a project, other generations, or the writer's session.lock.
        if (dirname(dirname(dirname(file))) !== this.root || file !== resolve(location.path) ||
            !/^session\.v4\.jsonl(?:\.zstd)?$/.test(basename(file))) return
        return { file, revision, createdAt: header.createdAt }
    }

    resolveFile(path) {
        try { return realpathSync(path) } catch { return resolve(path) }
    }

    /**
     * The stored session is the one this attempt created.
     *
     * A recorded log must still be the same file, revision and creation time.
     * Without a recorded log the creation time anchors the ownership: the
     * stored session with that creation time is the one this attempt created,
     * and no other writer could have touched it - the id was never resumable.
     */
    owns(pending, snapshot, archive) {
        const header = snapshot?.header
        if (header?.id !== pending.sessionId || header?.cwd !== pending.cwd) return false
        if (pending.archive !== undefined) {
            return archive !== undefined && archive.file === pending.archive.file &&
                archive.revision === pending.archive.revision && archive.createdAt === pending.archive.createdAt
        }
        return pending.createdAt !== undefined && header.createdAt === pending.createdAt
    }

    async recover(persistence, pending, snapshot) {
        const { sessionId: id, attempt } = pending
        if (snapshot !== undefined) {
            const archive = this.identify(pending, snapshot)
            // A store without a local log cannot isolate the failed session:
            // keep the record until the backend confirms it is gone.
            if (!archive) throw incomplete()
            if (!this.owns(pending, snapshot, archive)) throw incomplete()
            // A new writer may have opened or replaced this file since stat.
            // The DSH write lease covers the second check and the atomic rename.
            const lease = await persistence.open(id, 'write')
            try {
                const current = await persistence.stat(id)
                const target = this.identify(pending, current)
                if (this.pending(id)?.attempt !== attempt || !this.owns(pending, current, target)) throw incomplete()
                // The log the store points at now is the one to move: an attempt
                // that died after the flush never recorded it.
                if (existsSync(target.file)) {
                    renameSync(target.file, join(this.directory, 'quarantine', hash(id) + '-' + randomUUID()))
                }
            } finally {
                await lease.close()
            }
        }
        this.finish(id, attempt)
    }
}
