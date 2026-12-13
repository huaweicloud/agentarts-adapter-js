# Vendored from upstream

`src/` and `locale/` in this package are a verbatim copy of
`packages/acp/acp/src` and `packages/acp/acp/locale` from the
[deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) repository
(MIT licensed), taken from the `feat/agentarts-managed-acp` branch:

- upstream base: `master` @ `2e39e70496` (`@deepseek-ai/dsh-acp` 0.2.2-rc.5)
- vendored revision: `feat/agentarts-managed-acp` @ `a2335adf6e`

The branch carries the AgentArts managed-session alignment (capability
advertisement in `initialize`, host-authorized session id in `session/new`
`_meta`, resume-by-id, cwd conflict / seed-pending propagation, and bridge
quiesce), all confined to this one package — no other deepseek-harness package
is modified. Upstream itself stays untouched; this vendor copy is how the
AgentArts deployment substitutes the bridge without patching the installed
`@deepseek-ai/dsh-acp`.

## How it is deployed

The adapter profile (`DSH_CLOUD_PERF=managed-sessions`) vendors this package
into `DSH_HOME/profiles/acp` and lists it in `dsh.profile.bundles`. This
bundle's `cordis.patch.yml` disables the official `acp` row and inserts the
`acp-agentarts` row in its place.

## Re-syncing after an upstream release

1. Update the local `deepseek-harness` clone, rebase
   `feat/agentarts-managed-acp` onto the new `master`, run the upstream test
   lanes (`packages/acp/acp/tests` unit lane with coverage, the
   `apps/cli/tests/profiles/acp` real-process lane, and the snapshot lanes).
2. Copy `packages/acp/acp/src/*.ts` over `src/` and
   `packages/acp/acp/locale/*` over `locale/`.
3. Update the revisions above, then bump `engines.dsh` (keep a range that
   spans the dsh version the image installs and the source-checkout version
   used for local composition tests, with an exclusive upper bound at the next
   minor: `>=0.2.2-rc.3 <0.3.0`) and, if needed, the `peerDependencies` /
   `devDependencies` versions.
4. `pnpm install && pnpm --filter @agentarts/dsh-agentarts-acp run build`, then
   run the adapter-side composition regression before shipping.
