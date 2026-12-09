/**
 * The `knowledge_query` tool definitions.
 *
 * One tool per knowledge base: the tool name identifies the knowledge base and
 * the description carries its name. A single knowledge base keeps the plain
 * `knowledge_query` name; several get `knowledge_query_<id>`.
 *
 * The definitions are hand-written JSON Schema rather than `defineTool(...)`
 * from `@deepseek-ai/dsh-tools`, because this bundle imports no `@deepseek-ai/*`
 * package. `ctx.tools.register()` accepts a plain `ToolDefinition`.
 *
 * @module dsh-agentarts-knowledge-base/tools
 */

import { GatewayError } from './gateway.js'

/** The base name every knowledge base tool is derived from. */
export const TOOL_NAME = 'knowledge_query'

/** The search API accepts a query of 1 to 2048 characters. */
export const MAX_QUERY_CHARS = 2048

/** The search API accepts `top_k` between 1 and 1000. */
export const TOP_K_RANGE = { min: 1, max: 1000 }

/** The search API accepts `min_score` between 0 and 1. */
export const MIN_SCORE_RANGE = { min: 0, max: 1 }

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

/**
 * The tool name for one knowledge base.
 *
 * @param {object} knowledgeBase - the knowledge base the tool serves
 * @param {number} total - how many knowledge bases the plugin serves
 * @returns {string} the tool name
 */
export function toolName(knowledgeBase, total) {
  if (total <= 1) return TOOL_NAME
  const suffix = String(knowledgeBase.id ?? '').replace(/[^A-Za-z0-9_-]/g, '_')
  return suffix === '' ? TOOL_NAME : `${TOOL_NAME}_${suffix}`
}

/**
 * The tool names for every knowledge base.
 *
 * Ids that sanitize to the same name would collide in the tool registry, so a
 * repeated name gets a sequence suffix (`knowledge_query_kb_1_2`).
 *
 * @param {object[]} knowledgeBases - the knowledge bases the plugin serves
 * @returns {string[]} the tool names, in the order of the knowledge bases
 */
export function toolNames(knowledgeBases) {
  const total = knowledgeBases.length
  const used = new Map()
  return knowledgeBases.map(knowledgeBase => {
    const name = toolName(knowledgeBase, total)
    const count = used.get(name) ?? 0
    used.set(name, count + 1)
    return count === 0 ? name : `${name}_${count + 1}`
  })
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
      return new Error(`Knowledge base is not configured: ${error.message}.`)
    }
    if (error.code === 'auth') {
      return new Error(error.message)
    }
    return new Error(error.message)
  }
  return error instanceof Error ? error : new Error(String(error))
}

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
 * Register the tool for one knowledge base.
 *
 * @param {object} ctx - Cordis plugin context
 * @param {import('./gateway.js').KnowledgeBaseGateway} gateway - knowledge base gateway
 * @param {object} knowledgeBase - the knowledge base the tool serves
 * @param {string} name - the tool name
 */
export function applyTools(ctx, gateway, knowledgeBase, name) {
  const defaults = knowledgeBase.defaults
  own(ctx, () => ctx.tools.register({
    name,
    description:
      `从华为云 AgentArts 知识库「${knowledgeBase.name}」中检索与查询内容相关的文档片段。`
      + '返回按相似度排序的文档列表，包含标题、内容、分类、标签等信息。',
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
          description: `返回相似度最高的前 K 个结果（1-1000），默认 ${defaults.topK}。`,
        },
        min_score: {
          type: 'number',
          description: `最小相似度分数阈值（0-1），低于该阈值的结果不返回，默认 ${defaults.minScore}。`,
        },
        rerank: {
          type: 'boolean',
          description: `是否开启重排序以优化结果质量（会增加响应时延），默认 ${defaults.rerank}。`,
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
      // The harness does not validate the arguments of a plain definition
      // against `parameters`, so the API's ranges are enforced here.
      const topK = clampTopK(raw.top_k, defaults.topK)
      const minScore = clampMinScore(raw.min_score, defaults.minScore)
      const rerank = typeof raw.rerank === 'boolean' ? raw.rerank : defaults.rerank

      try {
        const result = await gateway.search(query, {
          topK,
          minScore,
          rerank,
          signal: exec?.signal,
          timeoutMs: gateway.timeoutMs,
        })
        return result
      } catch (error) {
        throw toolFailure(error)
      }
    },
  }))
}
