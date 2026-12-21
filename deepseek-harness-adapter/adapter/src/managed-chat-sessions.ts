import { protocolFingerprint, type ExecutionPrincipal } from '@huaweicloud/agentarts-sdk/sdk/runtime'

const SCOPE = 'managed-chat-sessions'

export function managedChatSessionKey(principal: ExecutionPrincipal, sessionId: string, userId?: string) {
    // Keep the legacy key when no gateway user is supplied. A supplied user id
    // becomes part of the durable binding so a reused external session id can
    // never resume another user's DSH transcript or memory capture context.
    const scope = [SCOPE, principal.tenantId, principal.subject, sessionId]
    if (userId) scope.push(userId)
    return protocolFingerprint(scope)
}
