import type { ManagedAgentToolName } from '@huaweicloud/agentarts-sdk/sdk/service'

const TOOL_NAMES = new Map<string, ManagedAgentToolName>([
    ['read', 'read_file'], ['read_file', 'read_file'], ['write', 'write_file'], ['write_file', 'write_file'],
    ['edit', 'edit_file'], ['edit_file', 'edit_file'], ['bash', 'bash'], ['list_files', 'list_files'],
    ['glob', 'glob'], ['grep', 'grep'],
])

// Dynamic tools have no public argument/result schema. Keep raw payloads out
// of streams and persisted history. Expose only bounded non-secret metadata.
function summary(value: unknown) {
    const fields: Record<string, boolean | number> = {}
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const [key, item] of Object.entries(value)) {
            if (['ok', 'success', 'isError', 'dryRun'].includes(key) && typeof item === 'boolean') fields[key] = item
            if (['count', 'limit', 'offset'].includes(key) && typeof item === 'number' && Number.isSafeInteger(item)) fields[key] = item
        }
    }
    return fields
}

export class ToolDisplay {
    private readonly calls = new Map<string, { name: string; dynamic: boolean; progressSent?: boolean }>()

    start(id: unknown, name: unknown, input: unknown) {
        if (typeof id !== 'string' || !id || id.length > 128 ||
            typeof name !== 'string' || !name || name.length > 256 || /[\s\p{Cc}]/u.test(name)) return
        const alias = TOOL_NAMES.get(name)
        const tool = { name: alias ?? name, dynamic: !alias }
        this.calls.set(id, tool)
        const args = input && typeof input === 'object' && !Array.isArray(input)
            ? tool.dynamic ? summary(input) : input as Record<string, unknown> : undefined
        return { name: tool.name, tool_call_id: id, arguments: args }
    }

    update(id: unknown, status: unknown, output: unknown) {
        if (typeof id !== 'string') return
        const tool = this.calls.get(id)
        if (!tool) return
        if (status === 'in_progress') {
            if (tool.progressSent) return
            tool.progressSent = true
        }
        if (status === 'completed' || status === 'failed') this.calls.delete(id)
        return { name: tool.name, result: tool.dynamic ? { status, ...summary(output) } : output }
    }
}
