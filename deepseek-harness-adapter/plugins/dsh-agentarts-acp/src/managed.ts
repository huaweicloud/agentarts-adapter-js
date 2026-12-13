/**
 * Wire codec for the managed-session extension: the `_meta` fields through which a trusted
 * host names the session ID of an ACP `session/new` request.
 *
 * This module decodes, validates, and encodes wire fields only. `index.ts` owns the policy that
 * decides whether the extension is advertised and accepted, and the session lifecycle that
 * creates or resumes the decoded ID.
 *
 * @module @deepseek-ai/dsh-acp/managed
 */

import { isAbsolute } from 'node:path'
import { RequestError, type NewSessionRequest } from '@agentclientprotocol/sdk'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'

/** Reverse-domain `_meta` key shared by the capability advertisement and the `session/new` exchange. */
const EXTENSION = 'com.huaweicloud-agentarts/managed'
/** The only extension version this agent speaks. */
const VERSION = 1
/** Capability that marks the agent as accepting a host-authorized session ID. */
const CAPABILITY = 'sessionAlignment'
/** Session IDs a host may name. */
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/

/** The `_meta` object of an ACP request, response, or capability advertisement. */
type Meta = { [key: string]: unknown }

/** One session a host asked to open, with the workspace rules to resolve its directory under. */
export interface ManagedSessionRequest {
  /** The exact ID to create or resume. */
  sessionId: SessionId
  /** Existing directory every resolved session directory must stay under. */
  workspaceRoot: string
  /** Session directory the request named; absent unless the host sent `workspaceRoot`. */
  requestedCwd?: string
  /** Standard MCP servers to mount on a created or resumed session. */
  mcpServers: NewSessionRequest['mcpServers']
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Decode the session a `session/new` request names.
 * @param params - the received `session/new` request.
 * @returns the named session and its workspace rules, or `undefined` when the request names no session and takes the standard path.
 * @throws {RequestError} invalid params when the extension is present but malformed.
 */
export function readManagedSession(params: NewSessionRequest): ManagedSessionRequest | undefined {
  const extension = params._meta?.[EXTENSION]
  if (extension === undefined) return undefined
  if (!isRecord(extension)) throw RequestError.invalidParams(undefined, 'invalid AgentArts managed extension')
  const session = extension.session
  if (session === undefined) return undefined
  if (extension.version !== VERSION || !isRecord(session)) {
    throw RequestError.invalidParams(undefined, 'invalid AgentArts managed session extension')
  }
  const { id, workspaceRoot } = session
  if (typeof id !== 'string' || !SESSION_ID.test(id)) {
    throw RequestError.invalidParams(undefined, 'invalid AgentArts session id')
  }
  if (workspaceRoot !== undefined && (typeof workspaceRoot !== 'string' || !isAbsolute(workspaceRoot))) {
    throw RequestError.invalidParams({ code: 'invalid_project_dir' }, 'invalid workspace directory')
  }
  return {
    sessionId: brandString<SessionId>(id),
    workspaceRoot: workspaceRoot ?? params.cwd,
    ...(workspaceRoot === undefined ? {} : { requestedCwd: params.cwd }),
    mcpServers: params.mcpServers,
  }
}

/**
 * Encode the capability advertisement that `initialize` returns under `agentCapabilities._meta`.
 * @returns the `_meta` object carrying the extension's version and capability list.
 */
export function managedSessionCapabilities(): Meta {
  return { [EXTENSION]: { version: VERSION, capabilities: [CAPABILITY] } }
}

/**
 * Encode the `_meta` of a `session/new` response that opened a managed session.
 * @param cwd - the session's resolved workspace directory.
 * @param reused - whether an existing session was resumed instead of created.
 * @returns the extension's version and the opened session's directory and reuse state.
 */
export function managedSessionMeta(cwd: string, reused: boolean): Meta {
  return { [EXTENSION]: { version: VERSION, session: { cwd, reused } } }
}
