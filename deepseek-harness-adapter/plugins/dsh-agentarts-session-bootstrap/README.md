# Session bootstrap mailbox

Materializes an externally assigned DSH session id so the ACP bridge can attach
it with `session/resume`.

## Why

`session/new` mints its own id (`randomUUID()` in `@deepseek-ai/dsh-acp`), and the
ACP schema has no id input on that method. `session/resume` accepts an external
id but refuses an id that is not durable or still active in the process. This
plugin satisfies both conditions before the Adapter calls `session/resume`:

1. `ctx.agents.create({ sessionId, meta: { cwd } })` creates the session and its
   Agent through the normal factory — the same path `session/new` uses, so the
   stored header is exactly what resume expects.
2. `ctx.sessions.flush(agent.session)` is the durability barrier: the attached
   log writer materializes the header. A JSONL `close` without a flush would
   drop an unmaterialized session.
3. `await handle.dispose()` stops the Agent, closes its write handle, and removes
   the Agent and Session registrations. Resume rejects an id that is still live,
   so disposal must complete before the reply.

## Wire contract

The Adapter points `DSH_AGENTARTS_BOOTSTRAP_DIR` at a child-private directory
and passes `cordis.patch.yml` through `dsh acp --patch`.

| File | Direction | Fields |
| --- | --- | --- |
| `ready` | plugin → Adapter | present once the mailbox is watched |
| `<uuid>.request` | Adapter → plugin | `sessionId`, absolute `cwd`, optional `nonce`, and either `"v": 1` to prepare or `"v": 2, "mode": "check"` to check only |
| `<uuid>.response` | plugin → Adapter | `{ "ok": true, "sessionId", "cwd", "reused": boolean }` or `{ "ok": false, "code", "message" }` |

`code` values: `invalid_request`, `not_resumable`, `cwd_mismatch`, `conflict`,
`store_unavailable`, `incomplete`. Requests and responses are published through
a temporary file plus rename; stale entries are removed after five minutes.

## Preparation state

Only a newly assigned ID may create or recover a session. An explicit
`acpSessionId` or stored binding sends a check-only request for the actual DSH
ID. A v1 host rejects that request before any creation. Missing archives return
404. An unfinished archive returns 503 (`session_bootstrap_incomplete`).

Before the first storage lookup the host takes a per-ID write lock using
Node's built-in `node:sqlite` and `BEGIN IMMEDIATE`. A competing request for
the same ID receives 409. Closing the connection or terminating the process
releases the lock. The file `locks/<sha256(sessionId)>.sqlite` stays in place
for reuse and contains no session data. All hosts sharing a store must use
a filesystem that supports SQLite file locking across those hosts.

Before creation the host writes `pending/<sha256(sessionId)>.json`. It removes
the record after successful creation, flush, disposal, header verification and
a final cancellation check, or after confirming that recovery is safe. Pending
records survive process exit and have no TTL.

For JSONL, state lives in `<session root>/.agentarts-session-bootstrap/`.
The record names the creation time of the session the factory returned, which
anchors the ownership: the stored session with that creation time is the one
this attempt created, and no other writer could have touched it because the id
was never resumable. The anchor is written as soon as the session exists, so
an attempt that dies between the flush and the next record still leaves proof
of ownership. The matching log path and revision are recorded as well when the
store reports them. A retry takes the DSH write lease, checks the identity
again, and atomically moves only the matching v4 log into `quarantine/`. The
session directory and lock file stay in place. A missing log permits a fresh
attempt. Unverified or changed logs stay intact.

For AgentArts Memory, persist and share `AGENTRUN_DIR` across all hosts using
the same store. State lives in `agentarts-session-bootstrap/<namespace hash>/`
under that directory. The persistence plugin supplies the endpoint and space
as its storage namespace. Without `AGENTRUN_DIR`, the host uses `DSH_HOME`
or `~/.dsh`. A pathless snapshot cannot be quarantined. The host keeps the
pending record and returns 503 until the backend confirms the archive is gone.

## Operator recovery

When upgrading from the exclusive-file implementation, stop all old hosts
sharing the store before starting the new version. Old extensionless lock
files are ignored. Never unlink SQLite lock files while hosts are running.
A crashed check-only request needs no manual unlock.

Stop writers for the ID before intervening. Keep the pending record.
If a log has changed, ownership is unclear, or
an older unscoped marker exists in `DSH_HOME/agentarts-session-bootstrap/pending/`,
back up and reconcile the archive with the original attempt first. Only clear
a pending record after verifying the session completed or its incomplete data
was safely rolled back. Never delete a remote session solely by matching ID.

Every `session_bootstrap_incomplete` response says how the blocked ID is
released: deleting that session lets the next request clear the pending
record, because the archive is then confirmed gone. The Runtime keeps that
reason in its error message, so the caller sees it next to the 503.
