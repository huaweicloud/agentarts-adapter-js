import type { TurnHandle } from '@agentarts/harness-dsh-runtime'
import type { ManagedAgentPlaygroundRequest } from './playground-resources.js'
import type { ProtocolAuthMode } from './protocol-options.js'

/** Execution contract used by the platform transports. One active turn per session. */
export interface HarnessRequest {
    sessionId: string
    prompt: string
    stream?: boolean
    eventId?: string
    attempt?: number
    /** Platform ID or a stable protocol-scoped fallback. Omit to let ACP mint an ID. */
    assignedSessionId?: string
    options?: Record<string, unknown>
}

export interface HarnessEvent {
    type: string
    [field: string]: unknown
}

export interface HarnessResult {
    ok: boolean
    output: string
    sessionId: string
    stopReason: string
    error: { code: string; message: string; statusCode?: number } | null
}

export interface HarnessTurn {
    events: AsyncIterable<HarnessEvent>
    result: Promise<HarnessResult>
    cancel(): void
}

export interface HarnessRunner {
    runAgui?(sessionId: string, assignedSessionId: string, prompt: string, signal: AbortSignal,
        committedTextOnly: boolean): Promise<TurnHandle>
    runPlayground?(body: ManagedAgentPlaygroundRequest, requestId: string, signal: AbortSignal,
        authMode?: ProtocolAuthMode, committedTextOnly?: boolean): Promise<TurnHandle>
    runTurn(request: HarnessRequest, signal?: AbortSignal): Promise<HarnessTurn>
    start(): Promise<void>
    readonly ready: boolean
    dispose(): Promise<void>
}
