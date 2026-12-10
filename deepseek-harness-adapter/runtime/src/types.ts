export type JsonObject = Record<string, unknown>

export interface AcpMcpServer extends JsonObject {
    name: string
    type?: 'http'
    command?: string
    args?: string[]
    env?: Array<{ name: string; value: string }>
    url?: string
    headers?: Array<{ name: string; value: string }>
}

export interface PermissionConfig {
    mode: 'allow' | 'reject' | 'cancel' | 'callback'
    callbackUrl: string | null
    headers: Record<string, string>
    timeoutMs: number
    fallback: 'allow' | 'reject' | 'cancel'
}

export interface GatewayAuthConfig {
    apiKey?: string
    apiKeyHeader?: string
    bearerToken?: string
    accessToken?: string
    accessTokenHeader?: string
    userId?: string
    userIdHeader?: string
}

export interface GatewayConfig extends GatewayAuthConfig {
    enabled?: boolean
    mcpUrl?: string
    gatewayId?: string
    targetId?: string
    targetName?: string
    serverName?: string
    serverType?: string
    transport?: 'auto' | 'http' | 'sse'
    headers?: Record<string, string>
    cacheTtlMs?: number
    useAuthorizerKey?: boolean
}

export interface SystemPromptConfig {
    text?: string
    mode?: 'append' | 'replace' | 'replace-all'
}

export type AgentRuntimeType = 'DSH' | 'DSH_HEADLESS' | 'PI' | 'CODEX'

export interface RuntimeConfig {
    acpCommand: string
    acpArgs: string[]
    /** Session workspace/default cwd. The child process itself uses an isolated cwd. */
    workspaceCwd: string
    acpEnv: Record<string, string>
    requestTimeoutMs: number
    verbose: boolean
    /** Capture-only by default; forward also writes DSH child stderr to the parent. */
    childStderr: 'capture' | 'forward'
    model?: string
    modelProvider?: string
    deployedMcpServers?: AcpMcpServer[]
    reasoningEffort?: string
    systemPrompt?: SystemPromptConfig
    permission: PermissionConfig
    gateway: GatewayConfig
    tokenStream: boolean
    sessionTtlMs: number
    promptTimeoutMs: number
    queueTimeoutMs: number
    maxConcurrency: number
    host: string | null
    port: number
    logLevel: string
    agentRuntimeType: AgentRuntimeType
}

export interface TurnRequest {
    stream?: boolean
    eventId?: string
    attempt?: number
    /** AgentArts-side session key; the runtime entry is keyed by this. */
    sessionId: string
    prompt: string
    cwd?: string
    /**
     * DSH session id (the persistence key, as returned by `session/list`).
     * When set, the runtime runs `session/resume` instead of `session/new`;
     * the resume response carries no id, so this value is kept as-is.
     * The cwd must match the persisted session, otherwise the turn fails 409.
     */
    acpSessionId?: string
    mcpServers?: AcpMcpServer[]
    gateway?: GatewayConfig
    systemPrompt?: string
    systemPromptMode?: 'append' | 'replace' | 'replace-all'
    permission?: Partial<PermissionConfig>
    timeoutMs?: number
}

export interface SessionEntry {
    key: string
    /** DSH session id; used for ACP calls, event routing and prompt-file naming. */
    acpSessionId: string
    cwd: string
    mcpServers: AcpMcpServer[]
    createdAt: number
    lastUsedAt: number
    quarantined?: boolean
    current?: PromptRunLike
}

export interface PromptRunLike {
    cancel(): void
}

export type TextChannel = 'message' | 'thought' | 'user'

export type RuntimeEvent =
    | {
          type: 'session'
          sessionId: string
          acpSessionId: string
          cwd: string
          reused: boolean
          mcpServers: Array<Record<string, unknown>>
      }
    | { type: 'run_started'; runId: string; requestId: string; sessionId: string; acpSessionId: string }
    | { type: 'text_start'; channel: TextChannel; messageId: string; token: boolean }
    | {
          type: 'text_delta'
          channel: TextChannel
          delta: string
          attemptId?: string
          revision?: number
          messageId: string
          token: boolean
      }
    | { type: 'text_end'; channel: TextChannel; messageId: string }
    | {
          type: 'text_correction'
          channel: TextChannel
          text: string
          messageId: string
          reason: string
      }
    | Record<string, unknown> & { type: 'tool_call' | 'tool_call_update' | 'usage' | 'update' }
    | {
          type: 'permission_request'
          requestId: string
          sessionId: string
          acpSessionId: string
          toolCall: unknown
          options: unknown[]
          expiresAt: number
      }
    | {
          type: 'permission_resolved'
          requestId: string
          decision: string
          optionId: string | null
          source: string
      }
    | { type: 'error'; code: string; message: string; statusCode?: number; data?: unknown }
    | { type: 'event_dropped'; eventType: string; reason: 'event_exceeds_buffer_limit' }
    | { type: 'run_finished'; stopReason: string; output: string; thought: string }

export interface TurnResult {
    ok: boolean
    output: string
    thought: string
    stopReason: string
    sessionId: string
    acpSessionId: string
    cwd: string
    error: { code: string; message: string; statusCode?: number; data?: unknown } | null
}

export interface TurnHandle {
    events: AsyncIterable<RuntimeEvent>
    result: Promise<TurnResult>
    cancel(): void
}
