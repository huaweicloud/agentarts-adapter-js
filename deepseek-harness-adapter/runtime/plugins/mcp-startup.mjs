/**
 * ACP MCP startup policy.
 *
 * ACP validates each MCP declaration, then mounts it inside the unpublished
 * Agent setup with `await agentCtx.plugin(McpClient, config)`. This plugin wraps
 * only that setup boundary. The real MCP Fiber is still created synchronously in
 * the Agent scope; background mode merely gives ACP a non-thenable view so its
 * await does not hold session creation hostage to network/tool discovery.
 *
 * - background (default): do not wait for initial connect/tool discovery.
 * - foreground: retain the wait, but tolerate initial failure and reconnect.
 * - strict: leave ACP and Cordis completely untouched.
 *
 * No DSH module is imported or modified. The actual Fiber await(), reconnect
 * policy and dispose() remain intact, and a background observer contains late
 * startup failures. Agent setup validation and cleanup therefore stay in their
 * original locations.
 */

export const name = 'acp-mcp-startup'
export const inject = ['agents']

const MODE_ENV = 'DSH_ACP_MCP_STARTUP_MODE'
const TIMEOUT_ENV = 'DSH_ACP_MCP_STARTUP_TIMEOUT_MS'
const MCP_PLUGIN_NAME = 'mcp-client'
const ORIGINAL = Symbol.for('cordis.original')
const INSTALLED = Symbol.for('agentarts.acpMcpStartup.installed')
const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TIMEOUT_MS = 2_147_483_647

function resolveOptions(env) {
  const rawMode = env[MODE_ENV]?.trim()
  const mode = rawMode === undefined || rawMode === '' ? 'background' : rawMode
  if (!['background', 'foreground', 'strict'].includes(mode)) {
    throw new Error(`${MODE_ENV} must be background, foreground or strict`)
  }

  const rawTimeout = env[TIMEOUT_ENV]?.trim()
  const timeoutMs = rawTimeout === undefined || rawTimeout === ''
    ? DEFAULT_TIMEOUT_MS
    : Number(rawTimeout)
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`${TIMEOUT_ENV} must be a positive 32-bit integer`)
  }
  return { mode, timeoutMs }
}

function replaceMethod(target, name, replacement) {
  const descriptor = Object.getOwnPropertyDescriptor(target, name)
  const original = target[name]
  Object.defineProperty(target, name, {
    configurable: true,
    writable: true,
    value: replacement,
  })
  return { original, restore() {
    if (target[name] !== replacement) return
    if (descriptor !== undefined) Object.defineProperty(target, name, descriptor)
    else delete target[name]
  } }
}

function wrapSetup(setup, options, logger) {
  return function (agentCtx, agent) {
    const originalPlugin = agentCtx.plugin
    const scopedCtx = agentCtx.extend({
      plugin(plugin, config) {
        if (plugin?.name !== MCP_PLUGIN_NAME || options.mode === 'strict') {
          return Reflect.apply(originalPlugin, agentCtx, [plugin, config])
        }

        // ACP has already normalized and schema-validated this config. Preserve
        // every field (including reconnect), changing startup semantics only.
        const fiber = Reflect.apply(originalPlugin, agentCtx, [plugin, {
          ...config,
          failOnStartupError: false,
          startupTimeoutMs: options.timeoutMs,
        }])
        if (options.mode === 'foreground') return fiber

        // Observe the real startup without making ACP await it. Fiber disposal
        // still uses the original object and continues to interrupt startup.
        void Promise.resolve(fiber).catch((error) => {
          logger.warn(`ACP MCP background startup failed: ${String(error)}`)
        })

        // `await` only assimilates objects exposing a callable then. This view
        // hides the wrapper's then while retaining its diagnostic properties.
        return Object.defineProperty(Object.create(fiber), 'then', { value: undefined })
      },
    })
    return Reflect.apply(setup, this, [scopedCtx, agent])
  }
}

function wrapAgents(agents, options, logger) {
  if (agents[INSTALLED]) throw new Error('ACP MCP startup policy is already installed')
  const methods = ['create', 'resume'].map((name) => {
    const method = replaceMethod(agents, name, function (agentOptions) {
      const setup = agentOptions?.setup
      const wrapped = typeof setup === 'function'
        ? { ...agentOptions, setup: wrapSetup(setup, options, logger) }
        : agentOptions
      return Reflect.apply(method.original, this, [wrapped])
    })
    return method
  })
  Object.defineProperty(agents, INSTALLED, { configurable: true, value: true })
  return () => {
    for (const method of methods) method.restore()
    delete agents[INSTALLED]
  }
}

export function apply(ctx) {
  const options = resolveOptions(process.env)
  if (options.mode !== 'strict') {
    const agents = ctx.agents[ORIGINAL] ?? ctx.agents
    const restore = wrapAgents(agents, options, ctx.logger)
    ctx.effect(() => restore, 'acp-mcp-startup.agent-setup')
  }

  // ACP waits for this service, making the hook deterministic even though the
  // ACP bridge can otherwise accept stdio requests while later rows are loading.
  ctx.provide('acpMcpStartup', { mode: options.mode })
}
