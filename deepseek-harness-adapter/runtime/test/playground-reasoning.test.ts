import { it, expect, vi } from 'vitest'
// @ts-expect-error External DSH plugins are loaded as standalone ESM files.
import { compatibleResponse, normalize } from '../plugins/playground-reasoning.mjs'

it.each(['reasoning_content', 'reasoning', 'reasoning_text'])('prefers %s to duplicate gateway data', key => {
    const data = JSON.stringify({ choices: [{ delta: { [key]: 'public', reasoning_token_text: 'duplicate', content: 'answer' } }] })
    expect(normalize(data)).toBe(data)
})

it('does not reinterpret tool arguments, opaque state or arbitrary messages', () => {
    for (const choice of [{ delta: { reasoning_opaque: 'hidden', tool_calls: [{ reasoning_token_text: 'nested' }] } },
        { message: { reasoning_token_text: 'unrelated' } }, { delta: { reasoning_token_text: {} } }]) {
        const data = JSON.stringify({ choices: [choice] })
        expect(normalize(data)).toBe(data)
    }
})

it('handles fragmented SSE, preserves answer and tool frames and reports counts only', async () => {
    const data = [
        { choices: [{ delta: { reasoning_token_text: '公开', content: 'answer' } }] },
        { object: 'chat.completion.chunk', choices: [{ message: { reasoning_token_text: 'fixture' } }] },
        { choices: [{ delta: { reasoning_content: 'ok', tool_calls: [{ name: 'test' }] } }] },
    ].map(row => 'data: ' + JSON.stringify(row) + '\r\n\r\n').join('') + 'data: [DONE]\n\n'
    const body = new ReadableStream({ start(controller) {
        for (const byte of new TextEncoder().encode(data)) controller.enqueue(Uint8Array.of(byte))
        controller.close()
    } })
    const report = vi.fn()
    const result = await compatibleResponse(new Response(body, { headers: { 'content-type': 'text/event-stream' } }), report).text()
    expect(result).toContain('"reasoning_content":"公开"')
    expect(result).toContain('"reasoning_content":"fixture"')
    expect(result).toContain('"content":"answer"')
    expect(result).toContain('"tool_calls"')
    expect(result).toContain('[DONE]')
    expect(report.mock.calls).toEqual([[{ chunks: 1, chars: 2, legacy: 2, content: 6 }]])
})
