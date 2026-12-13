# @agentarts/dsh-agentarts-acp

AgentArts build of the DSH ACP bridge (`@deepseek-ai/dsh-acp`) with AgentArts
managed-session alignment.

Loaded as a Cordis bundle by the AgentArts adapter profile when
`DSH_CLOUD_PERF=managed-sessions` is set: this package's
[`cordis.patch.yml`](cordis.patch.yml) disables the official `acp` row from
`@deepseek-ai/dsh-acp-app` and inserts the `acp-agentarts` row in its place.
The stock `@deepseek-ai/dsh-acp` install is never modified.

With `managedSessions` unset the bridge behaves exactly like the official one.
With `managedSessions: true` (rendered by the adapter when the flag is on):

- `initialize` advertises the `com.huaweicloud-agentarts/managed` extension;
- `session/new` accepts `_meta["com.huaweicloud-agentarts/managed"]` carrying
  the platform session id and workspace root, and uses that id as the ACP
  session id (instead of minting a UUID), so persistence keys align with
  AgentArts platform session ids and cross-instance recovery resolves by id;
- resume-by-id, project-directory conflict (`session_cwd_mismatch` → 409) and
  seed-pending (`session_initializing` → 503) semantics follow the platform
  contract.

Source provenance and re-sync instructions: [VENDORED.md](VENDORED.md).
