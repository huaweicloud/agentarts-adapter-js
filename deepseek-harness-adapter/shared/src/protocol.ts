export interface ProtocolEvent {
    type: string
    [field: string]: unknown
}

export type ExecuteProtocolTurn = (
    protocol: 'a2a' | 'agui',
    principal: { tenantId: string; subject: string },
    id: string,
    prompt: string,
    signal: AbortSignal,
    publish: (event: ProtocolEvent) => void | Promise<void>,
) => Promise<{ output: string; stopReason: string }>

export type ExecutePlayground = (
    prompt: string, configuration: unknown, signal: AbortSignal,
    publish: (event: ProtocolEvent) => void,
    resume?: { interruptId: string; status: string; payload?: unknown },
    committedTextOnly?: boolean,
) => Promise<{ output: string; stopReason: string } | {
    interrupt: { id: string; reason: string; message: string; metadata: { questions: unknown[] }; expiresAt: string }
}>

export interface ProtocolContext<Host> {
    get(name: 'agentArtsHost'): Host
    effect(setup: () => () => Promise<void>, name: string): void
}
