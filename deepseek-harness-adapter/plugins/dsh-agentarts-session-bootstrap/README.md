# Session bootstrap mailbox

Materializes an externally assigned DSH session id so the ACP bridge can attach
it with `session/resume`.

## Why

`session/new` mints its own id (`randomUUID()` in `@deepseek-ai/dsh-acp`), and the
ACP schema has no id input on that method. `session/resume` accepts an external
id but refuses an id that is not durable or still active in the process. This
plugin satisfies both conditions before the Adapter calls `session/resume`:

1. `ctx.sessions.prepare(id, { meta: { cwd } })` builds the same immutable
   header `session/new` would store.
2. `ctx.sessionPersistence.create(header)` claims the id.
3. `handle.flush()` materializes the header-only log (a JSONL `close` without a
   flush would drop an unmaterialized session).
4. `handle.close()` releases the in-process writer and the filesystem lease.

No SessionStore entry and no Agent are created, so the ACP resume gate sees the
id as persisted and inactive.

## Wire contract

The Adapter points `DSH_AGENTARTS_BOOTSTRAP_DIR` at a child-private directory
and passes `cordis.patch.yml` through `dsh acp --patch`.

| File | Direction | Fields |
| --- | --- | --- |
| `ready` | plugin → Adapter | present once the mailbox is watched |
| `<uuid>.request` | Adapter → plugin | `{ "v": 1, "sessionId": string, "cwd": absolute string, "nonce"?: string }` |
| `<uuid>.response` | plugin → Adapter | `{ "ok": true, "sessionId", "cwd", "reused": boolean }` or `{ "ok": false, "code", "message" }` |

`code` values: `invalid_request`, `not_resumable`, `cwd_mismatch`, `conflict`,
`store_unavailable`. Requests and responses are published through a temporary
file plus rename; stale entries are removed after five minutes.

## Configuration

| Environment | Meaning |
| --- | --- |
| `DSH_AGENTARTS_BOOTSTRAP_DIR` | mailbox directory; without it the plugin is inert |

No other configuration exists: the Adapter always assigns the
`x-hw-agentarts-session-id` value as the DSH session id.
