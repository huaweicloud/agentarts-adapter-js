/**
 * The `knowledge_query` tool definition.
 *
 * Tool definitions are hand-written JSON Schema rather than `defineTool(...)`
 * from `@deepseek-ai/dsh-tools`, because this bundle intentionally imports no
 * `@deepseek-ai/*` package. `ctx.tools.register()` accepts a plain
 * `ToolDefinition`, and `defineTool` only compiles the compact spec into
 * exactly these JSON schemas.
 *
 * @module dsh-agentarts-knowledge-base/tools
 */

import { GatewayError } from './gateway.js'

/**
 * Register one resource whose disposer must run when the plugin unloads.
 *
 * @param {object} ctx - Cordis plugin context
 * @param {() => (() => void)} register - performs the registration
 */
function own(ctx, register) {
  ctx.effect(() => {
    const dispose = register()
    return typeof dispose === 'function' ? dispose : () => {}
  }, 'knowledge base registration')
}

/** Tool guidance appended to the system prompt when the tool is on. */
export const TOOLS_PROMPT = [
  'knowledge_query searches a Huawei Cloud AgentArts knowledge base by semantic similarity;',
  'it returns relevant document chunks with titles, scores, categories and tags.',
  'Use it when you need to look up product documentation, technical specifications,',
  'FAQs, internal knowledge or operational guides.',
  'Search the knowledge base before answering domain-specific questions to ground your response.',
].join(' ')

/** The search API accepts a query of 1 to 2048 characters. */
export const MAX_QUERY_CHARS = 2048

/** The search API accepts `top_k` between 1 and 1000. */
export const TOP_K_RANGE = { min: 1, max: 1000 }

/** The search API accepts `min_score` between 0 and 1. */
export const MIN_SCORE_RANGE = { min: 0, max: 1 }

/**
 * Clamp a model-provided result count into the range the API accepts.
 *
 * @param {unknown} value - the model's `top_k`
 * @param {number} fallback - the configured default
 * @returns {number} a count inside the accepted range
 */
function clampTopK(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(TOP_K_RANGE.max, Math.max(TOP_K_RANGE.min, Math.round(value)))
}

/**
 * Clamp a model-provided score threshold into the range the API accepts.
 *
 * @param {unknown} value - the model's `min_score`
 * @param {number} fallback - the configured default
 * @returns {number} a threshold inside the accepted range
 */
function clampMinScore(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(MIN_SCORE_RANGE.max, Math.max(MIN_SCORE_RANGE.min, value))
}

/**
 * Turn a gateway failure into the message a tool call should fail with.
 *
 * @param {unknown} error - whatever the gateway threw
 * @returns {Error}
 */
export function toolFailure(error) {
  if (error instanceof GatewayError) {
    if (error.code === 'unconfigured') {
      return new Error(
        `Knowledge base is not configured: ${error.message}. Export DSH_KB_BASE_URL, DSH_KB_KNOWLEDGE_BASE_ID and DSH_KB_API_TOKEN.`,
      )
    }
    return new Error(error.message)
  }
  return error instanceof Error ? error : new Error(String(error))
}

/**
 * Render search results for the model.
 *
 * @param {unknown} _args - tool arguments (unused)
 * @param {unknown} value - the canonical value returned by execute
 * @returns {Array<{type: string, text: string}>}
 */
function renderSearchResult(_args, value) {
  const result = /** @type {{total: number, search_result_list: Array<import('./gateway.js').KnowledgeSearchResult>}} */ (value)
  if (!result?.search_result_list?.length) {
    return [{ type: 'text', text: '知识库中未找到相关内容。' }]
  }

  const lines = [`找到 ${result.total} 个相关结果（展示前 ${result.search_result_list.length} 个）：\n`]

  for (let i = 0; i < result.search_result_list.length; i++) {
    const doc = result.search_result_list[i]
    lines.push(`### [${i + 1}] ${doc.title || '无标题'}（相似度: ${typeof doc.score === 'number' ? doc.score.toFixed(4) : 'N/A'}）`)
    if (doc.subtitle) lines.push(`子标题: ${doc.subtitle}`)
    if (doc.category) lines.push(`分类: ${doc.category}`)
    if (doc.tags?.length) lines.push(`标签: ${doc.tags.join(', ')}`)
    if (doc.doc_type) lines.push(`类型: ${doc.doc_type}`)
    if (doc.update_date_time) lines.push(`更新时间: ${doc.update_date_time}`)
    lines.push('')
    lines.push(doc.chunk_text || '（空内容）')
    lines.push('')
    if (i < result.search_result_list.length - 1) {
      lines.push('---')
      lines.push('')
    }
  }

  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * @param {object} ctx - Cordis plugin context
 * @param {import('./gateway.js').KnowledgeBaseGateway} gateway - knowledge base gateway
 * @param {object} config - resolved configuration
 */
export function applyTools(ctx, gateway, config) {
  own(ctx, () => ctx.tools.register({
    name: 'knowledge_query',
    description:
      '从华为云 AgentArts 知识库中检索与查询内容相关的文档片段。返回按相似度排序的文档列表，包含标题、内容、分类、标签等信息。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: {
          type: 'string',
          description: '检索内容（自然语言查询），长度 1-2048 字符。例如："发票报销流程是什么"',
        },
        top_k: {
          type: 'integer',
          description: `返回相似度最高的前 K 个结果（1-1000），默认 ${config.defaults.topK}。`,
        },
        min_score: {
          type: 'number',
          description: `最小相似度分数阈值（0-1），低于该阈值的结果不返回，默认 ${config.defaults.minScore}。`,
        },
        rerank: {
          type: 'boolean',
          description: '是否开启重排序以优化结果质量（会增加响应时延），默认 false。',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['total', 'search_result_list'],
        properties: {
          total: { type: 'integer' },
          search_result_list: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: true,
              required: ['doc_id', 'chunk_id', 'title', 'chunk_text', 'score'],
              properties: {
                doc_id: { type: 'string' },
                chunk_id: { type: 'string' },
                title: { type: 'string' },
                chunk_text: { type: 'string' },
                update_date_time: { type: 'string' },
                doc_type: { type: 'string' },
                file_path: { type: 'string' },
                category: { type: 'string' },
                tags: { type: 'array', items: { type: 'string' } },
                score: { type: 'number' },
                subtitle: { type: 'string' },
                repo_id: { type: 'string' },
                image_ids: { type: 'array', items: { type: 'string' } },
                image_paths: { type: 'array', items: { type: 'string' } },
              },
            },
          },
        },
      },
      render: renderSearchResult,
    },
    async execute(args, exec) {
      const raw = args !== null && typeof args === 'object' ? args : {}
      const query = String(raw.query ?? '').trim()
      if (query === '') throw new Error('query must not be empty')
      if (query.length > MAX_QUERY_CHARS) {
        throw new Error(`query must be at most ${MAX_QUERY_CHARS} characters, got ${query.length}`)
      }
      // The tool registers a plain definition, so the harness does not validate
      // the arguments against `parameters`; the API's ranges are enforced here.
      const topK = clampTopK(raw.top_k, config.defaults.topK)
      const minScore = clampMinScore(raw.min_score, config.defaults.minScore)
      const rerank = typeof raw.rerank === 'boolean' ? raw.rerank : config.defaults.rerank

      try {
        const result = await gateway.search(query, {
          topK,
          minScore,
          rerank,
          signal: exec?.signal,
          timeoutMs: config.timeoutMs,
        })
        return result
      } catch (error) {
        throw toolFailure(error)
      }
    },
  }))
}
