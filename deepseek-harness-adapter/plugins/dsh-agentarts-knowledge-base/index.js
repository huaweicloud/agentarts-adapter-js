/**
 * dsh-agentarts-knowledge-base — Huawei Cloud AgentArts Knowledge Base for DeepSeek Harness.
 *
 * A dependency-free Host bundle that registers a `knowledge_query` tool, allowing
 * the model to search a Huawei Cloud AgentArts knowledge base by semantic
 * similarity. The plugin imports neither `@deepseek-ai/*` nor any SDK: it carries
 * its own data-plane client (`src/gateway.js`).
 *
 * Deployment coordinates come from the environment first, then the runtime
 * configuration file, then the bundle row's config, then built-in defaults:
 *
 * | variable | required | meaning |
 * | --- | --- | --- |
 * | `DSH_KB_BASE_URL` | yes | AgentArts OpenAPI base URL |
 * | `DSH_KB_KNOWLEDGE_BASE_ID` | yes | knowledge base id (path param) |
 * | `DSH_KB_API_TOKEN` | yes | IAM Bearer token |
 * | `DSH_KB_ENABLED` | no | master switch (`true`/`false`) |
 * | `DSH_KB_TIMEOUT_MS` | no | request timeout in ms |
 * | `DSH_KB_TOP_K` | no | max results to return |
 * | `DSH_KB_MIN_SCORE` | no | min similarity threshold (0-1) |
 * | `DSH_KB_RERANK` | no | enable reranking (`true`/`false`) |
 * | `DSH_KB_INJECT_PROMPT_GUIDANCE` | no | inject system prompt guidance |
 *
 * @module @agentarts/dsh-agentarts-knowledge-base
 */

import { checkReady, resolveConfig } from './src/config.js'
import { readFileConfig } from './src/file-config.js'
import { KnowledgeBaseGateway } from './src/gateway.js'
import { applyTools, TOOLS_PROMPT } from './src/tools.js'
import { createLogger } from './src/log.js'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'dsh-agentarts-knowledge-base'

/** The tool registry is the one service this plugin cannot work without. */
export const inject = ['tools']

/**
 * System-prompt section order for the tool guidance. Third-party tool guidance
 * lives in the 100-199 band, which the repository's own tool sections
 * (1000 and above) do not occupy.
 */
const PROMPT_ORDER = 107

/**
 * Register the plugin.
 *
 * @param {object} ctx - Cordis plugin context
 * @param {object} [rawConfig] - the row's `config` from the bundle patch
 */
export function apply(ctx, rawConfig) {
  const log = createLogger(ctx, name)
  const file = readFileConfig()
  if (file.error !== undefined) {
    // A malformed file must not take the plugin down: the remaining sources
    // still apply, and the operator learns why the file was ignored.
    log.warn(`config file ignored — ${file.error} (${file.path})`)
  }
  const config = resolveConfig(rawConfig, process.env, file.config)
  // The master switch: when off, nothing is registered and the session is
  // byte-for-byte identical to a profile without this plugin.
  if (!config.enabled) return

  const readiness = checkReady(config)
  if (!readiness.ok) {
    // Unconfigured is a normal state for a freshly installed plugin: stay
    // mounted, register nothing that can fail, and say why in the log.
    log.info(`inactive — ${readiness.reason}`)
    return
  }

  // The gateway keeps no sockets or timers between calls — every request owns
  // its own AbortSignal — so there is nothing to dispose when the plugin unloads.
  const gateway = new KnowledgeBaseGateway(config)

  applyTools(ctx, gateway, config)

  // Read the prompt registry without declaring a hard dependency on it, and
  // own the section with `ctx.effect` so unloading the plugin removes it.
  if (config.injectPromptGuidance) {
    const systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined
    if (systemPrompt !== undefined && typeof systemPrompt.section === 'function') {
      ctx.effect(
        () =>
          systemPrompt.section({
            name: 'tool:knowledge_base',
            order: PROMPT_ORDER,
            text: TOOLS_PROMPT,
            interpolate: false,
          }),
        `${name}: prompt section`,
      )
    }
  }

  log.info(`active — ${config.baseUrl}/v1/core/knowledge-bases/${config.knowledgeBaseId}/search`)
}
