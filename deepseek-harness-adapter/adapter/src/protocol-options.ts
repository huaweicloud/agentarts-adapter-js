import { createAguiExecutor, createPlaygroundExecutor } from './agui-playground.js'
import { createHash, timingSafeEqual } from 'node:crypto'
import { AgentArtsRuntimeContext, FileProtocolStorage, type ProtocolAuthenticator, type ProtocolSessionOptions, type ExecutionPrincipal } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import type { ExecuteProtocolTurn } from '@agentarts/harness-dsh-shared'
import type { HarnessEvent, HarnessRunner } from './runner.js'

const deploymentPrincipal = Object.freeze({ tenantId: 'deployment', subject: 'protocol-client' })
const PROTOCOL_AUTH_MODE = 'AGENTARTS_PROTOCOL_AUTH_MODE'
const MANAGED_CHAT_AUTH_MODE = 'AGENTARTS_MANAGED_CHAT_AUTH_MODE'
const AGUI_REPLAY_BY_RUN_ID = 'AGENTARTS_AGUI_REPLAY_BY_RUN_ID'
const AGUI_DETACH_ON_DISCONNECT = 'AGENTARTS_AGUI_DETACH_ON_DISCONNECT'
const AGUI_ATTACH_RUNNING = 'AGENTARTS_AGUI_ATTACH_RUNNING'
const AGUI_EXECUTION_TIMEOUT_MS = 'AGENTARTS_AGUI_EXECUTION_TIMEOUT_MS'
export type ProtocolAuthMode = 'bearer_token' | 'trusted_gateway'

function readAguiBoolean(env: NodeJS.ProcessEnv, key: string): boolean {
    const value = env[key]?.trim().toLowerCase()
    if (value === undefined || value === '' || value === '0' || value === 'false') return false
    if (value === '1' || value === 'true') return true
    throw new Error(`${key} must be 1, true, 0 or false`)
}

/** Read the opt-in debug switch for AG-UI threadId+runId replay. */
export function readAguiReplayByRunId(env: NodeJS.ProcessEnv): boolean {
    return readAguiBoolean(env, AGUI_REPLAY_BY_RUN_ID)
}

/** Keep an AG-UI run executing after its HTTP connection closes. */
export function readAguiDetachOnDisconnect(env: NodeJS.ProcessEnv): boolean {
    return readAguiBoolean(env, AGUI_DETACH_ON_DISCONNECT)
}

/** Allow a same thread/run request to attach to an active AG-UI run. */
export function readAguiAttachRunning(env: NodeJS.ProcessEnv): boolean {
    return readAguiBoolean(env, AGUI_ATTACH_RUNNING)
}

function readAguiExecutionTimeoutMs(env: NodeJS.ProcessEnv): number | undefined {
    const value = env[AGUI_EXECUTION_TIMEOUT_MS]?.trim()
    if (!value) return undefined
    const ms = Number(value)
    if (!/^\d+$/.test(value) || ms < 1 || ms > 2_147_483_647)
        throw new Error(`${AGUI_EXECUTION_TIMEOUT_MS} must be an integer between 1 and 2147483647`)
    return ms
}

export function readProtocolAuthMode(env: NodeJS.ProcessEnv,
    key: typeof PROTOCOL_AUTH_MODE | typeof MANAGED_CHAT_AUTH_MODE = PROTOCOL_AUTH_MODE): ProtocolAuthMode {
    const mode = env[key] ?? 'bearer_token'
    if (mode === 'bearer_token' || mode === 'trusted_gateway') return mode
    throw new Error(`${key} must be bearer_token or trusted_gateway`)
}

function createProtocolAuthenticator(env: NodeJS.ProcessEnv, mode: ProtocolAuthMode): ProtocolAuthenticator {
    // The deployment must restrict these routes to requests authenticated by the gateway.
    if (mode === 'trusted_gateway') return () => deploymentPrincipal
    const token = env.AGENTARTS_PROTOCOL_TOKEN
    if (!token) return () => null
    if (Buffer.byteLength(token) < 32) throw new Error('AGENTARTS_PROTOCOL_TOKEN must contain at least 32 bytes')
    const expected = Buffer.from('Bearer ' + token)
    return ({ headers }) => {
        const value = Buffer.from(typeof headers.authorization === 'string' ? headers.authorization : '')
        return value.length === expected.length && timingSafeEqual(value, expected)
            ? deploymentPrincipal : null
    }
}

export function createManagedChatAuth(env: NodeJS.ProcessEnv) {
    const key = env[MANAGED_CHAT_AUTH_MODE] === undefined ? PROTOCOL_AUTH_MODE : MANAGED_CHAT_AUTH_MODE
    const mode = readProtocolAuthMode(env, key)
    return { mode, authenticate: createProtocolAuthenticator(env, mode) }
}

export interface PlatformSessionPolicy {
    owns(principal: ExecutionPrincipal, id: string, signal: AbortSignal): boolean | Promise<boolean>
    allowBrowserHeader?: boolean
}

export function createProtocolOptions(runner: HarnessRunner, env: NodeJS.ProcessEnv, authMode = readProtocolAuthMode(env), policy?: PlatformSessionPolicy) {
    const authenticate = createProtocolAuthenticator(env, authMode)
    const replayByRunId = readAguiReplayByRunId(env)
    const detachOnDisconnect = readAguiDetachOnDisconnect(env)
    const attachRunning = readAguiAttachRunning(env)
    // Both SDK protocols accept executionTimeoutMs. Only the AG-UI plugin maps this override.
    const aguiExecutionTimeoutMs = readAguiExecutionTimeoutMs(env)
    if (replayByRunId) console.warn('[agentarts] AGENTARTS_AGUI_REPLAY_BY_RUN_ID is enabled: AG-UI runId replay bypasses input fingerprint checks and is intended for debugging only')
    const key = env.AGENTARTS_PROTOCOL_STORAGE_KEY
    if (key !== undefined && !/^[\da-f]{64}$/i.test(key)) throw new Error('Invalid AGENTARTS_PROTOCOL_STORAGE_KEY')
    const storage = new FileProtocolStorage(env.AGENTARTS_PROTOCOL_STORAGE_DIR ?? '.agentarts-protocol',
        key ? { encryptionKey: Buffer.from(key, 'hex') } : {})
    const allowedOrigins = env.AGENTARTS_PROTOCOL_ORIGINS?.split(',').map(value => value.trim()).filter(Boolean)
    const header = 'x-hw-agentarts-session-id'
    const sessions: ProtocolSessionOptions = policy ? {
        extraAllowedHeaders: policy.allowBrowserHeader ? [header] : [],
        async resolveSessionScope({ headers, signal }, principal) {
            const id = headers[header]
            if (id === undefined) return undefined
            if (typeof id !== 'string' || !id || id.includes(',') || id !== AgentArtsRuntimeContext.getSessionId()
                || !await policy.owns(principal, id, signal)) throw new Error('Invalid platform session')
            return id
        },
    } : {}
    const sessionKey = (protocol: string, principal: ExecutionPrincipal, id: string) => {
        // Keep protocol conversations separate even when threadId and contextId
        // coincide. The same key also identifies a headerless DSH archive on restart.
        const platform = policy && AgentArtsRuntimeContext.getSessionId()
        const sessionId = createHash('sha256')
            .update(JSON.stringify(platform
                ? ['platform', principal.tenantId, principal.subject, platform]
                : [protocol, principal.tenantId, principal.subject, id]))
            .digest('hex')
        return sessionId
    }
    const execute: ExecuteProtocolTurn = (protocol, principal, id, prompt, signal, publish) =>
        executeTurn(runner, sessionKey(protocol, principal, id), prompt, signal, publish)
    const normal = runner.runAgui?.bind(runner)
    const executeAgui = normal && createAguiExecutor((prompt, context, signal, committed) => {
        const { principal, threadId } = context as { principal: ExecutionPrincipal; threadId: string }
        const id = sessionKey('agui', principal, threadId)
        return normal(id, AgentArtsRuntimeContext.getSessionId() || id, prompt, signal, committed)
    })
    const start = runner.runPlayground?.bind(runner)
    const executePlayground = start && createPlaygroundExecutor(start, authMode, env)
    return {
        ...sessions, authenticate, storage, allowedOrigins, executeTurn: execute, executePlayground, executeAgui,
        replayByRunId, detachOnDisconnect, attachRunning, aguiExecutionTimeoutMs,
    }
}

export type ProtocolOptions = ReturnType<typeof createProtocolOptions>

async function executeTurn(runner: HarnessRunner, sessionId: string, prompt: string, signal: AbortSignal,
    publish: (event: HarnessEvent) => void | Promise<void>) {
    if (!prompt.trim()) throw new Error('A user text message is required')
    const assignedSessionId = AgentArtsRuntimeContext.getSessionId() || sessionId
    const turn = await runner.runTurn({ sessionId, assignedSessionId, prompt }, signal)
    try {
        for await (const event of turn.events) {
            if (signal.aborted) break
            await publish(event)
        }
        const result = await turn.result
        if (!result.ok && !signal.aborted) throw new Error(result.error?.message ?? result.stopReason)
        return result
    } finally {
        turn.cancel()
        await turn.result
    }
}
