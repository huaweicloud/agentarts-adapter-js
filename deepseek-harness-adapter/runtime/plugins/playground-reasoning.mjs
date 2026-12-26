import { EventSourceParserStream } from 'eventsource-parser/stream'

export const name = 'agentarts-playground-reasoning'
const text = value => typeof value === 'string' ? value : ''

// Inspect only the first OpenAI choice, just like pi-ai. Never surface opaque
// reasoning, arbitrary metadata, or private tool payloads as assistant text.
export function normalize(data, counts) {
    if (!data.includes('reasoning') && !counts) return data
    let packet
    try { packet = JSON.parse(data) } catch { return data }
    const choice = packet?.choices?.[0]
    if (!choice || packet.error) return data
    const delta = choice.delta
    const standard = text(delta?.reasoning_content) || text(delta?.reasoning) || text(delta?.reasoning_text)
    const legacy = text(delta?.reasoning_token_text) || (!delta && packet.object === 'chat.completion.chunk'
        ? text(choice.message?.reasoning_token_text) : '')
    if (counts) {
        if (standard) { counts.chunks++; counts.chars += standard.length }
        if (legacy) counts.legacy++
        counts.content += text(delta?.content).length
    }
    if (standard || !legacy || (delta != null && (typeof delta !== 'object' || Array.isArray(delta)))) return data
    choice.delta = { ...delta, reasoning_content: legacy }
    return JSON.stringify(packet)
}

export function compatibleResponse(response, report) {
    if (!response.ok || !response.body || !/^text\/event-stream(?:;|$)/i.test(response.headers.get('content-type') ?? '')) return response
    const counts = report && { chunks: 0, chars: 0, legacy: 0, content: 0 }
    let done = false
    function finish() {
        if (!done && report) report(counts)
        done = true
    }
    const body = response.body.pipeThrough(new TextDecoderStream())
        .pipeThrough(new EventSourceParserStream({ maxBufferSize: 16 * 1024 * 1024 }))
        .pipeThrough(new TransformStream({
            transform({ data, event, id }, controller) {
                if (data === '[DONE]') finish()
                const value = event && event !== 'message' ? data : normalize(data, counts)
                controller.enqueue((id ? 'id: ' + id + '\n' : '') + (event ? 'event: ' + event + '\n' : '') +
                    'data: ' + value.replaceAll('\n', '\ndata: ') + '\n\n')
            },
            flush: finish,
        })).pipeThrough(new TextEncoderStream())
    const headers = new Headers(response.headers)
    headers.delete('content-length')
    headers.delete('content-encoding')
    return new Response(body, { status: response.status, statusText: response.statusText, headers })
}

// Runs in the isolated one-turn Playground ACP child only.
export function apply(ctx) {
    const endpoint = process.env.AGENTARTS_PLAYGROUND_CHAT_URL
    const debug = process.env.AGENTARTS_REASONING_DIAGNOSTICS === 'true'
    const notify = params => process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', method: 'agentarts/reasoning_counts', params,
    }) + '\n')
    if (debug) ctx.on('agent/assistant-stream', ({ frame }) => {
        if (frame?.type === 'chunk' && frame.chunk?.type === 'reasoning-delta')
            notify({ dshChars: text(frame.chunk.text).length })
    }, { global: true })
    if (!endpoint) return
    const original = globalThis.fetch
    async function fetchModel(input, init) {
        const response = await original(input, init)
        const url = input instanceof Request ? input.url : String(input)
        if (url !== endpoint || (init?.method ?? input?.method) !== 'POST') return response
        return compatibleResponse(response, debug ? notify : undefined)
    }
    globalThis.fetch = fetchModel
    ctx.on('dispose', () => { if (globalThis.fetch === fetchModel) globalThis.fetch = original })
}
