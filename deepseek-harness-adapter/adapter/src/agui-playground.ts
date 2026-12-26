import { countsFor, metadataFor } from './managed-chat-usage.js'
import { PlaygroundText, type TextChange } from './playground-text.js'
import { ToolDisplay } from './tool-display.js'
import { randomUUID } from 'node:crypto'
import { playgroundLimits } from './playground-resources.js'
import { createPlaygroundRequestParser } from '@huaweicloud/agentarts-protocol-managed-chat'
import { project, type RuntimeEvent, type TurnHandle, type ManagedQuestionAnswer } from '@agentarts/harness-dsh-runtime'
import type { ExecutePlayground } from '@agentarts/harness-dsh-shared'
import type { HarnessRunner } from './runner.js'
import type { ProtocolAuthMode } from './protocol-options.js'
import { turnQuestion, validateAnswers } from './turn-question.js'

interface Paused {
    turn: TurnHandle
    iterator: AsyncIterator<RuntimeEvent>
    question: NonNullable<ReturnType<typeof turnQuestion>>
    timer: NodeJS.Timeout
    live: PlaygroundText
    tools: ToolDisplay
}

function answers(value: unknown): ManagedQuestionAnswer[] {
    if (!Array.isArray(value) || !value.every(item => Array.isArray(item?.selected_options) &&
        item.selected_options.length <= 50 && new Set(item.selected_options).size === item.selected_options.length &&
        item.selected_options.every((s: unknown) => typeof s === 'string' && s.length && s.length <= 512) &&
        (item.custom_input === undefined || typeof item.custom_input === 'string' && item.custom_input.length <= 1048576))) throw new Error('Invalid answers')
    return value
}

export function createPlaygroundExecutor(start: NonNullable<HarnessRunner['runPlayground']>,
    mode: ProtocolAuthMode, env: NodeJS.ProcessEnv): ExecutePlayground {
    const parsePlaygroundRequest = createPlaygroundRequestParser(playgroundLimits(env))
    return createAguiExecutor((prompt, configuration, signal, committed) => {
        if (!configuration || typeof configuration !== 'object' || Array.isArray(configuration)) throw new Error('Invalid Playground input')
        const body = parsePlaygroundRequest({ ...configuration, query: prompt })
        return start(body, randomUUID(), signal, mode, committed)
    })
}

export function createAguiExecutor(start: (prompt: string, configuration: unknown, signal: AbortSignal,
    committed: boolean) => Promise<TurnHandle>): ExecutePlayground {
    // The AG-UI host admits only resume IDs pending on the authenticated thread.
    // Never persist child handles, credentials or configuration in a checkpoint.
    const paused = new Map<string, Paused>()
    return async (prompt, configuration, signal, publish, resume, committedTextOnly = false) => {
        let turn: TurnHandle
        let iterator: AsyncIterator<RuntimeEvent>
        const pending = resume && paused.get(resume.interruptId)
        let reply: ManagedQuestionAnswer[] = []
        if (resume) {
            if (!pending) {
                if (resume.status === 'cancelled') return { output: '', stopReason: 'cancelled' }
                throw new Error('Playground question expired')
            }
            // A failed AG-UI run keeps its pending interrupt. Validate before taking
            // ownership so a corrected answer can be submitted with a new run ID.
            if (resume.status === 'resolved') {
                reply = answers(resume.payload)
                validateAnswers(pending.question, reply)
            }
            paused.delete(resume.interruptId)
            clearTimeout(pending.timer)
            turn = pending.turn
            iterator = pending.iterator
        } else {
            if (!prompt.trim()) throw new Error('Empty prompt')
            // The HTTP stream may close after an interrupt while the child waits for a resume.
            const execution = new AbortController()
            const abort = () => execution.abort()
            signal.throwIfAborted()
            signal.addEventListener('abort', abort, { once: true })
            try { turn = await start(prompt, configuration, execution.signal, committedTextOnly) }
            finally { signal.removeEventListener('abort', abort) }
            iterator = turn.events[Symbol.asyncIterator]()
        }
        const cancel = () => turn.cancel()
        signal.addEventListener('abort', cancel, { once: true })
        const tools = pending?.tools ?? new ToolDisplay()
        // Runtime results span the entire turn, while each resume opens a new AG-UI message.
        const live = pending?.live ?? new PlaygroundText()
        const startAt = { message: live.text.message.length, thought: live.text.thought.length }
        const emitChange = (change?: TextChange) => {
            if (!change) return
            const { channel, content, replace } = change
            if (replace) publish({ type: 'text_correction', channel, text: content.slice(startAt[channel]) })
            else publish({ type: 'text_delta', channel, delta: content })
        }
        let suspended = false
        try {
            signal.throwIfAborted()
            if (resume?.status === 'cancelled') return { output: '', stopReason: 'cancelled' }
            if (pending && !await pending.question.answer(reply, signal)) throw new Error('Playground question expired')
            while (!signal.aborted) {
                const next = await iterator.next()
                if (next.done || signal.aborted) break
                const event = next.value
                if (event.type === 'permission_request' && event.interactive === false) continue
                if (event.type === 'model_usage') {
                    const counts = countsFor(event)
                    if (counts) publish({ type: 'model_usage', counts, metadata: metadataFor(event, counts) })
                    continue
                }
                if (event.type === 'event_dropped') {
                    publish({ type: 'event_dropped' })
                    continue
                }
                if (event.type === 'managed_question' || event.type === 'permission_request') {
                    const question = turnQuestion(turn, event)
                    if (!question || paused.size >= 64) throw new Error('Cannot suspend Playground turn')
                    const id = randomUUID()
                    const now = Date.now()
                    const expiresAt = Math.min(now + 300_000, event.type === 'permission_request' ? event.expiresAt : Infinity)
                    const timer = setTimeout(() => { paused.delete(id); cancel() }, Math.max(0, expiresAt - now)).unref()
                    paused.set(id, { turn, iterator, question, timer, live, tools })
                    const clear = () => { clearTimeout(timer); paused.delete(id) }
                    void turn.result.then(clear, clear)
                    suspended = true
                    return { interrupt: { id, reason: question.source, message: question.questions[0]?.question ?? '',
                        metadata: { questions: question.questions }, expiresAt: new Date(expiresAt).toISOString() } }
                }
                if (event.type === 'text_delta' || event.type === 'text_correction') {
                    emitChange(live.accept(event))
                    continue
                }
                if (event.type === 'tool_call') {
                    const call = tools.start(event.toolCallId, event.name ?? event.title, event.rawInput)
                    if (!call) continue
                    publish({ type: event.type, toolCallId: call.tool_call_id, name: event.name ?? event.title, rawInput: call.arguments })
                    if (event.status === 'in_progress' && tools.update(event.toolCallId, event.status, undefined))
                        publish({ type: 'tool_call_update', toolCallId: event.toolCallId, status: event.status })
                    continue
                }
                if (event.type === 'tool_call_update') {
                    const tool = tools.update(event.toolCallId, event.status, event.rawOutput ?? event.content)
                    if (tool) publish({ type: event.type, toolCallId: event.toolCallId, status: event.status, rawOutput: tool.result })
                    continue
                }
                if (event.type !== 'error' && event.type !== 'run_finished') publish(project(event))
            }
            const result = await turn.result
            if (!result.ok && !signal.aborted) throw Object.assign(new Error('AG-UI turn failed'), { statusCode: result.error?.statusCode })
            if (result.ok && !signal.aborted) {
                emitChange(live.reconcile('thought', result.thought))
                emitChange(live.reconcile('message', result.output))
                live.report('agui')
            }
            return { output: result.output.slice(startAt.message), stopReason: result.stopReason }
        } finally {
            signal.removeEventListener('abort', cancel)
            if (!suspended) {
                turn.cancel()
                await turn.result
            }
        }
    }
}
