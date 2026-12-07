/**
 * The AgentArts knowledge base data-plane client.
 *
 * Wire format:
 *
 * | call | request |
 * | --- | --- |
 * | search | `POST /v1/core/knowledge-bases/{knowledge_base_id}/search` |
 *
 * Auth is `Authorization: Bearer <api token>`. Failures become
 * {@link GatewayError} so callers can degrade gracefully.
 *
 * @module dsh-agentarts-knowledge-base/gateway
 */

/** Failure of one gateway call. `code` is stable and safe to branch on. */
export class GatewayError extends Error {
  /**
   * @param {string} code - `unconfigured` | `timeout` | `aborted` | `http` | `network`
   * @param {string} message - human readable detail
   */
  constructor(code, message) {
    super(message)
    this.name = 'GatewayError'
    this.code = code
  }
}

/**
 * @typedef {object} KnowledgeSearchResult
 * @property {string} doc_id - document id
 * @property {string} chunk_id - chunk id
 * @property {string} title - document title
 * @property {string} chunk_text - text content
 * @property {number} score - similarity score
 * @property {string} [update_date_time] - update timestamp
 * @property {string} [doc_type] - document type (doc / faq)
 * @property {string} [file_path] - document archive path
 * @property {string} [category] - document category
 * @property {string[]} [tags] - document tags
 * @property {string} [subtitle] - document subtitle
 * @property {string} [repo_id] - knowledge base id
 * @property {string[]} [image_ids] - image ids in the chunk
 * @property {string[]} [image_paths] - image access paths in the chunk
 */

/**
 * @typedef {object} KnowledgeSearchResponse
 * @property {number} total - total hit count
 * @property {KnowledgeSearchResult[]} search_result_list - matched documents
 */

/**
 * @param {unknown} value - candidate value
 * @returns {string} the trimmed string, or `''`
 */
function text(value) {
  return typeof value === 'string' ? value : ''
}

/**
 * @param {unknown} value - candidate value
 * @returns {string|undefined} the string when present
 */
function optionalText(value) {
  return typeof value === 'string' ? value : undefined
}

/**
 * @param {unknown} value - candidate value
 * @returns {string[]} the string entries, or an empty list
 */
function stringList(value) {
  if (!Array.isArray(value)) return []
  return value.filter(entry => typeof entry === 'string')
}

/**
 * Normalize one search hit into the tool's canonical output shape.
 *
 * The API documents `doc_id`, `chunk_id`, `title`, `chunk_text` and `score` on
 * every hit; the remaining fields are present only when the document carries
 * them. Normalizing here keeps the tool's output contract satisfied for every
 * hit that reaches it, so one partially populated row cannot invalidate the
 * whole search result.
 *
 * @param {unknown} entry - one entry of `search_result_list`
 * @returns {KnowledgeSearchResult|undefined} the normalized hit, absent when the entry is not an object
 */
export function normalizeHit(entry) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return undefined
  const hit = /** @type {Record<string, unknown>} */ (entry)

  const score = typeof hit.score === 'number' && Number.isFinite(hit.score)
    ? hit.score
    : typeof hit.score === 'string' && hit.score.trim() !== '' && Number.isFinite(Number(hit.score))
      ? Number(hit.score)
      : 0

  /** @type {KnowledgeSearchResult} */
  const normalized = {
    doc_id: text(hit.doc_id),
    chunk_id: text(hit.chunk_id),
    title: text(hit.title),
    chunk_text: text(hit.chunk_text),
    score,
  }
  const updateDateTime = optionalText(hit.update_date_time)
  if (updateDateTime !== undefined) normalized.update_date_time = updateDateTime
  const docType = optionalText(hit.doc_type)
  if (docType !== undefined) normalized.doc_type = docType
  const filePath = optionalText(hit.file_path)
  if (filePath !== undefined) normalized.file_path = filePath
  const category = optionalText(hit.category)
  if (category !== undefined) normalized.category = category
  const subtitle = optionalText(hit.subtitle)
  if (subtitle !== undefined) normalized.subtitle = subtitle
  const repoId = optionalText(hit.repo_id)
  if (repoId !== undefined) normalized.repo_id = repoId
  const tags = stringList(hit.tags)
  if (tags.length > 0) normalized.tags = tags
  const imageIds = stringList(hit.image_ids)
  if (imageIds.length > 0) normalized.image_ids = imageIds
  const imagePaths = stringList(hit.image_paths)
  if (imagePaths.length > 0) normalized.image_paths = imagePaths
  return normalized
}

/** The knowledge base gateway. One instance per plugin activation. */
export class KnowledgeBaseGateway {
  #config
  #env

  /**
   * @param {object} config - resolved configuration (see `resolveConfig`)
   * @param {Record<string, string|undefined>} [env] - environment source
   */
  constructor(config, env = process.env) {
    this.#config = config
    this.#env = env
  }

  /**
   * The API token. The environment wins so a token exported after the plugin
   * was applied is picked up without a restart; the resolved configuration is
   * the fallback for deployments that carry the token in the config file.
   *
   * @returns {string}
   */
  get apiToken() {
    const fromEnv = this.#env['DSH_KB_API_TOKEN']
    if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
    return this.#config.apiToken
  }

  /** Data-plane base URL for this gateway (no trailing slash). */
  get baseUrl() {
    const raw = typeof this.#config.baseUrl === 'string' ? this.#config.baseUrl.trim() : ''
    const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
    return withScheme.replace(/\/+$/, '')
  }

  /**
   * One HTTP call, with the deadline and the caller's cancellation both wired
   * into `fetch` so an abandoned request is really aborted.
   *
   * @param {string} method - HTTP method
   * @param {string} path - path beginning with `/`
   * @param {{body?: unknown, signal?: AbortSignal, label: string, timeoutMs?: number}} options
   * @returns {Promise<any>} parsed JSON body
   */
  async request(method, path, options) {
    if (this.apiToken === '') {
      throw new GatewayError('unconfigured', 'apiToken is empty')
    }

    const url = `${this.baseUrl}${path}`
    const timeoutMs = options.timeoutMs ?? this.#config.timeoutMs
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal =
      options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])

    let response
    try {
      response = await fetch(url, {
        method,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiToken}`,
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal,
      })
    } catch (error) {
      if (error?.name === 'TimeoutError') {
        throw new GatewayError('timeout', `${options.label} exceeded ${timeoutMs}ms`)
      }
      if (error?.name === 'AbortError') {
        throw new GatewayError('aborted', `${options.label} aborted`)
      }
      throw new GatewayError('network', `${options.label} failed: ${error instanceof Error ? error.message : String(error)}`)
    }

    if (!response.ok) {
      let code = 'UNKNOWN_ERROR'
      let message = `HTTP ${response.status}`
      try {
        const payload = await response.json()
        if (typeof payload?.error_code === 'string') code = payload.error_code
        if (typeof payload?.error_msg === 'string') message = payload.error_msg
      } catch {
        // A non-JSON error body keeps the HTTP status message.
      }
      throw new GatewayError('http', `${options.label} failed: [${code}] ${message}`)
    }

    const contentType = response.headers.get('content-type') ?? ''
    if (contentType.startsWith('application/json')) {
      try {
        return await response.json()
      } catch (error) {
        throw new GatewayError('network', `${options.label} returned unparseable JSON: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return {}
  }

  /** The knowledge base path prefix every search call uses. */
  #kbPath() {
    const kbId = String(this.#config.knowledgeBaseId ?? '').trim()
    if (kbId === '') throw new GatewayError('unconfigured', 'knowledgeBaseId is not set')
    return `/v1/core/knowledge-bases/${encodeURIComponent(kbId)}`
  }

  /**
   * Semantic search over the knowledge base.
   *
   * @param {string} query - natural language query
   * @param {{topK?: number, minScore?: number, rerank?: boolean, signal?: AbortSignal, timeoutMs?: number}} [options]
   * @returns {Promise<KnowledgeSearchResponse>}
   */
  async search(query, options = {}) {
    /** @type {Record<string, unknown>} */
    const body = { query }
    if (options.topK !== undefined) body.top_k = options.topK
    if (options.minScore !== undefined) body.min_score = options.minScore
    body.rerank = options.rerank === undefined ? this.#config.defaults.rerank : options.rerank

    const payload = await this.request('POST', `${this.#kbPath()}/search`, {
      body,
      signal: options.signal,
      label: 'knowledge base search',
      timeoutMs: options.timeoutMs ?? this.#config.timeoutMs,
    })

    // Normalize the response: every hit satisfies the tool's output contract,
    // and the server's hit count is reported as the total.
    const data = payload !== null && typeof payload === 'object' ? payload : {}
    const entries = Array.isArray(data.search_result_list) ? data.search_result_list : []
    const results = entries
      .map(entry => normalizeHit(entry))
      .filter(hit => hit !== undefined)
    const total = typeof data.total === 'number' && Number.isFinite(data.total)
      ? Math.trunc(data.total)
      : results.length

    return { total, search_result_list: results }
  }
}
