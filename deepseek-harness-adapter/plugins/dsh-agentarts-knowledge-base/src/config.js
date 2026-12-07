/**
 * Config resolution for the knowledge base plugin.
 *
 * Precedence: environment > runtime config file > config.json row > built-in defaults.
 *
 * Environment variables:
 *
 * | variable | required | meaning |
 * | --- | --- | --- |
 * | `DSH_KB_ENABLED` | no | master switch (`true`/`false`) |
 * | `DSH_KB_BASE_URL` | yes | AgentArts OpenAPI base URL |
 * | `DSH_KB_KNOWLEDGE_BASE_ID` | yes | knowledge base id (path param) |
 * | `DSH_KB_API_TOKEN` | yes | IAM Bearer token |
 * | `DSH_KB_TIMEOUT_MS` | no | request timeout in ms (positive integer) |
 * | `DSH_KB_TOP_K` | no | max results to return (positive integer) |
 * | `DSH_KB_MIN_SCORE` | no | min similarity threshold (0-1 float) |
 * | `DSH_KB_RERANK` | no | enable reranking (`true`/`false`) |
 * | `DSH_KB_INJECT_PROMPT_GUIDANCE` | no | inject system prompt guidance (`true`/`false`) |
 *
 * The runtime config file and the bundle patch row carry the same field names;
 * see `src/file-config.js` for the file location and its JSONC parsing.
 *
 * @module dsh-agentarts-knowledge-base/config
 */

// ── Environment variable names ──

export const ENV_ENABLED = 'DSH_KB_ENABLED'
export const ENV_BASE_URL = 'DSH_KB_BASE_URL'
export const ENV_KNOWLEDGE_BASE_ID = 'DSH_KB_KNOWLEDGE_BASE_ID'
export const ENV_API_TOKEN = 'DSH_KB_API_TOKEN'
export const ENV_TIMEOUT_MS = 'DSH_KB_TIMEOUT_MS'
export const ENV_TOP_K = 'DSH_KB_TOP_K'
export const ENV_MIN_SCORE = 'DSH_KB_MIN_SCORE'
export const ENV_RERANK = 'DSH_KB_RERANK'
export const ENV_INJECT_PROMPT = 'DSH_KB_INJECT_PROMPT_GUIDANCE'

// ── Defaults ──

export const DEFAULT_TIMEOUT_MS = 15_000
export const DEFAULT_TOP_K = 5
export const DEFAULT_MIN_SCORE = 0.5
export const DEFAULT_RERANK = false
export const DEFAULT_INJECT_PROMPT = true

// ── Helpers ──

function asString(value, fallback = '') {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

function asBool(value, fallback) {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase()
    if (lower === 'true' || lower === '1') return true
    if (lower === 'false' || lower === '0') return false
  }
  return fallback
}

/**
 * Read a finite number from a number or a numeric string.
 *
 * Configuration files and patch rows may carry either form; an unusable value
 * yields `undefined` so the caller can fall back instead of silently using a
 * default.
 *
 * @param {unknown} value - candidate value
 * @returns {number|undefined}
 */
function numeric(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim())
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

/**
 * Parse a value to a positive integer.
 *
 * @param {unknown} raw
 * @returns {number|undefined}
 */
function parsePositiveInt(raw) {
  const n = numeric(raw)
  return n !== undefined && Number.isInteger(n) && n > 0 ? n : undefined
}

/**
 * Parse a value to a finite number.
 *
 * @param {unknown} raw
 * @returns {number|undefined}
 */
function parseFloat2(raw) {
  return numeric(raw)
}

function asNumber(value, fallback, { min = Number.NEGATIVE_INFINITY, max = Number.POSITIVE_INFINITY } = {}) {
  const n = numeric(value)
  if (n === undefined) return fallback
  return Math.min(max, Math.max(min, n))
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Combine the bundle patch row with the runtime config file.
 *
 * The file is the operator's global configuration and therefore wins over the
 * row, which only carries deployment-local fallbacks.
 *
 * @param {object|undefined} row - config object from the bundle patch row
 * @param {object|undefined} file - config object from the runtime config file
 * @returns {object} the merged configuration layer
 */
function mergeConfigLayers(row, file) {
  const base = isPlainObject(row) ? row : {}
  const override = isPlainObject(file) ? file : {}
  const baseDefaults = isPlainObject(base.defaults) ? base.defaults : {}
  const overrideDefaults = isPlainObject(override.defaults) ? override.defaults : {}

  return {
    ...base,
    ...override,
    defaults: { ...baseDefaults, ...overrideDefaults },
  }
}

/**
 * Resolve the configuration from every source into one fully defaulted object.
 *
 * @param {object|undefined} raw - config object from the bundle patch row
 * @param {Record<string, string|undefined>} [env] - environment source
 * @param {object|undefined} fileConfig - config object from the runtime config file
 * @returns {object} resolved configuration
 */
export function resolveConfig(raw, env = process.env, fileConfig) {
  const layer = mergeConfigLayers(raw, fileConfig)
  const defaults = layer.defaults

  return {
    enabled: asBool(env[ENV_ENABLED], asBool(layer.enabled, true)),
    baseUrl: asString(env[ENV_BASE_URL]) || asString(layer.baseUrl),
    knowledgeBaseId: asString(env[ENV_KNOWLEDGE_BASE_ID]) || asString(layer.knowledgeBaseId),
    apiToken: asString(env[ENV_API_TOKEN]) || asString(layer.apiToken),
    timeoutMs: asNumber(
      parsePositiveInt(env[ENV_TIMEOUT_MS]) ?? numeric(layer.timeoutMs),
      DEFAULT_TIMEOUT_MS,
      { min: 100, max: 120_000 },
    ),
    defaults: {
      topK: Math.round(asNumber(
        parsePositiveInt(env[ENV_TOP_K]) ?? numeric(defaults.topK),
        DEFAULT_TOP_K,
        { min: 1, max: 1000 },
      )),
      minScore: asNumber(
        parseFloat2(env[ENV_MIN_SCORE]) ?? numeric(defaults.minScore),
        DEFAULT_MIN_SCORE,
        { min: 0, max: 1 },
      ),
      rerank: asBool(env[ENV_RERANK], asBool(defaults.rerank, DEFAULT_RERANK)),
    },
    injectPromptGuidance: asBool(
      env[ENV_INJECT_PROMPT],
      asBool(layer.injectPromptGuidance, DEFAULT_INJECT_PROMPT),
    ),
  }
}

/**
 * Whether the plugin can talk to the knowledge base API at all.
 *
 * @param {object} config - resolved configuration
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
export function checkReady(config) {
  if (!config.enabled) return { ok: false, reason: 'plugin disabled (enabled: false)' }
  if (config.baseUrl === '') {
    return { ok: false, reason: `baseUrl is not set (export ${ENV_BASE_URL} or set in config)` }
  }
  if (config.knowledgeBaseId === '') {
    return { ok: false, reason: `knowledgeBaseId is not set (export ${ENV_KNOWLEDGE_BASE_ID} or set in config)` }
  }
  if (config.apiToken === '') {
    return { ok: false, reason: `apiToken is not set (export ${ENV_API_TOKEN} or set in config)` }
  }
  return { ok: true }
}
