const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/** Return the validated skill identifier carried by a skill tool call input. */
export function skillNameFromInput(input: unknown): string | undefined {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
    const name = (input as Record<string, unknown>).name
    return typeof name === 'string' && name.length <= 250 && SKILL_NAME.test(name) ? name : undefined
}

/** Keep ordinary tool names unchanged and qualify skill calls with their skill identifier. */
export function toolDisplayName(name: unknown, input: unknown): string {
    const tool = typeof name === 'string' && name ? name : 'tool'
    if (tool !== 'skill') return tool
    const skill = skillNameFromInput(input)
    return skill ? `skill:${skill}` : tool
}
