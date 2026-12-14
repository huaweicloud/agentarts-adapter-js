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

The host claims the ID with an exclusive file in `locks/` before its first
storage lookup. A competing request receives 409. The host writes
`pending/<sha256(sessionId)>.json` before creation. It removes the record only
after a successful create, flush, disposal, header check and final cancellation
check, or after confirming that recovery is safe. Pending records have no TTL.

For JSONL, state lives in `<session root>/.agentarts-session-bootstrap/`.
If startup fails after the factory identifies the session, the host records
the matching log path, creation time and revision. A retry takes the DSH write
lease, checks the identity again, and atomically moves only the matching v4
log into `quarantine/`. The session directory and lock file stay in place.
A missing log permits a fresh attempt. Unverified or changed logs stay intact.

For AgentArts Memory, persist and share `AGENTRUN_DIR` across all hosts using
the same store. State lives in `agentarts-session-bootstrap/<namespace hash>/`
under that directory. The persistence plugin supplies the endpoint and space
as its storage namespace. Without `AGENTRUN_DIR`, the host uses `DSH_HOME`
or `~/.dsh`. A pathless snapshot cannot be quarantined. The host keeps the
pending record and returns 503 until the backend confirms the archive is gone.

## Operator recovery

Stop writers for the ID before intervening. A process killed during a request
may leave a lock. Verify the owner is gone on every host before removing that
lock. Keep the pending record. If a log has changed, ownership is unclear, or
an older unscoped marker exists in `DSH_HOME/agentarts-session-bootstrap/pending/`,
back up and reconcile the archive with the original attempt first. Only clear
a pending record after verifying the session completed or its incomplete data
was safely rolled back. Never delete a remote session solely by matching ID.
