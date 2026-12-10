/** Forward the DSH child's structured logs to stderr only in forward mode. */

import { format } from 'node:util'

export const name = 'acp-child-stderr'

export function apply(ctx) {
  const forward = process.env.DSH_ACP_CHILD_STDERR === 'forward'
  ctx.provide('acpChildStderr', { forward })
  if (!forward) return

  // Cordis's built-in exporter only retains an in-memory buffer. Add a real
  // stderr exporter so AcpClient can forward MCP and every other DSH module's
  // existing logs to the adapter process. stdout remains reserved for ACP.
  ctx.logger.exporter({
    colors: false,
    export(message) {
      const text = format(...message.args)
      try { process.stderr.write(`[${message.name}] ${message.type}: ${text}\n`) } catch {
        // Logging must never interrupt the ACP transport or agent work.
      }
    },
  })
}
