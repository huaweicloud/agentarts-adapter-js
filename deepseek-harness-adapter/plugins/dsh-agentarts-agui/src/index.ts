import { randomUUID } from 'node:crypto'
import { EventType, createAguiAgent } from '@huaweicloud/agentarts-protocol-agui'
import type { AgentArtsRuntimeApp } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import type { ExecutePlayground, ProtocolEvent, ExecuteProtocolTurn, ProtocolContext } from '@agentarts/harness-dsh-shared'

type AguiOptions = Parameters<typeof createAguiAgent>[0]
type ProtocolOptions = Pick<AguiOptions, 'authenticate' | 'storage' | 'allowedOrigins'> & { executeTurn: ExecuteProtocolTurn; executePlayground?: ExecutePlayground }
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

function protocol({ executeTurn, executePlayground, ...options }: ProtocolOptions, maxRequests: number | undefined, debug: boolean) {
    const path = debug ? '/ag-ui/playground' : '/ag-ui'
    return createAguiAgent({ ...options, path, maxRequests, async execute(input, ctx) {
        const resume = debug ? ctx.resume[0] : undefined
        const last = input.messages.at(-1)
        if (!resume && last?.role !== 'user') throw new Error('Expected a user message at the end of the turn')
        const content = last?.role === 'user' && !resume ? last.content : ''
        const prompt = typeof content === 'string' ? content : (content ?? []).map(part => {
            if (part.type !== 'text') throw new Error('Only text input is supported')
            return part.text
        }).join('\n')
        // Emit server-side tool activity with the harness call ID. These tools already ran on the server.
        const history = [...input.messages]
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
        const publish = (e: ProtocolEvent) => {
            if (debug && e.type === 'text_correction') {
                endReasoning()
                endText()
                if (e.channel === 'thought') thought = String(e.text)
                else text = String(e.text)
                // A retry can retract both channels. Close open message IDs before
                // replacing the current run's text and keep prior messages/tools.
                const messages = [...history]
                // AG-UI preserves old reasoning when a snapshot omits that role.
                // An explicit empty message retracts a failed attempt on replay.
                if (snapshotReasoningId) messages.push({ role: 'reasoning', id: snapshotReasoningId, content: thought })
                if (text) messages.push({ role: 'assistant', id: randomUUID(), content: text })
                ctx.emit({ type: EventType.MESSAGES_SNAPSHOT, messages })
                return
            }
            if (debug && e.type === 'text_delta' && e.channel === 'thought') {
                endText()
                if (!e.token && typeof e.delta === 'string') reasoning(e.delta)
                return
            }
            if (debug && (e.type === 'tool_call' || e.type === 'tool_call_update')) endText()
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
                const id = String(e.toolCallId), name = String(e.name ?? e.title ?? 'tool')
                const args = JSON.stringify(e.rawInput ?? {})
                ctx.emit({ type: EventType.TOOL_CALL_START, toolCallId: id, toolCallName: name })
                ctx.emit({ type: EventType.TOOL_CALL_ARGS, toolCallId: id, delta: args })
                ctx.emit({ type: EventType.TOOL_CALL_END, toolCallId: id })
                history.push({ role: 'assistant', id: randomUUID(), toolCalls: [{ id, type: 'function', function: { name, arguments: args } }] })
            } else if (debug && e.type === 'tool_call_update' && e.status === 'in_progress') {
                ctx.emit({ type: EventType.CUSTOM, name: 'chat.tool_update', value: {
                    tool_call_id: e.toolCallId, status: e.status,
                } })
            } else if (e.type === 'tool_call_update' && ['completed', 'failed'].includes(String(e.status))) {
                const id = String(e.toolCallId), messageId = randomUUID()
                const content = JSON.stringify(e.rawOutput ?? e.content ?? e.status)
                ctx.emit({ type: EventType.TOOL_CALL_RESULT, messageId, toolCallId: id, content })
                history.push({ role: 'tool', id: messageId, toolCallId: id, content })
            }
        }
        const props: unknown = input.forwardedProps
        const configuration = props && typeof props === 'object' && 'playground' in props ? props.playground : {}
        const result = debug
            ? await executePlayground!(prompt, configuration, ctx.signal, publish, resume)
            : await executeTurn('agui', ctx.principal, input.threadId, prompt, ctx.signal, publish)
        endReasoning()
        if (opened) ctx.emit({ type: EventType.TEXT_MESSAGE_END, messageId: textId })
        if (ctx.signal.aborted) return { outcome: { type: 'cancelled' } }
        if ('interrupt' in result) return ctx.interrupt([result.interrupt])
        if (debug && text === result.output) return { result: { stopReason: result.stopReason } }
        if (!opened && result.output) ctx.emitText(result.output)
        else if (corrected || text !== result.output) {
            history.push({ role: 'assistant', id: textId, content: result.output })
            ctx.emit({ type: EventType.MESSAGES_SNAPSHOT, messages: history })
        }
        return { result: { stopReason: result.stopReason } }
    } })
}
