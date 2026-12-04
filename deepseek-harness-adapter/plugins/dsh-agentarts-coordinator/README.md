# AgentArts A2A coordinator

Adds the **client half** of A2A to DeepSeek Harness. The adapter already
publishes this Agent as an A2A worker (`createA2aService` in
`adapter/src/handlers/sdk-protocols.ts`); this plugin lets the Agent delegate
work to *other* A2A agents through four ordinary tools.

No npm dependencies, no build step. The plugin speaks the A2A 1.0 JSON-RPC
profile directly, which is the same profile the adapter serves.

## What it can do

| Capability | Switch | Behaviour |
| --- | --- | --- |
| Whole plugin | `enabled` | `false` registers nothing at all — identical to not having the plugin |
| Allowlist | `agents` | The only source of outbound endpoints. Empty list = plugin stays inert |
| Tools | registered when the allowlist is non-empty | `a2a_agents`, `a2a_delegate`, `a2a_task`, `a2a_cancel` |

The model never supplies a URL: it can only name an agent from the
configuration. That is the SSRF boundary as well as the routing rule.

## What it cannot do

- **No automatic routing.** There is no planner that picks an agent for you; the
  model decides whether a delegation is worth it, guided by one prompt section.
- **No gRPC and no A2A 0.3.** Only the JSON-RPC 1.0 profile the adapter exposes.
- **No artifact download.** URL and binary parts are described (and text parts
  truncated), never fetched — a remote agent cannot make this process open an
  arbitrary URL.
- **No hierarchical task tree.** Tasks are flat: `task_id` plus `context_id`.

## Requirements

A downstream A2A agent that publishes `/.well-known/agent-card.json` and a
JSON-RPC interface. If the deployment requires bearer auth (the adapter's own
A2A service does), put the token in the environment and point `tokenEnv` at it.

| Variable | Required | Meaning |
| --- | --- | --- |
| `AGENTARTS_A2A_ENABLED` | | `1`/`true`/`on` or `0`/`false`/`off`; wins over the row |
| `AGENTARTS_A2A_AGENTS` | | JSON array of agent entries; replaces the row's list |
| `AGENTARTS_A2A_TOKEN_*` | | per-agent bearer token, named by that agent's `tokenEnv` |

In an ACP deployment these variables must cross the adapter → DSH boundary.
The adapter forwards `AGENTARTS_A2A_*` to the child for exactly this reason.

## Configuration

```yaml
- id: dsh-agentarts-coordinator
  config:
    enabled: true
    agents:
      - name: research
        url: https://research.example.com
        tokenEnv: AGENTARTS_A2A_TOKEN_RESEARCH
        description: Deep research and source gathering.
    requestTimeoutMs: 30000
    delegateWaitMs: 15000
    pollIntervalMs: 1000
    maxMessageChars: 20000
    maxArtifactChars: 8000
    maxInFlight: 4
    cardCacheMs: 300000
```

`url` is the agent's base origin. `cardUrl` and `endpoint` are optional
overrides for deployments that publish the card or the RPC route elsewhere.

## Tools

| Tool | Purpose |
| --- | --- |
| `a2a_agents` | List configured agents with their card, skills and reachability (`refresh` re-fetches) |
| `a2a_delegate` | Send one self-contained brief, wait `wait_ms`, return the answer or a running task id |
| `a2a_task` | Poll one task, optionally waiting a bounded time; reports `needs_input` |
| `a2a_cancel` | Ask the remote agent to cancel a task |

A delegation that outlives `delegateWaitMs` returns `pending: true` with the
`task_id`; the model can keep polling without holding the turn open.

## Install

In this monorepo the plugin lives at
`deepseek-harness-adapter/plugins/dsh-agentarts-coordinator`. It is vendored
into the `acp` profile by `prepare-profile` together with the other Host
bundles; the profile row ships with an empty allowlist.

Run `/a2a` in a session for status, `/a2a agents` for the cards, and
`/a2a help` for the capability list rendered from the current switches.

## Test

```sh
cd deepseek-harness-adapter/plugins/dsh-agentarts-coordinator
node --test "test/*.test.mjs"
```

The tests spin up a local JSON-RPC server and assert the exact envelope, the
bearer header, task polling, truncation and the error messages.
