/**
 * The plugin's runtime configuration file.
 *
 * The file lives next to the installed plugin — `$DSH_HOME/plugins/<package>/config.json`
 * — and carries the same field names as the bundle patch row. It is JSONC: line
 * comments and block comments are allowed, so an operator can annotate it.
 *
 * A missing file is the normal case and is not an error; an unreadable or
 * malformed file is reported to the caller so the plugin can warn and continue
 * with the remaining sources.
 *
 * @module dsh-agentarts-knowledge-base/file-config
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** The package directory name under `$DSH_HOME/plugins`. */
export const PLUGIN_DIR = 'dsh-agentarts-knowledge-base'

/**
 * Strip JSONC comments that sit outside string literals.
 *
 * @param {string} text - JSONC source
 * @returns {string} the same source with comments removed
 */
export function stripJsonComments(text) {
  let out = ''
  let inString = false
  let inLineComment = false
  let inBlockComment = false

  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    const next = text[index + 1]

    if (inLineComment) {
      if (char === '\n') {
        inLineComment = false
        out += char
      }
      continue
    }
    if (inBlockComment) {
      if (char === '*' && next === '/') {
        inBlockComment = false
        index++
      }
      continue
    }
    if (inString) {
      out += char
      if (char === '\\') {
        out += next ?? ''
        index++
        continue
      }
      if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      out += char
      continue
    }
    if (char === '/' && next === '/') {
      inLineComment = true
      index++
      continue
    }
    if (char === '/' && next === '*') {
      inBlockComment = true
      index++
      continue
    }
    out += char
  }

  return out
}

/**
 * The absolute path of the runtime configuration file.
 *
 * @param {Record<string, string|undefined>} [env] - environment source
 * @returns {string} the configuration file path
 */
export function configFilePath(env = process.env) {
  const dshHome = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() !== ''
    ? env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
  return join(dshHome, 'plugins', PLUGIN_DIR, 'config.json')
}

/**
 * @typedef {object} FileConfigResult
 * @property {string} path - the path that was read
 * @property {Record<string, unknown>|undefined} config - the parsed object, absent when unavailable
 * @property {string|undefined} error - why the file could not be used, absent on success and on a missing file
 */

/**
 * Read the runtime configuration file.
 *
 * @param {Record<string, string|undefined>} [env] - environment source
 * @returns {FileConfigResult} the parsed configuration or the reason it is unavailable
 */
export function readFileConfig(env = process.env) {
  const path = configFilePath(env)
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return { path, config: undefined, error: undefined }
    }
    const message = error instanceof Error ? error.message : String(error)
    return { path, config: undefined, error: `read failed: ${message}` }
  }

  let parsed
  try {
    parsed = JSON.parse(stripJsonComments(text))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { path, config: undefined, error: `parse failed: ${message}` }
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { path, config: undefined, error: 'the file root must be an object' }
  }
  return { path, config: parsed, error: undefined }
}
