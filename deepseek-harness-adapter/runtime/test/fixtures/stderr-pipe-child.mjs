import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { spawn } from 'node:child_process'

const mode = process.argv[2]

if (mode === 'acp') {
  const { AcpClient } = await import('../../dist/acp-client.js')
  const fixture = fileURLToPath(new URL('./fake-acp.mjs', import.meta.url))
  const client = new AcpClient({
    command: process.execPath,
    args: [fixture],
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH ?? '',
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      FAKE_ACP_STDERR: 'fixture MCP log\n',
    },
    requestTimeoutMs: 2000,
    forwardStderr: true,
    verbose: true,
  })
  try {
    await client.start()
    process.stdout.write('ready\n')
    // Let the parent close the read end before the child emits its log.
    await delay(100)
    await client.initialize()
    process.stdout.write('acp-ok\n')
  } finally {
    await client.dispose()
  }
  // The guard must also contain an error arriving after client disposal.
  await delay(100)
} else if (mode === 'logger') {
  const { Context } = await import('@deepseek-ai/cordis')
  const childStderr = await import('../../plugins/child-stderr.mjs')
  process.env.DSH_ACP_CHILD_STDERR = 'forward'
  const ctx = new Context()
  const plugin = ctx.plugin(childStderr)
  try {
    await plugin
    process.stdout.write('ready\n')
    await delay(100)
    ctx.logger('mcp-client').warn('fixture MCP log')
    process.stdout.write('logger-ok\n')
  } finally {
    await plugin.dispose()
  }
  // The guard must also contain an error arriving after plugin disposal.
  await delay(100)
} else if (mode === 'bridge') {
  let endpointSeen
  const seen = new Promise(resolve => { endpointSeen = resolve })
  const server = createServer((req, res) => {
    if (req.url !== '/sse') {
      res.writeHead(404).end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('event: endpoint\ndata: /message\n\n')
    endpointSeen()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const bridgePath = fileURLToPath(new URL('../../plugins/mcp-sse-bridge.mjs', import.meta.url))
  const bridge = spawn(process.execPath, [
    bridgePath, `http://127.0.0.1:${server.address().port}/sse`,
  ], { stdio: ['pipe', 'ignore', 'pipe'] })
  let exited = false
  bridge.once('exit', () => { exited = true })
  bridge.stderr.on('error', () => {})
  // Close the real pipe before the endpoint event triggers a bridge log.
  bridge.stderr.destroy()
  try {
    await Promise.race([
      seen,
      delay(2000).then(() => { throw new Error('bridge did not reach the SSE endpoint') }),
    ])
    await delay(150)
    if (exited) throw new Error('bridge exited after its stderr pipe closed')
    process.stdout.write('bridge-ok\n')
  } finally {
    if (!exited) {
      const stopped = once(bridge, 'exit')
      bridge.kill()
      await stopped
    }
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
} else {
}
