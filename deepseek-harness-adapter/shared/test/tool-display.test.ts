import { expect, it } from 'vitest'
import { toolDisplayName } from '../src/index.js'

it('qualifies skill calls with the validated skill input name', () => {
    expect(toolDisplayName('skill', { name: 'dsh-doc' })).toBe('skill:dsh-doc')
    expect(toolDisplayName('skill', { name: 'office-xlsx' })).toBe('skill:office-xlsx')
    expect(toolDisplayName('read', { name: 'dsh-doc' })).toBe('read')
    expect(toolDisplayName(undefined, {})).toBe('tool')
})

it('does not derive a skill display name from invalid input', () => {
    for (const input of [undefined, null, [], {}, { name: '' }, { name: 'Bad_Name' }, { name: 'has space' },
        { name: 1 }, { name: 'a'.repeat(251) }]) {
        expect(toolDisplayName('skill', input)).toBe('skill')
    }
    expect(toolDisplayName('skill', { name: 'a'.repeat(250) })).toBe(`skill:${'a'.repeat(250)}`)
})
