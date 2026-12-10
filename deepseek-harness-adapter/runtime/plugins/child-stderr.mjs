/** Forward the DSH child's structured logs to stderr only in forward mode. */

import { format } from 'node:util'

export const name = 'acp-child-stderr'

// Keep one guard for the process lifetime so an error from an already queued
// write cannot arrive after plugin disposal and become an unhandled exception.
let stderrErrorGuardInstalled = false
let stderrWriteBroken = false

function ensureErrorGuard() {
  if (stderrErrorGuardInstalled) return
  process.stderr.on('error', () => { stderrWriteBroken = true })
  stderrErrorGuardInstalled = true
}

function writeLog(text) {
  if (stderrWriteBroken || process.stderr.destroyed) {
    stderrWriteBroken = true
    return
  }
  try { process.stderr.write(text) } catch {
    stderrWriteBroken = true
  }
}

export function apply(ctx) {
  const forward = process.env.DSH_ACP_CHILD_STDERR === 'forward'
  ctx.provide('acpChildStderr', { forward })
  if (!forward) return
  ensureErrorGuard()

  // Cordis's built-in exporter only retains an in-memory buffer. Add a real
  // stderr exporter so AcpClient can forward MCP and every other DSH module's
  // existing logs to the adapter process. stdout remains reserved for ACP.
  ctx.logger.exporter({
    colors: false,
    export(message) {
      writeLog(`[${message.name}] ${message.type}: ${format(...message.args)}\n`)
    },
  })
}
