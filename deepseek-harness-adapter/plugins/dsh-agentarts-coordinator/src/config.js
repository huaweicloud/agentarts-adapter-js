/**
 * Configuration for the A2A coordinator.
 *
 * An agent entry is the *only* place an outbound endpoint can come from: the
 * model never supplies a URL. That is the allowlist, and it is also why every
 * entry is validated here instead of at call time.
 *
 * Precedence is environment first, then the bundle patch row, then the built-in
 * default. The environment wins because a hosted DSH process is configured by
 * the deployment, not by a file in the image:
 *
 * | variable | meaning |
 * | --- | --- |
 * | `AGENTARTS_A2A_ENABLED` | `1`/`true`/`on` or `0`/`false`/`off` |
 * | `AGENTARTS_A2A_AGENTS` | JSON array of agent entries; replaces the patch row's list |
 *
 * @module dsh-agentarts-coordinator/config
 */

/** Master switch. */
export const ENV_ENABLED = 'AGENTARTS_A2A_ENABLED'

/** JSON array of agent entries; replaces the patch row's `agents` when present. */
export const ENV_AGENTS = 'AGENTARTS_A2A_AGENTS'

/** Standard A2A discovery path, relative to the agent's base URL. */
export const CARD_PATH = '/.well-known/agent-card.json'

/** Built-in defaults. */
export const DEFAULTS = Object.freeze({
  enabled: true,
  agents: [],
  requestTimeoutMs: 30000,
  delegateWaitMs: 15000,
  pollIntervalMs: 1000,
  maxMessageChars: 20000,
  maxArtifactChars: 8000,
  maxInFlight: 4,
  cardCacheMs: 300000,
})

/** Inclusive bounds for every numeric setting; out-of-range values are clamped. */
const LIMITS = {
  requestTimeoutMs: [1000, 300000],
  delegateWaitMs: [0, 300000],
  pollIntervalMs: [100, 60000],
  maxMessageChars: [200, 200000],
  maxArtifactChars: [200, 100000],
  maxInFlight: [1, 32],
  cardCacheMs: [0, 3600000],
}

/** Agent names are the model-facing identifiers, so keep them boring. */
const NAME_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/

/** `tokenEnv` must name an environment variable, not contain a secret. */
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function numberIn(value, fallback, [min, max]) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

function isLoopback(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1'
}

/**
 * Validate an HTTP(S) URL and normalize it.
 *
 * `https` is required except for loopback hosts, matching the A2A deployment
 * rule the adapter itself enforces. Credentials, queries and fragments are
 * rejected so a URL cannot smuggle a second identity or extra parameters.
 *
 * @param {unknown} value - candidate URL
 * @param {{allowPath?: boolean}} [options] - `allowPath: false` for origin-only values
 * @returns {{url: string}|{error: string}}
 */
export function validateUrl(value, { allowPath = true } = {}) {
  const raw = text(value)
  if (raw === '') return { error: 'is required' }
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    return { error: 'must be an absolute URL' }
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback(parsed.hostname))) {
    return { error: 'must use https (plain http is allowed only for localhost)' }
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { error: 'must not contain credentials' }
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    return { error: 'must not contain a query or fragment' }
  }
  if (!allowPath && parsed.pathname !== '/' && parsed.pathname !== '') {
    return { error: 'must not contain a path' }
  }
  return { url: parsed.toString().replace(/\/+$/, '') }
}

/**
 * Normalize one configured agent.
 *
 * @param {unknown} entry - raw agent object
 * @param {number} [index] - position, used in error messages
 * @returns {{agent: object}|{error: string}}
 */
export function normalizeAgent(entry, index = 0) {
  const where = `agents[${index}]`
  if (!isObject(entry)) return { error: `${where} must be an object` }

  const name = text(entry.name).toLowerCase()
  if (!NAME_PATTERN.test(name)) {
    return { error: `${where}.name must be 1-32 lowercase letters, digits, "-" or "_", starting with a letter` }
  }

  const base = validateUrl(entry.url)
  if (base.error !== undefined) return { error: `${where}.url ${base.error}` }

  let cardUrl = `${base.url}${CARD_PATH}`
  if (entry.cardUrl !== undefined) {
    const card = validateUrl(entry.cardUrl)
    if (card.error !== undefined) return { error: `${where}.cardUrl ${card.error}` }
    cardUrl = card.url
  }

  let endpoint
  if (entry.endpoint !== undefined) {
    const rpc = validateUrl(entry.endpoint)
    if (rpc.error !== undefined) return { error: `${where}.endpoint ${rpc.error}` }
    endpoint = rpc.url
  }

  const tokenEnv = text(entry.tokenEnv)
  if (tokenEnv !== '' && !ENV_NAME_PATTERN.test(tokenEnv)) {
    return { error: `${where}.tokenEnv must be an environment variable name` }
  }

  const token = text(entry.token)
  if (tokenEnv !== '' && token !== '') {
    return { error: `${where} must set either tokenEnv or token, not both` }
  }

  return {
    agent: {
      name,
      url: base.url,
      cardUrl,
      ...(endpoint === undefined ? {} : { endpoint }),
      ...(tokenEnv === '' ? {} : { tokenEnv }),
      ...(token === '' ? {} : { token }),
      ...(text(entry.description) === '' ? {} : { description: text(entry.description).slice(0, 300) }),
    },
  }
}

/**
 * Resolve the master switch: environment > patch row > default.
 *
 * @param {object} raw - patch row config
 * @param {Record<string, string|undefined>} env - environment source
 * @returns {boolean}
 */
export function resolveEnabled(raw, env = process.env) {
  const value = text(env[ENV_ENABLED]).toLowerCase()
  if (['1', 'true', 'on', 'yes'].includes(value)) return true
  if (['0', 'false', 'off', 'no'].includes(value)) return false
  return typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULTS.enabled
}

/**
 * Read `AGENTARTS_A2A_AGENTS`.
 *
 * @param {Record<string, string|undefined>} env - environment source
 * @param {string[]} problems - collected configuration problems
 * @returns {unknown[]|undefined} `undefined` when the variable is absent
 */
function readEnvAgents(env, problems) {
  const raw = env[ENV_AGENTS]
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    problems.push(`${ENV_AGENTS} is not valid JSON; the patch row's agents are used instead`)
    return undefined
  }
  if (!Array.isArray(parsed)) {
    problems.push(`${ENV_AGENTS} must be a JSON array; the patch row's agents are used instead`)
    return undefined
  }
  return parsed
}

/**
 * Resolve a raw bundle config into a fully defaulted configuration.
 *
 * Bad entries are skipped with a message in `problems`; the plugin still mounts
 * and serves the entries that did validate. That keeps a typo in one agent from
 * taking down the others.
 *
 * @param {object|undefined} raw - config object from the bundle patch row
 * @param {Record<string, string|undefined>} [env] - environment source
 * @returns {object} resolved configuration
 */
export function resolveConfig(raw, env = process.env) {
  const r = isObject(raw) ? raw : {}
  const problems = []
  const enabled = resolveEnabled(r, env)

  const envAgents = readEnvAgents(env, problems)
  const declared = envAgents ?? (Array.isArray(r.agents) ? r.agents : [])

  const agents = []
  const seen = new Set()
  declared.forEach((entry, index) => {
    const result = normalizeAgent(entry, index)
    if (result.error !== undefined) {
      problems.push(result.error)
      return
    }
    if (seen.has(result.agent.name)) {
      problems.push(`agents[${index}].name "${result.agent.name}" is duplicated; the later entry is ignored`)
      return
    }
    seen.add(result.agent.name)
    agents.push(result.agent)
  })

  return {
    enabled,
    agents,
    problems,
    requestTimeoutMs: numberIn(r.requestTimeoutMs, DEFAULTS.requestTimeoutMs, LIMITS.requestTimeoutMs),
    delegateWaitMs: numberIn(r.delegateWaitMs, DEFAULTS.delegateWaitMs, LIMITS.delegateWaitMs),
    pollIntervalMs: numberIn(r.pollIntervalMs, DEFAULTS.pollIntervalMs, LIMITS.pollIntervalMs),
    maxMessageChars: numberIn(r.maxMessageChars, DEFAULTS.maxMessageChars, LIMITS.maxMessageChars),
    maxArtifactChars: numberIn(r.maxArtifactChars, DEFAULTS.maxArtifactChars, LIMITS.maxArtifactChars),
    maxInFlight: Math.round(numberIn(r.maxInFlight, DEFAULTS.maxInFlight, LIMITS.maxInFlight)),
    cardCacheMs: numberIn(r.cardCacheMs, DEFAULTS.cardCacheMs, LIMITS.cardCacheMs),
  }
}
