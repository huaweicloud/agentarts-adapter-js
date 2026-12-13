import { createHash, timingSafeEqual } from 'node:crypto'
import { FileProtocolStorage, type ProtocolAuthenticator, type ProtocolStorage } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import type { ExecuteProtocolTurn } from '@agentarts/harness-dsh-shared'
import type { HarnessEvent, HarnessRunner } from './runner.js'

export const deploymentPrincipal = Object.freeze({ tenantId: 'deployment', subject: 'protocol-client' })
const PROTOCOL_AUTH_MODE = 'AGENTARTS_PROTOCOL_AUTH_MODE'
const MANAGED_CHAT_AUTH_MODE = 'AGENTARTS_MANAGED_CHAT_AUTH_MODE'
type ProtocolAuthMode = 'bearer_token' | 'trusted_gateway'
type ProtocolRunner = Pick<HarnessRunner, 'runTurn'> & {
    authenticate?: ProtocolAuthenticator
    checkStorage?: () => void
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

export function createManagedChatAuthenticator(env: NodeJS.ProcessEnv): ProtocolAuthenticator {
    return createProtocolAuthenticator(env, readManagedChatAuthMode(env))
}

export function readManagedChatAuthMode(env: NodeJS.ProcessEnv): ProtocolAuthMode {
    const key = env[MANAGED_CHAT_AUTH_MODE] === undefined ? PROTOCOL_AUTH_MODE : MANAGED_CHAT_AUTH_MODE
    return readProtocolAuthMode(env, key)
}

export function createProtocolOptions(runner: ProtocolRunner, env: NodeJS.ProcessEnv, authMode = readProtocolAuthMode(env)) {
    const authenticate = runner.authenticate ?? createProtocolAuthenticator(env, authMode)
    const key = env.AGENTARTS_PROTOCOL_STORAGE_KEY
    if (key !== undefined && !/^[\da-f]{64}$/i.test(key)) throw new Error('Invalid AGENTARTS_PROTOCOL_STORAGE_KEY')
    const fileStorage = new FileProtocolStorage(env.AGENTARTS_PROTOCOL_STORAGE_DIR ?? '.agentarts-protocol',
        key ? { encryptionKey: Buffer.from(key, 'hex') } : {})
    const storage = runner.checkStorage ? guardStorage(fileStorage, runner.checkStorage) : fileStorage
    const allowedOrigins = env.AGENTARTS_PROTOCOL_ORIGINS?.split(',').map(value => value.trim()).filter(Boolean)
    const execute: ExecuteProtocolTurn = (principal, id, prompt, signal, publish) =>
        executeTurn(runner, sessionKey(principal, id), prompt, signal, publish)
    return { authenticate, storage, allowedOrigins, executeTurn: execute }
}

function guardStorage(storage: ProtocolStorage, check: () => void): ProtocolStorage {
    return {
        async get<T>(scope: string, key: string) {
            check()
            return storage.get<T>(scope, key)
        },
        async update<T>(scope: string, key: string, change: (previous: T | undefined) => T | undefined) {
            check()
            return storage.update<T>(scope, key, change)
        },
        async list<T>(scope: string) {
            check()
            return storage.list<T>(scope)
        },
    }
}

export type ProtocolOptions = ReturnType<typeof createProtocolOptions>

function sessionKey(principal: { tenantId: string; subject: string }, id: string) {
    return createHash('sha256').update(JSON.stringify([principal.tenantId, principal.subject, id])).digest('hex')
}

async function executeTurn(runner: ProtocolRunner, sessionId: string, prompt: string, signal: AbortSignal,
    publish: (event: HarnessEvent) => void | Promise<void>) {
    if (!prompt.trim()) throw new Error('A user text message is required')
    const turn = await runner.runTurn({ sessionId, prompt }, signal)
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
