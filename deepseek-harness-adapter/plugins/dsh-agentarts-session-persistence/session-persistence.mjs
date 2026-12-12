import { randomUUID } from 'node:crypto';
import { SessionPersistence, SessionPersistenceRevision, assertContiguous, assertStoredId, assertVersion,
  materializeAppendBatch, materializeCreateHeader, validateStoredEvents,
  SessionAlreadyExistsError, SessionAlreadyOwnedError,
  SessionPersistenceNotFoundError, SessionReadOnlyError, SessionHandleClosedError } from '@deepseek-ai/dsh-session-persistence';
import * as dshSession from '@deepseek-ai/dsh-session';
import { HarnessError } from '@deepseek-ai/dsh-llm';
import { harnessMetadata, SessionSeedPendingError } from './shared/agentarts-journal.mjs';

const { SessionLogOffset } = dshSession;

function persistenceError(id, error) {
  if (error?.kind === 'missing_fork_prefix') return new HarnessError(error.message, error.code);
  if (error?.kind === 'already_exists') return new SessionAlreadyExistsError(id);
  if (error?.kind === 'not_found') return new SessionPersistenceNotFoundError(id);
  return error;
}

function records(events) {
  return events.map(event => ({ id: 'dsh:' + event.seq, type: event.type,
    timestamp: new Date(event.time).toISOString(),
    payload: event }));
}

export class DshSessionPersistence extends SessionPersistence {
  constructor(ctx, journal) {
    super(ctx);
    this.journal = journal;
    this.handles = new Set();
    this.writers = new Map();
    this.disposing = false;
    ctx.on('session/event', (session, event) => {
      const handle = this.writers.get(session.id);
      if (handle && !handle.closed) handle.append([event]).catch(error => ctx.logger.error(`Session persistence failed for ${session.id}: ${error}`));
    });
    ctx.on('session/flush', session => this.writers.get(session.id)?.waitForDurability());
    ctx.on('session/disposed', session => {
      const handle = this.writers.get(session.id);
      if (handle) handle.close().catch(error => ctx.logger.error(`Session close failed for ${session.id}: ${error}`));
    });
    ctx.effect(() => async () => {
      this.disposing = true;
      const results = await Promise.allSettled([...this.handles].map(h => h.close()));
      const errors = results.filter(r => r.status === 'rejected').map(r => r.reason);
      if (errors.length) throw new AggregateError(errors, 'Session persistence disposal failed');
    });
  }
  async create(header, options = {}) {
    options.signal?.throwIfAborted();
    const meta = materializeCreateHeader(header);
    assertVersion(meta);
    const inherited = SessionLogOffset(options.inheritedEventCount ?? 0);
    const parent = options.parentSource;
    const deferredSeed = meta.isSeeded && !parent;
    const events = parent ? materializeAppendBatch(parent.events) : [];
    if (!deferredSeed) {
      // DSH 0.2.3 moved session construction out of dsh-session and exports log validation there.
      if (dshSession.Session) dshSession.Session.create(meta.id, events, meta, inherited);
      else dshSession.checkSessionLog(meta.id, meta, events, inherited, 'snapshot');
    }
    const seed = { inherited_event_count: inherited };
    if (deferredSeed) seed.initial_event_count = inherited + 1;
    if (parent) {
      if (!Number.isSafeInteger(parent.endSeq) || parent.endSeq < 0 || parent.endSeq > events.length) throw new RangeError('Invalid fork prefix');
      Object.assign(seed, { parent_session_id: parent.sessionId,
        parent_end_seq: parent.endSeq, records: records(events.slice(parent.endSeq)) });
    }
    return this.openWriter(meta.id, () => this.journal.create(meta.id, 'dsh/v1', meta, seed, options), deferredSeed);
  }
  async open(id, access, options = {}) {
    options.signal?.throwIfAborted();
    if (access === 'write') return this.openWriter(id, () => this.journal.open(id, options.signal));
    try {
      return this.track(id, await this.journal.head(id, options.signal));
    } catch (error) {
      throw persistenceError(id, error);
    }
  }
  async openWriter(id, acquire, deferredSeed = false) {
    if (this.disposing) throw new Error('DSH session persistence is closing');
    if (this.writers.has(id)) throw new SessionAlreadyOwnedError(id);
    // Reserve before the first await and retain ownership until close has drained.
    this.writers.set(id, null);
    let writer;
    try {
      writer = await acquire();
      return this.track(id, writer.session, writer, deferredSeed);
    } catch (error) {
      await writer?.close();
      throw persistenceError(id, error);
    } finally {
      if (this.writers.get(id) === null) this.writers.delete(id);
    }
  }
  track(id, head, writer, deferredSeed = false) {
    if (this.disposing) throw new Error('DSH session persistence is closing');
    const runtime = harnessMetadata(head, { allowPendingSeed: deferredSeed });
    if (runtime.format !== 'dsh/v1') throw new Error('Unsupported DSH session format');
    assertStoredId(id, runtime.header);
    assertVersion(runtime.header);
    const handle = new DshSessionHandle(this.journal, id, head, runtime, writer, deferredSeed, closed => {
      this.handles.delete(closed);
      if (this.writers.get(id) === closed) this.writers.delete(id);
    });
    this.handles.add(handle);
    if (writer) this.writers.set(id, handle);
    return handle;
  }
  async stat(id, options = {}) {
    options.signal?.throwIfAborted();
    try {
      const head = await this.journal.head(id, options.signal);
      return { header: harnessMetadata(head).header, revision: SessionPersistenceRevision(head.revision), eventCount: head.next_seq };
    } catch (error) { if (error instanceof SessionSeedPendingError || error?.kind === 'not_found') return undefined; throw error; }
  }
  async lookupPlatformSession(id, { signal } = {}) {
    signal?.throwIfAborted();
    const head = await this.journal.head(id, signal, { allowMissing: true });
    if (!head) return { state: 'missing' };
    try {
      const { header } = harnessMetadata(head);
      assertStoredId(id, header);
      assertVersion(header);
      return { state: 'ready', header };
    } catch (error) {
      if (error instanceof SessionSeedPendingError) return { state: 'initializing' };
      throw error;
    }
  }
  async forkSession(id, target = randomUUID()) {
    return this.openWriter(target, () => this.journal.forkRuntimeSession(id, target));
  }
  async list(options = {}) {
    const entries = [];
    for await (const item of this.journal.listSessions({ signal: options.signal })) {
      const snapshot = await this.stat(item.id, options);
      if (snapshot) entries.push(snapshot);
    }
    return entries;
  }
  async flush() {
    const writers = [...this.writers.values()].filter(handle => handle !== null);
    const results = await Promise.allSettled(writers.map(handle => handle.waitForDurability()));
    const errors = results.filter(r => r.status === 'rejected').map(r => r.reason);
    if (errors.length) throw new AggregateError(errors, 'DSH session flush failed');
  }
}

class DshSessionHandle {
  constructor(journal, id, head, runtime, writer, deferredSeed, release) {
    this.journal = journal;
    this.release = release;
    this.id = id;
    this.header = runtime.header;
    this.inheritedEventCount = SessionLogOffset(runtime.inherited_event_count ?? 0);
    this.access = writer ? 'write' : 'read';
    this.writer = writer;
    this.deferredSeed = deferredSeed;
    this.closed = false;
    this.lastCount = head.next_seq;
  }
  check(operation, write = false) {
    if (this.closed) throw new SessionHandleClosedError(this.id, operation);
    if (write && this.access !== 'write') throw new SessionReadOnlyError(this.id, operation);
  }
  async read(offset = 0, length, options = {}) {
    this.check('read');
    options.signal?.throwIfAborted();
    if (!Number.isSafeInteger(offset) || offset < 0 || (length !== undefined && (!Number.isSafeInteger(length) || length < 0))) throw new RangeError('Invalid read range');
    await this.writer?.flush();
    const head = await this.journal.head(this.id, options.signal);
    harnessMetadata(head);
    if (head.next_seq < this.lastCount) throw new Error('Session log regressed');
    this.lastCount = head.next_seq;
    const raw = await this.journal.records(this.id, 0, undefined, options.signal, head);
    const events = validateStoredEvents(this.header, raw.map(r => r.payload));
    assertContiguous(this.id, events, 0);
    return { eventState: 'shared-frozen', events: events.slice(offset, length === undefined ? undefined : offset + length) };
  }
  async append(events, options = {}) {
    this.check('append', true);
    options.signal?.throwIfAborted();
    const batch = validateStoredEvents(this.header, [...materializeAppendBatch(events)]);
    if (!batch.length) return;
    assertContiguous(this.id, batch, batch[0].seq);
    try {
      if (this.deferredSeed) {
        const marker = batch[this.inheritedEventCount];
        if (batch[0].seq !== 0 || marker?.type !== 'session/end-seed' || marker.data.inherited !== true) {
          throw new Error('Missing initial inherited Session history');
        }
        const segments = [...this.journal.batches(records(batch))];
        let offset = 0;
        for (const segment of segments) {
          await this.writer.append(segment, offset, undefined, offset === 0 ? options.signal : undefined);
          offset += segment.length;
        }
        this.deferredSeed = false;
      } else await this.writer.append(records(batch), batch[0].seq, undefined, options.signal);
    }
    catch (error) { throw persistenceError(this.id, error); }
  }
  async flush(options = {}) {
    this.check('flush', true);
    options.signal?.throwIfAborted();
    try { await this.writer.flush(); } catch (error) { throw persistenceError(this.id, error); }
  }
  waitForDurability() { return this.closing ?? this.flush(); }

  async close() {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = (async () => {
      try { await this.writer?.close(); }
      catch (error) { throw persistenceError(this.id, error); }
      finally { this.release(this); }
    })();
    return this.closing;
  }
  async [Symbol.asyncDispose]() { await this.close(); }
}
