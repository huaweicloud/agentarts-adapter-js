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
| `<uuid>.request` | Adapter → plugin | `{ "v": 1, "sessionId": string, "cwd": absolute string, "nonce"?: string }` |
| `<uuid>.response` | plugin → Adapter | `{ "ok": true, "sessionId", "cwd", "reused": boolean }` or `{ "ok": false, "code", "message" }` |

`code` values: `invalid_request`, `not_resumable`, `cwd_mismatch`, `conflict`,
`store_unavailable`, `incomplete`. Requests and responses are published through
a temporary file plus rename; stale entries are removed after five minutes.

## Preparation state

A `stat` hit only proves that some archive exists, not that this bootstrap
finished. Before creating, the plugin writes a pending record under
`DSH_HOME/agentarts-session-bootstrap/pending/` (keyed by the hashed session id).
Only after `create` + `flush` + `dispose` all succeed is it atomically renamed to
`completed/`.

If an attempt fails or is cancelled, the pending record stays. The next request
for the same id does not resume that archive: the plugin moves the session
directory left by the unfinished attempt into `quarantine/` (preserved, never
deleted) and creates a fresh session there. If the directory cannot be moved,
the request fails with `incomplete` instead of resuming a half-initialized
session.

Only the persistence layer's explicit `SessionAlreadyExistsError` /
`SessionAlreadyOwnedError` are treated as a concurrent-create race. Arbitrary
errors — including startup listeners that flush and then throw — remain storage
failures.

## Configuration

| Environment | Meaning |
| --- | --- |
| `DSH_AGENTARTS_BOOTSTRAP_DIR` | mailbox directory; without it the plugin is inert |
| `DSH_HOME` | hosts the preparation-state directory; the mailbox is used when unset |

No other configuration exists: the Adapter always assigns the
`x-hw-agentarts-session-id` value as the DSH session id.
