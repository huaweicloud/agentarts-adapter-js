import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session';
import { SessionHandleClosedError } from '@deepseek-ai/dsh-session-persistence';
import { dshCodec } from '../message-codec.mjs';
import { DshSessionPersistence } from '../session-persistence.mjs';
import { SessionJournal } from '../shared/agentarts-journal.mjs';
import { SessionStoreError } from '../shared/session-store-error.mjs';

// Guards for the deferred seed write: the inherited history plus its marker is
// split into 100-record message batches, and the whole split must be one durable
// operation. A flush that reports a committed prefix, or a failed batch that
// leaves the Session pending forever, would make the id unusable.

const id = 'fixture-session';
const header = { id, version: SESSION_FORMAT_VERSION, createdAt: 1000, isSeeded: true };
const inherited = 110;

function seededEvents() {
  const events = [];
  for (let seq = 0; seq < inherited; seq++) {
    events.push({ type: 'turn/start', seq, time: 1000 + seq, data: { turn: seq } });
  }
  events.push({ type: 'session/end-seed', seq: inherited, time: 1000 + inherited, data: { inherited: true } });
  return events;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((accept, refuse) => { resolve = accept; reject = refuse; });
  return { promise, resolve, reject };
}

const unavailable = () => new SessionStoreError('unavailable', 'HTTP 503', { status: 503 });

// One fake Messages data plane: Session rows, per-session message rows, per-call
// gates for the batch writes, and an optional failing batch position.
function memoryStore({ gates = [], failAt } = {}) {
  const sessions = new Map();
  const rows = new Map();
  const calls = [];
  return {
    sessions,
    rows,
    calls,
    async createSession({ id: sessionId, meta }) {
      if (sessions.has(sessionId)) {
        throw new SessionStoreError('already_exists', 'Session exists', { status: 409, code: 'AgentArts.01020101' });
      }
      const session = { id: sessionId, meta };
      sessions.set(sessionId, session);
      return session;
    },
    async getSession(sessionId) {
      const session = sessions.get(sessionId);
      if (!session) throw new SessionStoreError('not_found', 'missing session', { status: 404, code: 'AgentArts.01020005' });
      return session;
    },
    async listMessages(sessionId, { offset = 0, limit = 100 } = {}) {
      const stored = rows.get(sessionId) ?? [];
      return { total: stored.length, offset, items: stored.slice(offset, offset + limit) };
    },
    async appendMessages(sessionId, body) {
      const index = calls.push(body.prev_seq) - 1;
      const gate = gates[index];
      if (gate) await gate.promise;
      if (failAt !== undefined && index + 1 === failAt) throw unavailable();
      const stored = rows.get(sessionId) ?? [];
      if (body.prev_seq !== stored.length) {
        throw new SessionStoreError('conflict', 'position conflict', { code: 'SESSION_MESSAGE_POSITION_CONFLICT' });
      }
      const appended = body.messages.map((message, at) => ({ ...message, seq: body.prev_seq + at + 1 }));
      rows.set(sessionId, [...stored, ...appended]);
      return { count: appended.length, messages: appended };
    },
    async getMessage() {
      throw new SessionStoreError('not_found', 'missing message', { status: 404, code: 'AgentArts.01020005' });
    },
    async deleteSession(sessionId) {
      sessions.delete(sessionId);
      rows.delete(sessionId);
    },
  };
}

async function mountPersistence(t, store) {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(DshSessionPersistence, new SessionJournal(store, dshCodec));
  return ctx.sessionPersistence;
}

const settle = () => new Promise(resolve => setTimeout(resolve, 20));

test('a seed that spans several batches is durable as a whole', async t => {
  const first = deferred();
  const second = deferred();
  const store = memoryStore({ gates: [first, second] });
  const persistence = await mountPersistence(t, store);
  const handle = await persistence.create(header, { inheritedEventCount: inherited });

  const appending = handle.append(seededEvents());
  appending.catch(() => {});
  try {
    const flushing = handle.flush();
    let flushed = false;
    flushing.then(() => { flushed = true; }, () => {});

    first.resolve();
    await settle();
    assert.equal(store.rows.get(id).length, 100, 'the first batch is committed');
    assert.equal(flushed, false, 'flush must not report durability for a committed prefix');

    second.resolve();
    await appending;
    await flushing;
    assert.equal(store.rows.get(id).length, inherited + 1);
    assert.deepEqual(await persistence.stat(id), { header, revision: String(inherited + 1), eventCount: inherited + 1 });
  } finally {
    // Never leave a gated batch behind: the disposal below would wait for it forever.
    first.resolve();
    second.resolve();
  }
});

test('closing during a seed that spans several batches waits for every batch', async t => {
  const first = deferred();
  const second = deferred();
  const store = memoryStore({ gates: [first, second] });
  const persistence = await mountPersistence(t, store);
  const handle = await persistence.create(header, { inheritedEventCount: inherited });

  const appending = handle.append(seededEvents());
  appending.catch(() => {});
  try {
    const closing = handle.close();
    let closed = false;
    closing.then(() => { closed = true; }, () => {});

    first.resolve();
    await settle();
    assert.equal(closed, false, 'close must wait for the whole seed, not its first batch');

    second.resolve();
    await appending;
    await closing;
    assert.equal(store.rows.get(id).length, inherited + 1, 'a close mid-seed still lands the whole seed');
  } finally {
    first.resolve();
    second.resolve();
  }
});

test('a seed that fails in a later batch removes its Session and frees the id', async t => {
  const store = memoryStore({ failAt: 2 });
  const persistence = await mountPersistence(t, store);
  const handle = await persistence.create(header, { inheritedEventCount: inherited });

  await assert.rejects(handle.append(seededEvents()),
    error => error instanceof SessionStoreError && error.kind === 'unavailable');
  assert.equal(store.sessions.has(id), false, 'a half-seeded Session must be removed so its id stays retryable');
  assert.equal(await persistence.stat(id), undefined, 'a pending seed stays out of listings');

  const retried = await persistence.create(header, { inheritedEventCount: inherited });
  await retried.append(seededEvents());
  assert.deepEqual(await persistence.stat(id), { header, revision: String(inherited + 1), eventCount: inherited + 1 });
  assert.deepEqual(store.calls, [0, 100, 0, 100], 'the retry writes the whole seed from the first batch again');
});

test('a failed seed closes its handle and leaves no half-seeded Session behind', async t => {
  const store = memoryStore({ failAt: 1 });
  const persistence = await mountPersistence(t, store);
  const handle = await persistence.create(header, { inheritedEventCount: inherited });
  await assert.rejects(handle.append(seededEvents()),
    error => error instanceof SessionStoreError && error.kind === 'unavailable');
  await assert.rejects(handle.append(seededEvents()), SessionHandleClosedError,
    'the handle is closed once its seed is discarded');
  assert.equal(store.sessions.has(id), false);
});
