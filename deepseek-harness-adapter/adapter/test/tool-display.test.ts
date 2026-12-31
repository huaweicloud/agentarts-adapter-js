import { expect, it } from 'vitest'
import { ToolDisplay } from '../src/tool-display.js'

it('keeps the public skill name while filtering other dynamic tool arguments', () => {
    const tools = new ToolDisplay()
    expect(tools.start('skill-1', 'skill', { name: 'dsh-doc', title: 'Load documentation', apiKey: 'hidden-secret' }))
        .toEqual({ name: 'skill:dsh-doc', tool_call_id: 'skill-1', arguments: { name: 'dsh-doc' } })
    expect(tools.update('skill-1', 'in_progress', undefined))
        .toEqual({ name: 'skill:dsh-doc', result: { status: 'in_progress' } })
    expect(tools.update('skill-1', 'completed', { ok: true, apiKey: 'hidden-secret' }))
        .toEqual({ name: 'skill:dsh-doc', result: { status: 'completed', ok: true } })
})

it('does not expose the name argument of other dynamic tools', () => {
    const tools = new ToolDisplay()
    expect(tools.start('call-1', 'plugin_lint', { name: 'private-name', limit: 2, apiKey: 'hidden-secret' }))
        .toEqual({ name: 'plugin_lint', tool_call_id: 'call-1', arguments: { limit: 2 } })
})
