/**
 * dsh-agentarts-coordinator — the A2A client half of the adapter.
 *
 * The adapter publishes this Agent as an A2A worker (`createA2aService` in
 * `adapter/src/handlers/sdk-protocols.ts`). This plugin is the other direction:
 * it lets the Agent delegate work to *other* A2A agents that the deployment
 * configured, and it does so as four ordinary tools, so the model stays in
 * charge of when a delegation is worth it.
 *
 * | switch | effect |
 * | --- | --- |
 * | `enabled` | the whole plugin; `false` registers nothing at all |
 * | `agents` | the allowlist; an empty list keeps the plugin inert |
 *
 * Tools are registered only when the allowlist is non-empty: an unconfigured
 * deployment behaves exactly like a profile without this plugin.
 *
 * @module @agentarts/dsh-agentarts-coordinator
 */

import { A2AClient } from './src/client.js'
import { resolveConfig } from './src/config.js'
import { createLogger } from './src/log.js'
import { TOOLS_PROMPT, applyTools } from './src/tools.js'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'dsh-agentarts-coordinator'

/** The tool registry is the one service this plugin cannot work without. */
export const inject = ['tools']

/** System-prompt section order for the tool guidance (tool guidance lives at 100–199). */
const PROMPT_ORDER = 107

/**
 * Register the plugin.
 *
 * @param {object} ctx - Cordis plugin context
 * @param {object} [rawConfig] - the row's `config` from the bundle patch
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  if (!config.enabled) return

  const log = createLogger(ctx, name)
  for (const problem of config.problems) log.warn(problem)

  if (config.agents.length === 0) {
    log.info('inactive — no downstream A2A agents configured')
    return
  }

  const client = new A2AClient({
    requestTimeoutMs: config.requestTimeoutMs,
    cardCacheMs: config.cardCacheMs,
  })

  applyTools(ctx, { config, client, log })

  // Own the prompt section so unloading the plugin removes it again.
  const systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined
  if (systemPrompt !== undefined && typeof systemPrompt.section === 'function') {
    ctx.effect(
      () =>
        systemPrompt.section({
          name: 'tool:agentarts_coordinator',
          order: PROMPT_ORDER,
          text: TOOLS_PROMPT,
        }),
      `${name}: prompt section`,
    )
  }

  applyStatusCommand(ctx, { config, client })
}

/**
 * The `/a2a` slash command: inspect configuration and cards without the model.
 *
 * @param {object} ctx - Cordis plugin context
 * @param {{config: object, client: A2AClient}} deps
 */
function applyStatusCommand(ctx, { config, client }) {
  const reflect = ctx.reflect !== undefined && typeof ctx.reflect.get === 'function' ? ctx.reflect : undefined
  const commands =
    (reflect === undefined ? undefined : reflect.get('commands')) ??
    (typeof ctx.get === 'function' ? ctx.get('commands') : undefined)
  if (commands === undefined || typeof commands.register !== 'function') return

  const definition = {
    name: 'a2a',
    description: 'Show the configured A2A agents, their cards and how to use delegation.',
    input: { hint: 'help | agents' },
    async handler(invocation) {
      const raw = String(invocation?.rawInput ?? '').trim().toLowerCase()

      if (raw === 'help' || raw === 'capabilities') {
        return { kind: 'success', text: describeCapabilities(config) }
      }

      if (raw === 'agents') {
        const lines = []
        for (const agent of config.agents) {
          try {
            const card = await client.card(agent)
            const label = typeof card.name === 'string' && card.name !== '' ? card.name : '(unnamed card)'
            const skills = Array.isArray(card.skills) ? card.skills.length : 0
            lines.push(`- ${agent.name}: ${label} · ${agent.url} · ${skills} skill(s)`)
          } catch (error) {
            lines.push(
              `- ${agent.name}: ${agent.url} · unreachable — ${error instanceof Error ? error.message : String(error)}`,
            )
          }
        }
        return { kind: 'success', text: lines.join('\n') }
      }

      const tokenStatus = (agent) => {
        if (agent.tokenEnv === undefined) return agent.token === undefined ? 'no token' : 'inline token'
        const value = client.env[agent.tokenEnv]
        return typeof value === 'string' && value.trim() !== ''
          ? `${agent.tokenEnv} set`
          : `${agent.tokenEnv} missing`
      }
      const lines = [
        `enabled: yes · agents: ${config.agents.length}`,
        ...config.agents.map(
          (agent) => `- ${agent.name}: ${agent.url} · ${tokenStatus(agent)} · ${agent.description ?? ''}`.trim(),
        ),
        'help: /a2a help — what this plugin can and cannot do',
        '      /a2a agents — fetch and show the advertised cards',
      ]
      return { kind: 'success', text: lines.join('\n') }
    },
  }

  ctx.effect(() => {
    const dispose = commands.register(definition)
    return typeof dispose === 'function' ? dispose : () => {}
  }, `${name}: command`)
}

/**
 * Capability matrix, rendered from the current configuration so it never
 * claims a capability that is switched off.
 *
 * @param {object} config - resolved configuration
 * @returns {string}
 */
function describeCapabilities(config) {
  return [
    'AgentArts A2A coordinator — what this plugin can do',
    `agents (${config.agents.length}): ${config.agents.map((agent) => agent.name).join(', ') || '(none)'}`,
    '',
    'tools',
    '  · a2a_agents   — list configured agents, cards and reachability',
    '  · a2a_delegate — send one brief, wait briefly, return the answer or a running task id',
    '  · a2a_task     — poll a delegated task, optionally waiting',
    '  · a2a_cancel   — ask the remote agent to cancel a task',
    '',
    'limits',
    `  · ${config.maxInFlight} concurrent calls per process`,
    `  · ${config.requestTimeoutMs}ms per HTTP request, ${config.delegateWaitMs}ms of waiting per delegation`,
    `  · message ${config.maxMessageChars} chars, artifact text ${config.maxArtifactChars} chars`,
    '',
    'not provided',
    '  · gRPC and the A2A 0.3 text profile (JSON-RPC 1.0 only)',
    '  · artifact download: URL and binary parts are described, never fetched',
    '  · automatic delegation: the model decides, there is no router',
  ].join('\n')
}
