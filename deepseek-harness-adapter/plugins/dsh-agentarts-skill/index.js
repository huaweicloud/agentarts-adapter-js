/**
 * dsh-agentarts-skill — expose AgentArts skills backed by OBS archives.
 *
 * The metadata-rich `agent_metadata.skills_config` form registers a SkillProvider
 * during mount. Its catalog comes directly from the platform metadata, and each
 * archive is downloaded only when DSH calls `get()` for that skill. The legacy
 * `agent_metadata.skills` form has no descriptions, so it retains the original
 * eager download before the loader settles and lets skill-filesystem discover it.
 *
 * @module @agentarts/dsh-agentarts-skill
 */

import { resolveConfig } from './src/config.js'
import { prepareAll } from './src/prepare.js'
import { ObsSkillProvider } from './src/provider.js'
import { createLogger } from './src/log.js'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'dsh-agentarts-skill'

/** The metadata-driven provider requires the skill registry during mount. */
export const inject = ['skills']

/**
 * Register the lazy provider, or preserve eager preparation for legacy metadata.
 *
 * @param {object} ctx - Cordis plugin context
 * @param {object} [rawConfig] - the row's config from cordis.patch.yml
 * @param {object} [options] - test hooks forwarded to the lazy provider
 */
export async function apply(ctx, rawConfig, options = {}) {
  const log = createLogger(ctx, name)
  let config
  try {
    config = resolveConfig(rawConfig)
  } catch (error) {
    log.warn(`skill configuration load failed: ${error instanceof Error ? error.message : String(error)}`)
    throw error
  }
  if (!config.enabled) {
    log.info('disabled (enabled: false)')
    return
  }

  if (config.skillEntries !== undefined) {
    const names = config.skillEntries.map((ref) => ref.name)
    ctx.skills.registerProvider((control) => new ObsSkillProvider(config, control, { ...options, log }))
    log.info(names.length === 0
      ? 'no skills declared in skills_config'
      : `declared ${names.length} skill(s): ${names.join(', ')}`)
    return
  }

  // Legacy id:name:version entries cannot build a catalog before download.
  // Keep awaiting their preparation so skill-filesystem sees the extracted files.
  const summary = await prepareAll(config, options).catch((error) => {
    log.warn(`prepare failed: ${error instanceof Error ? error.message : String(error)}`)
    return { mountDir: config.mountDir, dirs: [], items: [], warnings: [String(error)] }
  })
  for (const warning of summary.warnings) log.warn(warning)
  const loaded = summary.items.filter((item) => item.ok).map((item) => item.name)
  const failed = summary.items.filter((item) => !item.ok).map((item) => item.name)
  if (loaded.length > 0) log.info(`loaded skill(s): ${loaded.join(', ')}`)
  if (failed.length > 0) log.warn(`failed to load skill(s): ${failed.join(', ')}`)
}
