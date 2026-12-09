/**
 * dsh-agentarts-knowledge-base — Huawei Cloud AgentArts Knowledge Base for DeepSeek Harness.
 *
 * A dependency-free Host bundle that registers one `knowledge_query` tool per
 * knowledge base, letting the model search them by semantic similarity. It
 * carries its own control-plane client (`src/gateway.js`) and imports no
 * `@deepseek-ai/*` package or SDK.
 *
 * The knowledge bases come from `agent_metadata.knowledge_config`, which the
 * Adapter forwards as `DSH_KNOWLEDGE_BASE_CONFIG`:
 *
 * ```json
 * [{ "id": "123", "name": "旅游指导手册", "auth_type": "IAM",
 *    "endpoint": "https://agentarts.cn-north-4.myhuaweicloud.com",
 *    "search_config": { "top_k": 5, "min_score": 0.5, "rerank": false } }]
 * ```
 *
 * @module @agentarts/dsh-agentarts-knowledge-base
 */

import { checkReady, resolveConfig } from './src/config.js'
import { readFileConfig } from './src/file-config.js'
import { IamAuth } from './src/iam-auth.js'
import { KnowledgeBaseGateway } from './src/gateway.js'
import { applyTools, toolNames } from './src/tools.js'
import { createLogger } from './src/log.js'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'dsh-agentarts-knowledge-base'

/** The tool registry is the one service this plugin cannot work without. */
export const inject = ['tools']

/**
 * System-prompt section order for the tool guidance. Third-party tool guidance
 * lives in the 100-199 band, below the repository's own tool sections.
 */
const PROMPT_ORDER = 107

/**
 * Tool guidance appended to the system prompt.
 *
 * @param {object[]} knowledgeBases - the knowledge bases the plugin serves
 * @returns {string} the guidance text
 */
function toolPrompt(knowledgeBases) {
  const names = knowledgeBases.map(entry => `「${entry.name}」`).join('、')
  return [
    `knowledge_query searches the Huawei Cloud AgentArts knowledge bases ${names} by semantic similarity;`,
    'it returns relevant document chunks with titles, scores, categories and tags.',
    'Use it when you need to look up product documentation, technical specifications,',
    'FAQs, internal knowledge or operational guides.',
    'Search the knowledge base before answering domain-specific questions to ground your response.',
  ].join(' ')
}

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
    // A malformed file is reported and skipped; the other sources still apply.
    log.warn(`config file ignored — ${file.error} (${file.path})`)
  }
  const config = resolveConfig(rawConfig, process.env, file.config)
  // The IAM credential capability. The delegated credential is read from the
  // environment at call time, so a rotated credential is picked up without a
  // restart.
  const auth = new IamAuth()
  // The master switch: when off, nothing is registered.
  if (!config.enabled) return

  const readiness = checkReady(config, auth)
  if (!readiness.ok) {
    // Unconfigured is a normal state: stay mounted and register nothing.
    log.info(`inactive — ${readiness.reason}`)
    return
  }

  const names = toolNames(config.knowledgeBases)
  config.knowledgeBases.forEach((knowledgeBase, index) => {
    // Each request owns its AbortSignal, so the gateway holds nothing to dispose.
    const gateway = new KnowledgeBaseGateway(config, knowledgeBase, auth)
    applyTools(ctx, gateway, knowledgeBase, names[index])
    log.info(`active — ${knowledgeBase.name} (${knowledgeBase.id}) — ${gateway.baseUrl} — ${auth.describe()}`)
  })

  // The prompt registry is read without a hard dependency; `ctx.effect` makes
  // the section disappear when the plugin unloads.
  const systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined
  if (systemPrompt !== undefined && typeof systemPrompt.section === 'function') {
    ctx.effect(
      () =>
        systemPrompt.section({
          name: 'tool:knowledge_base',
          order: PROMPT_ORDER,
          text: toolPrompt(config.knowledgeBases),
          interpolate: false,
        }),
      `${name}: prompt section`,
    )
  }
}
