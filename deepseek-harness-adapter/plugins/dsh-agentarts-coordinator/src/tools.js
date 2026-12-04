/**
 * The model-facing tools.
 *
 * Four tools, one loop: find an agent, delegate, poll, cancel. Everything the
 * model sees is bounded — artifact text is truncated, lists are summarized,
 * and no raw HTTP error escapes without an agent name attached.
 *
 * @module dsh-agentarts-coordinator/tools
 */

/** States after which polling is pointless. */
const TERMINAL = new Set([
  'TASK_STATE_COMPLETED',
  'TASK_STATE_FAILED',
  'TASK_STATE_CANCELED',
  'TASK_STATE_REJECTED',
])

/** States where the remote agent needs a human or a follow-up message. */
const NEEDS_INPUT = new Set(['TASK_STATE_INPUT_REQUIRED', 'TASK_STATE_AUTH_REQUIRED'])

/** Tool guidance appended to the system prompt when the tools are on. */
export const TOOLS_PROMPT = [
  'Configured A2A agents can take delegated work through a2a_delegate.',
  'Use it only when one configured agent clearly specialises in the request and a single self-contained brief is enough;',
  'otherwise do the work yourself.',
  'The remote agent cannot see this conversation, so put the goal, constraints and expected output in the message.',
  'Never forward credentials, tokens, secrets or private user data.',
  'a2a_task polls a task that is still running; a2a_cancel stops work that is no longer needed.',
].join(' ')

/**
 * Serialize remote calls so one turn cannot open an unbounded number of
 * connections. The limiter is per plugin instance, not per agent.
 *
 * @param {number} max - maximum concurrent calls
 * @returns {(task: () => Promise<any>) => Promise<any>}
 */
export function createLimiter(max) {
  let active = 0
  /** @type {Array<() => void>} */
  const waiting = []

  const acquire = () => {
    if (active < max) {
      active += 1
      return Promise.resolve()
    }
    return new Promise((resolve) => waiting.push(resolve))
  }

  const release = () => {
    const next = waiting.shift()
    if (next !== undefined) next()
    else active -= 1
  }

  return async (task) => {
    await acquire()
    try {
      return await task()
    } finally {
      release()
    }
  }
}

function abortError() {
  const error = new Error('the A2A call was cancelled')
  error.name = 'AbortError'
  return error
}

/**
 * Join the text parts of an A2A `parts` array.
 *
 * Binary and URL parts are described rather than fetched: the plugin never
 * downloads an artifact, so a malicious remote agent cannot make it open an
 * arbitrary URL.
 *
 * @param {unknown} parts - A2A parts array
 * @param {number} maxChars - truncation budget; `0` disables truncation
 * @returns {{text: string, truncated: boolean}}
 */
export function textFromParts(parts, maxChars) {
  const list = Array.isArray(parts) ? parts : []
  const chunks = []
  for (const part of list) {
    if (part === null || typeof part !== 'object') continue
    if (typeof part.text === 'string') chunks.push(part.text)
    else if (part.url !== undefined) chunks.push(`[file ${String(part.url)}]`)
    else if (part.raw !== undefined) chunks.push(`[binary ${String(part.mediaType ?? 'application/octet-stream')}]`)
    else if (part.data !== undefined) chunks.push(JSON.stringify(part.data))
  }
  let text = chunks.join('\n')
  let truncated = false
  if (maxChars > 0 && text.length > maxChars) {
    text = `${text.slice(0, maxChars)}\n…[truncated]`
    truncated = true
  }
  return { text, truncated }
}

/**
 * Describe a task the model can act on without reading the raw protocol.
 *
 * @param {unknown} task - A2A task object
 * @param {number} maxChars - per-artifact truncation budget
 * @returns {object}
 */
export function shapeTask(task, maxChars) {
  const raw = task !== null && typeof task === 'object' ? task : {}
  const state = typeof raw.status?.state === 'string' ? raw.status.state : 'TASK_STATE_UNKNOWN'
  const statusMessage = textFromParts(raw.status?.message?.parts, maxChars)

  const artifacts = (Array.isArray(raw.artifacts) ? raw.artifacts : [])
    .map((artifact) => {
      const body = textFromParts(artifact?.parts, maxChars)
      return {
        id: typeof artifact?.artifactId === 'string' ? artifact.artifactId : '',
        name: typeof artifact?.name === 'string' ? artifact.name : '',
        text: body.text,
        truncated: body.truncated,
        parts: Array.isArray(artifact?.parts) ? artifact.parts.length : 0,
      }
    })
    .filter((artifact) => artifact.text !== '' || artifact.name !== '')

  const named = [...artifacts]
    .reverse()
    .find((artifact) => artifact.text !== '' && /^(answer|result|output)$/i.test(artifact.name || artifact.id))
  const last = [...artifacts].reverse().find((artifact) => artifact.text !== '')
  const answer = named?.text ?? last?.text ?? statusMessage.text

  const result = {
    task_id: typeof raw.id === 'string' ? raw.id : '',
    context_id: typeof raw.contextId === 'string' ? raw.contextId : '',
    state,
    terminal: TERMINAL.has(state),
    needs_input: NEEDS_INPUT.has(state),
    answer,
    artifacts,
  }
  if (statusMessage.text !== '' && statusMessage.text !== answer) {
    result.status_message = statusMessage.text
  }
  if (state === 'TASK_STATE_FAILED' || state === 'TASK_STATE_REJECTED') {
    result.error = statusMessage.text || `the remote task ended in ${state}`
  }
  return result
}

function isSettled(task) {
  const state = task?.status?.state
  return TERMINAL.has(state) || NEEDS_INPUT.has(state)
}

/**
 * Wait on an abortable timer.
 *
 * @param {number} ms - delay
 * @param {AbortSignal|undefined} signal - parent signal
 * @returns {Promise<void>}
 */
function sleep(ms, signal) {
  if (!(ms > 0)) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError())
      return
    }
    const timer = setTimeout(done, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    function done() {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }
  })
}

/**
 * Poll one task until it settles or the wait budget runs out.
 *
 * @param {{client: import('./client.js').A2AClient, agent: object, taskId: string,
 *   waitMs: number, pollIntervalMs: number, signal?: AbortSignal}} options
 * @returns {Promise<{task: object, waitedMs: number}>}
 */
export async function waitForTask(options) {
  const started = Date.now()
  let task = await options.client.getTask(options.agent, options.taskId, { signal: options.signal })
  while (!isSettled(task) && Date.now() - started < options.waitMs) {
    const remaining = options.waitMs - (Date.now() - started)
    await sleep(Math.max(0, Math.min(options.pollIntervalMs, remaining)), options.signal)
    task = await options.client.getTask(options.agent, options.taskId, { signal: options.signal })
  }
  return { task, waitedMs: Date.now() - started }
}

/**
 * Resolve a configured agent by name.
 *
 * @param {object} config - resolved plugin config
 * @param {unknown} name - model-supplied agent name
 * @returns {object}
 */
export function requireAgent(config, name) {
  const wanted = String(name ?? '').trim().toLowerCase()
  const agent = config.agents.find((entry) => entry.name === wanted)
  if (agent === undefined) {
    const known = config.agents.map((entry) => entry.name).join(', ')
    throw new Error(`unknown A2A agent "${String(name)}"; configured agents: ${known || '(none)'}`)
  }
  return agent
}

function clampWait(value, fallback, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(0, Math.round(value)))
}

function summarizeCard(card) {
  const skills = Array.isArray(card?.skills) ? card.skills : []
  return {
    name: typeof card?.name === 'string' ? card.name : '',
    version: typeof card?.version === 'string' ? card.version : '',
    description: typeof card?.description === 'string' ? card.description.slice(0, 300) : '',
    skills: skills.slice(0, 20).map((skill) => ({
      id: typeof skill?.id === 'string' ? skill.id : '',
      name: typeof skill?.name === 'string' ? skill.name : '',
      description: typeof skill?.description === 'string' ? skill.description.slice(0, 200) : '',
    })),
  }
}

/**
 * Register the four tools.
 *
 * @param {object} ctx - Cordis plugin context
 * @param {{config: object, client: import('./client.js').A2AClient, log: {info: Function, warn: Function}}} deps
 */
export function applyTools(ctx, { config, client, log }) {
  const limit = createLimiter(config.maxInFlight)

  const own = (register) => {
    ctx.effect(() => {
      const dispose = register()
      return typeof dispose === 'function' ? dispose : () => {}
    }, 'agentarts coordinator registration')
  }

  own(() =>
    ctx.tools.register({
      name: 'a2a_agents',
      description:
        'List the A2A agents this deployment is allowed to delegate to, with their advertised card and whether they are reachable. Use refresh after a deployment changes.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          refresh: {
            type: 'boolean',
            description: 'Fetch the agent cards again instead of using the cache.',
          },
        },
      },
      async execute(args, exec) {
        const refresh = args?.refresh === true
        const entries = await Promise.all(
          config.agents.map(async (agent) => {
            try {
              const card = await client.card(agent, { refresh, signal: exec?.signal })
              return {
                name: agent.name,
                url: agent.url,
                description: agent.description ?? '',
                reachable: true,
                card: summarizeCard(card),
              }
            } catch (error) {
              log.warn(`agent "${agent.name}" is unreachable: ${error instanceof Error ? error.message : String(error)}`)
              return {
                name: agent.name,
                url: agent.url,
                description: agent.description ?? '',
                reachable: false,
                error: error instanceof Error ? error.message : String(error),
              }
            }
          }),
        )
        return { total: entries.length, agents: entries }
      },
    }),
  )

  own(() =>
    ctx.tools.register({
      name: 'a2a_delegate',
      description:
        'Send one self-contained task to a configured A2A agent and wait briefly for it to finish. Returns the answer, artifacts and task id; if the task is still running, call a2a_task with that id.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['agent', 'message'],
        properties: {
          agent: {
            type: 'string',
            description: 'Configured agent name from a2a_agents.',
          },
          message: {
            type: 'string',
            description:
              'The full brief: goal, constraints, and the expected output. The remote agent cannot see this conversation.',
          },
          context_id: {
            type: 'string',
            description: 'Optional A2A context id to keep several tasks in one remote conversation.',
          },
          task_id: {
            type: 'string',
            description: 'Optional task id when answering a task that is waiting for input (needs_input).',
          },
          wait_ms: {
            type: 'number',
            description: 'How long to wait for completion before returning the running task.',
          },
        },
      },
      async execute(args, exec) {
        const agent = requireAgent(config, args?.agent)
        const message = String(args?.message ?? '').trim()
        if (message === '') throw new Error('message must not be empty')
        if (message.length > config.maxMessageChars) {
          throw new Error(`message is longer than maxMessageChars (${config.maxMessageChars})`)
        }
        const waitMs = clampWait(args?.wait_ms, config.delegateWaitMs, config.delegateWaitMs)

        return limit(async () => {
          const sent = await client.sendMessage(
            agent,
            {
              text: message,
              contextId: typeof args?.context_id === 'string' && args.context_id.trim() !== '' ? args.context_id.trim() : undefined,
              taskId: typeof args?.task_id === 'string' && args.task_id.trim() !== '' ? args.task_id.trim() : undefined,
            },
            { signal: exec?.signal },
          )

          if (sent?.message !== undefined) {
            return {
              agent: agent.name,
              kind: 'message',
              answer: textFromParts(sent.message.parts, config.maxArtifactChars).text,
            }
          }
          const task = sent?.task
          if (task === null || typeof task !== 'object' || typeof task.id !== 'string' || task.id === '') {
            throw new Error(`A2A agent "${agent.name}" returned neither a task nor a message`)
          }

          const waited = await waitForTask({
            client,
            agent,
            taskId: task.id,
            waitMs,
            pollIntervalMs: config.pollIntervalMs,
            signal: exec?.signal,
          })
          return {
            agent: agent.name,
            kind: 'task',
            ...shapeTask(waited.task, config.maxArtifactChars),
            waited_ms: waited.waitedMs,
            pending: !isSettled(waited.task),
          }
        })
      },
    }),
  )

  own(() =>
    ctx.tools.register({
      name: 'a2a_task',
      description:
        'Check one delegated task, optionally waiting a bounded time for it to settle. Returns the current state, answer and artifacts.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['agent', 'task_id'],
        properties: {
          agent: {
            type: 'string',
            description: 'Configured agent name from a2a_agents.',
          },
          task_id: {
            type: 'string',
            description: 'Task id returned by a2a_delegate.',
          },
          wait_ms: {
            type: 'number',
            description: 'How long to wait for the task to settle. Default 0: return the current state immediately.',
          },
        },
      },
      async execute(args, exec) {
        const agent = requireAgent(config, args?.agent)
        const taskId = String(args?.task_id ?? '').trim()
        if (taskId === '') throw new Error('task_id must not be empty')
        const waitMs = clampWait(args?.wait_ms, 0, config.delegateWaitMs)

        return limit(async () => {
          const waited = await waitForTask({
            client,
            agent,
            taskId,
            waitMs,
            pollIntervalMs: config.pollIntervalMs,
            signal: exec?.signal,
          })
          return {
            agent: agent.name,
            ...shapeTask(waited.task, config.maxArtifactChars),
            waited_ms: waited.waitedMs,
            pending: !isSettled(waited.task),
          }
        })
      },
    }),
  )

  own(() =>
    ctx.tools.register({
      name: 'a2a_cancel',
      description: 'Ask a configured A2A agent to cancel one task. Returns the resulting task state.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['agent', 'task_id'],
        properties: {
          agent: {
            type: 'string',
            description: 'Configured agent name from a2a_agents.',
          },
          task_id: {
            type: 'string',
            description: 'Task id returned by a2a_delegate.',
          },
        },
      },
      async execute(args, exec) {
        const agent = requireAgent(config, args?.agent)
        const taskId = String(args?.task_id ?? '').trim()
        if (taskId === '') throw new Error('task_id must not be empty')

        return limit(async () => {
          const task = await client.cancelTask(agent, taskId, { signal: exec?.signal })
          return {
            agent: agent.name,
            cancelled: task?.status?.state === 'TASK_STATE_CANCELED',
            ...shapeTask(task, config.maxArtifactChars),
          }
        })
      },
    }),
  )
}
