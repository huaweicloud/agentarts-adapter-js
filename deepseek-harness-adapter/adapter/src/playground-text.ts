import type { RuntimeEvent } from '@agentarts/harness-dsh-runtime'

type Channel = 'message' | 'thought'
type TextEvent = Extract<RuntimeEvent, { type: 'text_delta' | 'text_correction' }>
export type TextChange = { channel: Channel; content: string; replace: boolean }

function counters() {
    return { previewChunks: 0, streamedChars: 0, fallbackChars: 0, replacements: 0, resets: 0, firstDeltaMs: null as number | null }
}

/** One per Playground turn, including all approval/resume segments. Runtime
 * suppresses the committed echo and sends authoritative corrections on reset. */
export class PlaygroundText {
    readonly text = { thought: '', message: '' }
    private readonly started = performance.now()
    private readonly stats = process.env.AGENTARTS_REASONING_DIAGNOSTICS === 'true'
        ? { thought: counters(), message: counters() } : undefined

    accept(event: TextEvent): TextChange | undefined {
        const { channel } = event
        if (channel === 'user') return
        const stats = this.stats?.[channel]
        if (event.type === 'text_correction') {
            if (stats && event.reason === 'model attempt reset') stats.resets++
            return this.reconcile(channel, event.text)
        }
        if (!event.delta || (event.offset !== undefined && event.offset !== this.text[channel].length)) return
        this.text[channel] += event.delta
        if (stats) {
            if (event.token) stats.previewChunks++
            stats.streamedChars += event.delta.length
            stats.firstDeltaMs ??= Math.round(performance.now() - this.started)
        }
        return { channel, content: event.delta, replace: false }
    }

    reconcile(channel: Channel, value: string): TextChange | undefined {
        const previous = this.text[channel]
        if (previous === value) return
        const replace = !value.startsWith(previous)
        const content = replace ? value : value.slice(previous.length)
        this.text[channel] = value
        const stats = this.stats?.[channel]
        if (stats) {
            if (replace) stats.replacements++
            else stats.fallbackChars += content.length
        }
        return { channel, content, replace }
    }

    report(stage: 'managed-chat' | 'agui') {
        if (this.stats) console.info('[reasoning-diagnostics]', JSON.stringify({
            stage, chars: this.text.thought.length, messageChars: this.text.message.length, ...this.stats,
        }))
    }
}
