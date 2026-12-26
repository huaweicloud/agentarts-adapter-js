/**
 * Automatic recall: inject a small, relevance-ranked slice of cloud memory in
 * front of the user messages that are about to enter a step.
 *
 * Why `agent/pre-step` and not a system-prompt section: the AgentArts search is
 * an async HTTP call, while a system-prompt section provider is synchronous
 * (dsh-memory documents the same constraint). `agent/pre-step` is the waterfall
 * that may replace the messages entering a step, which is exactly the shape
 * needed for query-conditioned recall.
 *
 * Contract notes that matter:
 * - This listener MUST call `next()` exactly once and preserve the downstream
 *   decision. Returning an `enter` decision without `next()` swallows every
 *   later pre-step listener — notably turn-control, which restores the Todo
 *   snapshot and honours pause boundaries there. Recall therefore runs `next()`
 *   first and only prepends memory when the downstream decision admits the step.
 * - The `enter` decision carries a complete, identified, frozen message batch,
 *   so the injected message is built and frozen here and prepended to the
 *   downstream `decision.messages`, keeping any downstream rewrite and flags.
 * - The injected message is attributed to this plugin (`source.kind`) with the
 *   `recall` context form, never to the human user, so title fallbacks and
 *   capture do not mistake it for the user's own words.
 * - Every failure degrades to the downstream decision: memory recall must never
 *   be able to break a conversation.
 *
 * @module dsh-agentarts-memory/recall
 */

import { randomUUID } from 'node:crypto'
import { effectiveActorId } from './actor.js'

/** Rough characters-per-token ratio used for the injection budget (conservative). */
export const CHARS_PER_TOKEN = 3

/** Marker that makes injected context recognisable in the transcript. */
export const RECALL_MARKER = '[AgentArts memory]'

/**
 * Producer source kind for injected recall context. DSH's `MessageSourceMap` is
 * merge-extensible: a user-role message may carry any producer's kind, and
 * consumers fall through unknown kinds. Using this plugin's own kind (instead of
 * `user`) keeps the human user's messages the only `kind: 'user'` rows, so the
 * session-title fallback and capture skip the injected block.
 */
export const RECALL_SOURCE_KIND = 'dsh-agentarts-memory'

/**
 * Concatenate the text of the messages entering this step into one query.
 *
 * @param {ReadonlyArray<{content?: unknown}>} messages - pending user messages
 * @returns {string}
 */
export function extractQuery(messages) {
  if (!Array.isArray(messages)) return ''
  const parts = []
  for (const message of messages) {
    const blocks = message?.content
    if (typeof blocks === 'string') {
      parts.push(blocks)
      continue
    }
    if (!Array.isArray(blocks)) continue
    for (const block of blocks) {
      if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text)
      }
    }
  }
  return parts.join('\n').replace(/\s+/g, ' ').trim()
}

/**
 * Render the recall block, dropping low-score hits and respecting a token
 * budget. Returns the rendered text plus the exact hits written into it, so the
 * caller can mark only those as injected — a hit truncated by the budget stays
 * eligible for a later step.
 *
 * @param {ReadonlyArray<{content: string, score: number, strategyType?: string}>} hits
 * @param {{maxInjectTokens: number, minScore: number}} limits
 * @returns {{block: string, included: Array<{content: string, score: number, strategyType?: string}>}}
 */
export function renderRecallBlock(hits, limits) {
  const usable = (Array.isArray(hits) ? hits : [])
    .filter((hit) => typeof hit?.content === 'string' && hit.content !== '')
    .filter((hit) => (typeof hit.score === 'number' ? hit.score : 0) >= limits.minScore)
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))

  if (usable.length === 0) return { block: '', included: [] }

  const budgetChars = Math.max(120, Math.round(limits.maxInjectTokens * CHARS_PER_TOKEN))
  const header = `${RECALL_MARKER} Possibly relevant long-term memories recalled from Huawei Cloud (score in brackets). Use huawei_memory_search for more, and ignore anything unrelated to the current task.`
  const lines = []
  const included = []
  let used = header.length

  for (const hit of usable) {
    const type = hit.strategyType === undefined || hit.strategyType === '' ? 'memory' : hit.strategyType
    const line = `- [${(hit.score ?? 0).toFixed(2)}] (${type}) ${hit.content}`
    if (used + line.length + 1 > budgetChars) break
    lines.push(line)
    included.push(hit)
    used += line.length + 1
  }

  if (lines.length === 0) return { block: '', included: [] }
  return { block: [header, ...lines].join('\n'), included }
}

/**
 * Build one frozen, identified user-role message carrying plugin-injected
 * recall context.
 *
 * The role stays `user` because the pre-step contract admits `UserMessage`s, but
 * `source.kind` is this plugin's own producer kind with the `recall` context
 * form — not `user`. DSH consumers (session-title fallback, capture) key on
 * `source.kind === 'user'` to find the human's words, so this attribution keeps
 * the injected block out of titles and out of the uploaded dialogue.
 *
 * @param {string} text - rendered context block
 * @returns {object} frozen UserMessage
 */
export function createRecallMessage(text) {
  const message = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: RECALL_SOURCE_KIND, form: 'recall' },
  }
  Object.freeze(message.content[0])
  Object.freeze(message.content)
  Object.freeze(message.source)
  return Object.freeze(message)
}

/**
 * Register the `agent/pre-step` waterfall.
 *
 * @param {object} ctx - Cordis plugin context
 * @param {import('./gateway.js').MemoryGateway} gateway - cloud gateway
 * @param {object} config - resolved configuration
 * @param {{ok: boolean}} readiness - result of `checkReady` at activation
 * @param {(session: object|undefined) => string|null|undefined} actorFor - exact-session actor resolver
 */
export function applyRecall(ctx, gateway, config, readiness, actorFor = () => undefined) {
  /**
   * Per-agent dedupe state, scoped to one turn. ACP reuses the same Agent across
   * turns, and a compaction may drop an earlier injection, so a new turn must be
   * able to inject the same memory again. Within one turn the set still prevents
   * a multi-step turn from repeating itself.
   */
  const injected = new WeakMap()
  /** Actor + query → hits cache. Results must never cross user boundaries. */
  const cache = new Map()

  const cacheKey = (actorId, query) => JSON.stringify([actorId, query.toLowerCase()])

  /**
   * @param {string} actorId
   * @param {string} query
   * @returns {Promise<Array<{content: string, score: number, strategyType: string}>>}
   */
  const search = async (actorId, query) => {
    const key = cacheKey(actorId, query)
    const now = Date.now()
    const cached = cache.get(key)
    if (cached !== undefined && now - cached.at < config.recall.cacheMs) return cached.hits

    const hits = await gateway.search(query, {
      topK: config.recall.topK,
      minScore: config.recall.minScore,
      actorId,
    })
    if (cache.size > 200) cache.clear()
    cache.set(key, { at: now, hits })
    return hits
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    // Always run the downstream waterfall exactly once, even when recall hits or
    // fails: turn-control restores the Todo snapshot and honours pause boundaries
    // here, and swallowing next() would skip them. Preserve its decision (reject,
    // rewritten messages, startsRequestSeries) and only prepend memory on enter.
    const decision = await next()
    if (decision?.kind !== 'enter') return decision
    if (!readiness.ok || !config.recall.enabled) return decision
    if (payload?.signal?.aborted) return decision

    try {
      const agent = payload?.agent
      const actorId = effectiveActorId(actorFor(agent?.session), config)
      if (actorId === null) return decision
      const query = extractQuery(payload?.messages)
      if (query.length < config.recall.minQueryChars) return decision

      const hits = await search(actorId, query)

      // Reset the dedupe set when the turn changes so a reused Agent can inject
      // the same memory again in a later turn (e.g. after compaction).
      const turn = payload?.turn
      let state = agent === undefined ? undefined : injected.get(agent)
      if (agent !== undefined && (state === undefined || state.turn !== turn)) {
        state = { turn, seen: new Set() }
        injected.set(agent, state)
      }
      const seen = state?.seen

      const fresh = (hits ?? []).filter((hit) => seen === undefined || !seen.has(hit.content))
      const { block, included } = renderRecallBlock(fresh, {
        maxInjectTokens: config.recall.maxInjectTokens,
        minScore: config.recall.minScore,
      })
      if (block === '') return decision

      // Only hits that really entered the block are considered injected; a hit
      // dropped by the token budget stays eligible for a later step.
      for (const hit of included) seen?.add(hit.content)

      return {
        ...decision,
        messages: [createRecallMessage(block), ...(decision.messages ?? [])],
      }
    } catch {
      // Degrade silently: recall is an optimisation, never a dependency. The
      // downstream decision has already been computed and is returned intact.
      return decision
    }
  })
}
