import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { afterEach, test } from 'node:test'

import { A2AClient, A2AError } from '../src/client.js'

const servers = []

async function startServer(handler) {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      Promise.resolve(handler(req, res, body)).catch((error) => {
        res.statusCode = 500
        res.end(String(error))
      })
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  servers.push(server)
  return {
    url: `http://127.0.0.1:${port}`,
    requests: [],
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(resolve)
      }),
  }
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise((resolve) => {
      server.closeAllConnections?.()
      server.close(resolve)
    })
  }
})

function card(url) {
  return {
    name: 'Worker',
    version: '1.0',
    supportedInterfaces: [{ url: `${url}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    skills: [{ id: 'research', name: 'Research' }],
  }
}

function agent(url, extra = {}) {
  return {
    name: 'worker',
    url,
    cardUrl: `${url}/.well-known/agent-card.json`,
    tokenEnv: 'A2A_TOKEN',
    ...extra,
  }
}

function jsonRpc(res, result) {
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result }))
}

test('card: sends the bearer token, caches, and can refresh', async () => {
  let cardCalls = 0
  const server = await startServer((req, res) => {
    if (req.url !== '/.well-known/agent-card.json') {
      res.statusCode = 404
      res.end()
      return
    }
    cardCalls += 1
    assert.equal(req.headers.authorization, 'Bearer secret')
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(card(server.url)))
  })
  const client = new A2AClient({ env: { A2A_TOKEN: 'secret' } })
  const first = await client.card(agent(server.url))
  const second = await client.card(agent(server.url))
  const third = await client.card(agent(server.url), { refresh: true })

  assert.equal(first.name, 'Worker')
  assert.equal(second.name, 'Worker')
  assert.equal(third.name, 'Worker')
  assert.equal(cardCalls, 2)
})

test('sendMessage: uses the JSON-RPC 1.0 envelope and proto enum role', async () => {
  let seen
  const server = await startServer((req, res, body) => {
    if (req.url === '/.well-known/agent-card.json') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(card(server.url)))
      return
    }
    seen = JSON.parse(body)
    jsonRpc(res, { task: { id: 'task-1', contextId: 'ctx-1', status: { state: 'TASK_STATE_COMPLETED' } } })
  })
  const client = new A2AClient({ env: { A2A_TOKEN: 'secret' } })
  const result = await client.sendMessage(agent(server.url), {
    text: 'Summarize the report',
    contextId: 'ctx-1',
  })

  assert.equal(seen.jsonrpc, '2.0')
  assert.equal(seen.method, 'SendMessage')
  assert.equal(seen.params.message.role, 'ROLE_USER')
  assert.equal(seen.params.message.parts[0].text, 'Summarize the report')
  assert.equal(seen.params.message.contextId, 'ctx-1')
  assert.equal(seen.params.configuration.returnImmediately, true)
  assert.match(seen.params.message.messageId, /^[0-9a-f-]{36}$/)
  assert.equal(Object.hasOwn(seen.params.message, 'kind'), false)
  assert.equal(result.task.id, 'task-1')
})

test('sendMessage: an immediate message result is returned as-is', async () => {
  const server = await startServer((req, res, body) => {
    if (req.url === '/.well-known/agent-card.json') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(card(server.url)))
      return
    }
    const request = JSON.parse(body)
    assert.equal(request.method, 'SendMessage')
    jsonRpc(res, { message: { messageId: 'm1', role: 'ROLE_AGENT', parts: [{ text: 'hello' }] } })
  })
  const client = new A2AClient({ env: { A2A_TOKEN: 'secret' } })
  const result = await client.sendMessage(agent(server.url), { text: 'hi' })
  assert.equal(result.message.parts[0].text, 'hello')
})

test('getTask and cancelTask address the task by id', async () => {
  const methods = []
  const server = await startServer((req, res, body) => {
    if (req.url === '/.well-known/agent-card.json') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(card(server.url)))
      return
    }
    const request = JSON.parse(body)
    methods.push([request.method, request.params])
    jsonRpc(res, { id: 'task-1', status: { state: 'TASK_STATE_WORKING' } })
  })
  const client = new A2AClient({ env: { A2A_TOKEN: 'secret' } })
  await client.getTask(agent(server.url), 'task-1')
  await client.cancelTask(agent(server.url), 'task-1')

  assert.deepEqual(methods, [
    ['GetTask', { id: 'task-1' }],
    ['CancelTask', { id: 'task-1' }],
  ])
})

test('JSON-RPC errors become readable A2A errors', async () => {
  const server = await startServer((req, res) => {
    if (req.url === '/.well-known/agent-card.json') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(card(server.url)))
      return
    }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Task not found' } }))
  })
  const client = new A2AClient({ env: { A2A_TOKEN: 'secret' } })
  await assert.rejects(
    () => client.getTask(agent(server.url), 'missing'),
    (error) => error instanceof A2AError && /Task not found/.test(error.message) && error.code === -32602,
  )
})

test('a missing tokenEnv fails with the variable name, not a bare 401', async () => {
  const client = new A2AClient({ env: {} })
  await assert.rejects(
    () => client.card({ name: 'worker', url: 'https://worker.example.com', cardUrl: 'https://worker.example.com/.well-known/agent-card.json', tokenEnv: 'A2A_TOKEN' }),
    /A2A_TOKEN/,
  )
})

test('a card that requires auth explains itself', async () => {
  const server = await startServer((req, res) => {
    res.statusCode = 401
    res.end('unauthorized')
  })
  const client = new A2AClient({ env: { A2A_TOKEN: 'secret' } })
  await assert.rejects(
    () => client.card(agent(server.url)),
    /401[\s\S]*tokenEnv/,
  )
})

test('a slow agent times out with its name in the message', async () => {
  const server = await startServer((req, res) => {
    setTimeout(() => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(card(server.url)))
    }, 300)
  })
  const client = new A2AClient({ env: { A2A_TOKEN: 'secret' }, requestTimeoutMs: 50 })
  await assert.rejects(() => client.card(agent(server.url)), /worker.*50ms/s)
})

test('an agent without a JSONRPC interface is rejected explicitly', async () => {
  const server = await startServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        name: 'Rest only',
        supportedInterfaces: [{ url: `${server.url}/a2a/rest`, protocolBinding: 'HTTP+JSON' }],
      }),
    )
  })
  const client = new A2AClient({ env: { A2A_TOKEN: 'secret' } })
  await assert.rejects(() => client.sendMessage(agent(server.url), { text: 'hi' }), /JSONRPC.*HTTP\+JSON/)
})

test('unreachable agents produce one sentence, not a raw fetch error', async () => {
  const client = new A2AClient({
    env: { A2A_TOKEN: 'secret' },
    requestTimeoutMs: 1000,
  })
  await assert.rejects(
    () =>
      client.card({
        name: 'down',
        url: 'http://127.0.0.1:1',
        cardUrl: 'http://127.0.0.1:1/.well-known/agent-card.json',
        tokenEnv: 'A2A_TOKEN',
      }),
    /cannot reach A2A agent "down"/,
  )
})
