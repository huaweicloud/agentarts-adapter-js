import path from 'node:path'
import { AcpError, RuntimeError } from './errors.js'

const EXTENSION = 'com.huaweicloud-agentarts/managed'
const VERSION = 1

function record(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown> : undefined
}

function extension(meta: unknown) {
    return record(record(meta)?.[EXTENSION])
}

export function supportsManagedSession(hello: unknown): boolean {
    const managed = extension(record(record(hello)?.agentCapabilities)?._meta)
    return managed?.version === VERSION && Array.isArray(managed.capabilities)
        && managed.capabilities.includes('sessionAlignment')
}

export function managedSessionMeta(id: string, workspaceRoot?: string) {
    return { [EXTENSION]: { version: VERSION, session: {
        id, ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
    } } }
}

export function readManagedSession(result: unknown) {
    const response = record(result)
    const managed = extension(response?._meta)
    const session = record(managed?.session)
    if (managed?.version !== VERSION || typeof session?.cwd !== 'string' || !path.isAbsolute(session.cwd)
        || typeof session.reused !== 'boolean') {
        throw new RuntimeError('Invalid AgentArts managed session response', { code: 'acp_error', statusCode: 502 })
    }
    return { cwd: session.cwd, reused: session.reused, configOptions: response?.configOptions }
}

export function managedSessionError(error: unknown): unknown {
    if (!(error instanceof AcpError)) return error
    const code = record(error.data)?.code
    switch (code) {
        case 'invalid_project_dir':
            return new RuntimeError(error.message, { code, statusCode: 400, cause: error })
        case 'session_conflict':
        case 'session_cwd_mismatch':
            return new RuntimeError(error.message, { code, statusCode: 409, cause: error })
        case 'session_initializing':
            return new RuntimeError(error.message, { code, statusCode: 503, cause: error })
        default:
            return error
    }
}
