import { randomUUID } from 'node:crypto'
import { AguiExecutionError, type TokenUsage, EventType, createAguiAgent } from '@huaweicloud/agentarts-protocol-agui'
import type { AgentArtsRuntimeApp } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import { toolDisplayName, type ExecutePlayground, type ProtocolEvent, type ExecuteProtocolTurn, type ProtocolContext } from '@agentarts/harness-dsh-shared'

type AguiOptions = Parameters<typeof createAguiAgent>[0]
type ProtocolOptions = Pick<AguiOptions, 'authenticate' | 'storage' | 'allowedOrigins' | 'replayByRunId' | 'detachOnDisconnect' | 'attachRunning'> & {
    executeTurn: ExecuteProtocolTurn
    executeAgui?: ExecutePlayground
    executePlayground?: ExecutePlayground
    aguiExecutionTimeoutMs?: number
}
interface AgentArtsHost {
    app: AgentArtsRuntimeApp
    protocolOptions(): ProtocolOptions
}

export const name = 'dsh-agentarts-agui'
export const inject = ['agentArtsHost']

export function apply(ctx: ProtocolContext<AgentArtsHost>, config: { maxRequests?: number } = {}) {
    const host = ctx.get('agentArtsHost')
    ctx.effect(() => {
        const options = host.protocolOptions()
        const limit = config.maxRequests ?? 64
        const registration = host.app.registerProtocol(createAguiProtocol(options, limit))
        try {
            const debug = options.executePlayground && host.app.registerProtocol(createAguiPlaygroundProtocol(options, limit))
            return async () => { await Promise.all([debug?.dispose(), registration.dispose()]) }
        } catch (error) {
            void registration.dispose()
            throw error
        }
    }, 'agentarts.agui')
}

export function createAguiProtocol(options: ProtocolOptions, maxRequests?: number) {
    return protocol(options, maxRequests, false)
}

export function createAguiPlaygroundProtocol(options: ProtocolOptions, maxRequests?: number) {
    if (!options.executePlayground) throw new Error('Missing Playground executor')
    return protocol(options, maxRequests, true)
}

function protocol({ executeTurn, executeAgui, executePlayground, aguiExecutionTimeoutMs, ...options }: ProtocolOptions,
    maxRequests: number | undefined, debug: boolean) {
    const path = debug ? '/ag-ui/playground' : '/ag-ui'
    const executionTimeoutMs = aguiExecutionTimeoutMs ?? 300_000
    return createAguiAgent({ ...options, path, maxRequests, executionTimeoutMs, async execute(input, ctx) {
        const executor = debug ? executePlayground : executeAgui
        const live = !!executor
        const usage: TokenUsage[] = []
        const resume = live ? ctx.resume[0] : undefined
        const last = input.messages.at(-1)
        if (!resume && last?.role !== 'user') throw new Error('Expected a user message at the end of the turn')
        const content = last?.role === 'user' && !resume ? last.content : ''
        const prompt = typeof content === 'string' ? content : (content ?? []).map(part => {
            if (part.type !== 'text') throw new Error('Only text input is supported')
            return part.text
        }).join('\n')
        // Emit server-side tool activity with the harness call ID. These tools already ran on the server.
        const history = [...input.messages]
        const toolNames = new Map<string, string>()
        let textId = randomUUID()
        let text = ''
        let opened = false
        let corrected = false
        let reasoningId: string | undefined
        let thought = ''
        let snapshotReasoningId: string | undefined
        const endText = () => {
            if (!opened) return
            ctx.emit({ type: EventType.TEXT_MESSAGE_END, messageId: textId })
            opened = false
            textId = randomUUID()
        }
        const endReasoning = () => {
            if (!reasoningId) return
            ctx.emit({ type: EventType.REASONING_MESSAGE_END, messageId: reasoningId })
            ctx.emit({ type: EventType.REASONING_END, messageId: reasoningId })
            reasoningId = undefined
        }
        const reasoning = (delta: string) => {
            if (!delta) return
            if (!reasoningId) {
                reasoningId = randomUUID()
                snapshotReasoningId = reasoningId
                ctx.emit({ type: EventType.REASONING_START, messageId: reasoningId })
                ctx.emit({ type: EventType.REASONING_MESSAGE_START, role: 'reasoning', messageId: reasoningId })
            }
            ctx.emit({ type: EventType.REASONING_MESSAGE_CONTENT, messageId: reasoningId, delta })
            thought += delta
        }
        // A correction includes the entire input. Reserve room for both channels,
        // tools and framing in the SDK's 512 KiB live window and 1 MiB run budget.
        const snapshotBudget = 128 * 1024
        const committedTextOnly = live && Buffer.byteLength(JSON.stringify(history)) > snapshotBudget
        // A resumed child retains its initial stream mode. If the new request has
        // grown too large, hold its speculative suffix until the next boundary.
        let defer = committedTextOnly && !!resume
        let snapshotBytes = 0
        const deferred = { thought: '', message: '' }
        let snapshotPending = false
        const flushSnapshot = () => {
            if (!snapshotPending) return
            snapshotPending = false
            const messages = [...history]
            // Omitting reasoning preserves it on replay. Explicitly clear a withdrawn attempt.
            if (snapshotReasoningId) messages.push({ role: 'reasoning', id: snapshotReasoningId, content: thought })
            if (text) messages.push({ role: 'assistant', id: randomUUID(), content: text })
            ctx.emit({ type: EventType.MESSAGES_SNAPSHOT, messages })
            snapshotBytes += Buffer.byteLength(JSON.stringify(messages))
            if (snapshotBytes >= snapshotBudget) {
                // Corrections contain the whole segment, including any earlier
                // committed steps. Keep the visible prefix as the delta baseline.
                deferred.thought = thought
                deferred.message = text
                defer = true
            }
        }
        const publish = (e: ProtocolEvent) => {
            if (live && e.type === 'model_usage') {
                const counts = e.counts as { input_tokens: number; output_tokens: number; total_tokens: number }
                usage.push({ inputTokens: counts.input_tokens, outputTokens: counts.output_tokens, totalTokens: counts.total_tokens })
                ctx.emit({ type: EventType.CUSTOM, name: 'chat.usage_metadata', value: e.metadata ?? { usage_metadata: counts } })
                return
            }
            if (live && e.type === 'event_dropped') {
                ctx.emit({ type: EventType.CUSTOM, name: 'chat.event_dropped', value: { reason: 'event_exceeds_buffer_limit' } })
                return
            }
            if (e.type !== 'text_correction' && e.type !== 'text_end' && e.type !== 'text_start') flushSnapshot()
            if (defer && (e.type === 'text_delta' || e.type === 'text_correction')) {
                const channel = e.channel === 'thought' ? 'thought' : 'message'
                deferred[channel] = e.type === 'text_correction' ? String(e.text) : deferred[channel] + String(e.delta)
                return
            }
            if (live && e.type === 'text_correction') {
                endReasoning()
                endText()
                if (e.channel === 'thought') thought = String(e.text)
                else text = String(e.text)
                // One retry can retract both channels. Publish one atomic replacement.
                snapshotPending = true
                return
            }
            if (live && e.type === 'text_delta' && e.channel === 'thought') {
                endText()
                if (!e.token && typeof e.delta === 'string') reasoning(e.delta)
                return
            }
            if (live && (e.type === 'tool_call' || e.type === 'tool_call_update')) endText()
            if (e.type === 'tool_call' || e.type === 'tool_call_update' ||
                (e.type === 'text_delta' && e.channel === 'message')) endReasoning()
            if (e.type === 'text_delta' && e.channel === 'message') {
                if (!opened) {
                    ctx.emit({ type: EventType.TEXT_MESSAGE_START, role: 'assistant', messageId: textId })
                    opened = true
                }
                const delta = String(e.delta)
                text += delta
                ctx.emit({ type: EventType.TEXT_MESSAGE_CONTENT, messageId: textId, delta })
            } else if (e.type === 'text_correction' && e.channel === 'message') {
                corrected = true
            } else if (e.type === 'tool_call') {
                const id = String(e.toolCallId), name = toolDisplayName(e.name ?? e.title, e.rawInput)
                const args = JSON.stringify(e.rawInput ?? {})
                toolNames.set(id, name)
                ctx.emit({ type: EventType.TOOL_CALL_START, toolCallId: id, toolCallName: name })
                ctx.emit({ type: EventType.TOOL_CALL_ARGS, toolCallId: id, delta: args })
                ctx.emit({ type: EventType.TOOL_CALL_END, toolCallId: id })
                history.push({ role: 'assistant', id: randomUUID(), toolCalls: [{ id, type: 'function', function: { name, arguments: args } }] })
            } else if (live && e.type === 'tool_call_update' && e.status === 'in_progress') {
                const id = String(e.toolCallId), name = toolNames.get(id)
                ctx.emit({ type: EventType.CUSTOM, name: 'chat.tool_update', value: {
                    tool_call_id: id, status: e.status, ...(name ? { tool_name: name } : {}),
                } })
            } else if (e.type === 'tool_call_update' && ['completed', 'failed'].includes(String(e.status))) {
                const id = String(e.toolCallId), messageId = randomUUID()
                const content = JSON.stringify(e.rawOutput ?? e.content ?? e.status)
                ctx.emit({ type: EventType.TOOL_CALL_RESULT, messageId, toolCallId: id, content })
                history.push({ role: 'tool', id: messageId, toolCallId: id, content })
                toolNames.delete(id)
            }
        }
        const props: unknown = input.forwardedProps
        const configuration = debug
            ? (props && typeof props === 'object' && 'playground' in props ? props.playground : {})
            : { principal: ctx.principal, threadId: input.threadId }
        const totals = () => usage.length ? { usage } : {}
        const result = executor
            ? await executor(prompt, configuration, ctx.signal, publish, resume, committedTextOnly).finally(flushSnapshot)
                .catch((error: unknown) => {
                    const status = (error as { statusCode?: number })?.statusCode
                    const [code, message] = status === 504 || status === 408 ? ['PROMPT_TIMEOUT', 'Agent request timed out']
                        : status === 403 ? ['PERMISSION_DENIED', 'Operation denied']
                        : status === 400 ? ['INVALID_INPUT', 'Invalid agent input']
                        : status === 409 ? ['SESSION_CONFLICT', 'Session unavailable']
                        : status === 502 || status === 503 ? ['AGENT_UNAVAILABLE', 'Agent temporarily unavailable']
                        : ['EXECUTION_FAILED', 'Agent execution failed']
                    throw new AguiExecutionError({ code, message, ...totals() })
                })
            : await executeTurn('agui', ctx.principal, input.threadId, prompt, ctx.signal, publish)
        if (defer) {
            defer = false
            if (deferred.thought.startsWith(thought) && deferred.message.startsWith(text)) {
                reasoning(deferred.thought.slice(thought.length))
                const delta = deferred.message.slice(text.length)
                if (delta) publish({ type: 'text_delta', channel: 'message', delta })
            } else {
                // A final authoritative correction can also replace the prefix.
                thought = deferred.thought
                text = deferred.message
                snapshotPending = true
                flushSnapshot()
            }
        }
        endReasoning()
        if (opened) ctx.emit({ type: EventType.TEXT_MESSAGE_END, messageId: textId })
        if (ctx.signal.aborted) return { outcome: { type: 'cancelled' } }
        if ('interrupt' in result) return { ...ctx.interrupt([result.interrupt]), ...totals() }
        if (live && result.stopReason === 'cancelled') return { outcome: { type: 'cancelled' }, ...totals() }
        if (live && text === result.output) return { result: { stopReason: result.stopReason }, ...totals() }
        if (!opened && result.output) ctx.emitText(result.output)
        else if (corrected || text !== result.output) {
            history.push({ role: 'assistant', id: textId, content: result.output })
            ctx.emit({ type: EventType.MESSAGES_SNAPSHOT, messages: history })
        }
        return { result: { stopReason: result.stopReason } }
    } })
}
