import { createCredential } from '@huaweicloud/agentarts-sdk/sdk/utils/metadata'
import { signRequest } from '@huaweicloud/agentarts-sdk/sdk/utils/signer'
import { resolveRegion, waitForCredentialSetup } from './credential.js'
import type { MemorySettings } from './types.js'

/** Minimal credential surface the control-plane SDK-HMAC-SHA256 signer reads. */
export interface SigningCredential {
    ak?: string
    sk?: string
    securityToken?: string
    // The SDK's AKSKSigner reads through the getter methods, not the fields.
    getAk?: () => string | undefined
    getSk?: () => string | undefined
    getSecurityToken?: () => string | undefined
}

const DEFAULT_TIMEOUT_MS = 15_000

function controlPlaneEndpoint(region: string): string {
    return `https://agentarts.${region}.myhuaweicloud.com`
}

/** Failure of one project control-plane call. `statusCode=0` means no HTTP response. */
export class ProjectError extends Error {
    readonly statusCode: number
    readonly errorCode: string

    constructor(statusCode: number, errorCode: string, message: string) {
        super(message)
        this.name = 'ProjectError'
        this.statusCode = statusCode
        this.errorCode = errorCode
    }

    /** True when the platform answered "project not found / not in this tenant". */
    get notFound(): boolean {
        return this.statusCode === 404
    }
}

export interface ProjectClientOptions {
    /** Region for the credential scope and the control-plane host. */
    region?: string
    /** Control-plane base URL override (defaults to the region control plane). */
    endpoint?: string
    timeoutMs?: number
    credentialFactory?: () => Promise<SigningCredential>
    fetch?: typeof fetch
}

/**
 * Minimal IAM (SDK-HMAC-SHA256) control-plane client for the project detail
 * calls (`ShowCoreAgentProject`, `ShowCoreSpace`, `ShowCoreKnowledgeBase`).
 */
export class ProjectClient {
    readonly region: string
    readonly baseUrl: string
    private readonly timeoutMs: number
    private readonly credentialFactory: () => Promise<SigningCredential>
    private readonly fetchImpl: typeof fetch

    constructor(options: ProjectClientOptions = {}) {
        this.region = options.region ?? resolveRegion()
        this.baseUrl = (options.endpoint ?? controlPlaneEndpoint(this.region)).replace(/\/+$/, '')
        this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
        this.credentialFactory = options.credentialFactory ?? (() => createCredential())
        this.fetchImpl = options.fetch ?? fetch
    }

    async get<T>(path: string, signal: AbortSignal): Promise<T> {
        const timeout = AbortSignal.timeout(this.timeoutMs)
        const combined = AbortSignal.any([signal, timeout])
        const url = `${this.baseUrl}${path}`

        try {
            combined.throwIfAborted()
            const credentials = await waitForCredentialSetup(this.credentialFactory(), combined)
            combined.throwIfAborted()
            if (!credentials?.ak || !credentials?.sk) {
                throw new ProjectError(
                    0,
                    'credentials',
                    'AgentArts IAM signing credentials are unavailable',
                )
            }

            const headers: Record<string, string> = { 'content-type': 'application/json' }
            await waitForCredentialSetup(signRequest(
                'GET',
                url,
                headers,
                null,
                undefined,
                credentials as unknown as Parameters<typeof signRequest>[5],
            ), combined)

            const response = await this.fetchImpl(url, { method: 'GET', headers, signal: combined })
            const text = await response.text()
            let payload: unknown = null
            if (text) {
                try {
                    payload = JSON.parse(text)
                } catch {
                    payload = text
                }
            }
            if (!response.ok) {
                const record =
                    payload !== null && typeof payload === 'object' && !Array.isArray(payload)
                        ? (payload as Record<string, unknown>)
                        : {}
                const errorCode =
                    typeof record['error_code'] === 'string' ? record['error_code'] : 'UNKNOWN_ERROR'
                const errorMsg =
                    typeof record['error_msg'] === 'string'
                        ? record['error_msg']
                        : `HTTP ${response.status}`
                throw new ProjectError(response.status, errorCode, errorMsg)
            }
            if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
                throw new ProjectError(response.status, 'protocol', 'project control-plane returned an invalid success response')
            }
            return payload as T
        } catch (error) {
            if (error instanceof ProjectError) throw error
            // The caller's cancellation reason always wins over deadline/network failures.
            if (signal.aborted) throw signal.reason
            if (timeout.aborted) {
                throw new ProjectError(
                    0,
                    'timeout',
                    `project control-plane call exceeded ${this.timeoutMs}ms`,
                )
            }
            if (error instanceof TypeError) {
                throw new ProjectError(
                    0,
                    'network',
                    `project control-plane call failed: ${error.message}`,
                )
            }
            throw error
        }
    }

    showAgentProject(projectId: string, signal: AbortSignal): Promise<AgentProject> {
        return this.get<AgentProject>(`/v1/core/agent-projects/${encodeURIComponent(projectId)}`, signal)
    }

    showCoreSpace(spaceId: string, signal: AbortSignal): Promise<CoreSpace> {
        return this.get<CoreSpace>(`/v1/core/spaces/${encodeURIComponent(spaceId)}`, signal)
    }

    showKnowledgeBase(knowledgeBaseId: string, signal: AbortSignal): Promise<CoreKnowledgeBase> {
        return this.get<CoreKnowledgeBase>(
            `/v1/core/knowledge-bases/${encodeURIComponent(knowledgeBaseId)}`,
            signal,
        )
    }
}

export interface AgentProject {
    project_id?: string
    memory_ids?: string[]
    knowledge_base_ids?: string[]
}

export interface CoreAccess {
    domain_name?: string
    ip?: string
}

export interface CoreSpace {
    id: string
    name?: string
    private_access?: CoreAccess
    public_access?: CoreAccess
    auth_type?: string
}

export interface CoreKnowledgeBase {
    id: string
    name?: string
    private_access?: CoreAccess
    public_access?: CoreAccess
}

/** One knowledge base as the dsh-agentarts-knowledge-base plugin parses it. */
export interface KnowledgeBaseEntry {
    id: string
    name: string
    auth_type: 'IAM'
    endpoint: string
}

/** Everything a project contributes to the child environment. */
export interface ProjectScoping {
    memory?: MemorySettings
    knowledgeBases: KnowledgeBaseEntry[]
}

function memoryFromSpace(space: CoreSpace, fallbackSpaceId: string): MemorySettings {
    const authType = typeof space.auth_type === 'string' ? space.auth_type.trim().toLowerCase() : ''
    if (authType !== 'iam') {
        throw new ProjectError(502, 'unsupported_memory_auth',
            `Project memory space "${fallbackSpaceId}" uses unsupported auth type "${authType || 'unknown'}"; only iam is supported`)
    }
    const endpoint = firstNonEmpty(space.private_access?.domain_name, space.public_access?.domain_name)
    if (!endpoint) {
        throw new ProjectError(502, 'protocol', `Project memory space "${fallbackSpaceId}" has no usable endpoint`)
    }
    const spaceId = typeof space.id === 'string' && space.id !== '' ? space.id : fallbackSpaceId
    return {
        spaceId,
        ...(typeof space.name === 'string' && space.name !== '' ? { name: space.name } : {}),
        endpoint,
        authType,
    }
}

function knowledgeFromDetail(kb: CoreKnowledgeBase, fallbackId: string): KnowledgeBaseEntry {
    const id = typeof kb.id === 'string' && kb.id !== '' ? kb.id : fallbackId
    const name = typeof kb.name === 'string' && kb.name !== '' ? kb.name : id
    const endpoint = firstNonEmpty(kb.private_access?.domain_name, kb.public_access?.domain_name)
    if (!endpoint) {
        throw new ProjectError(502, 'protocol', `Project knowledge base "${fallbackId}" has no usable endpoint`)
    }
    return { id, name, auth_type: 'IAM', endpoint }
}

function boundIds(value: unknown, field: string, maximum?: number): string[] {
    if (value === undefined) return []
    if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || id.trim() === '')) {
        throw new ProjectError(502, 'protocol', `Project response field ${field} must be an array of resource ids`)
    }
    if (maximum !== undefined && value.length > maximum) {
        throw new ProjectError(502, 'protocol', `Project response field ${field} has too many entries`)
    }
    return value.map(id => id.trim())
}

/**
 * Resolve a project's memory space and knowledge bases from its bound ids.
 * One `ShowCoreAgentProject` call feeds both; `ShowCoreSpace` resolves the single
 * memory space and `ShowCoreKnowledgeBase` resolves each knowledge base.
 */
export async function resolveProjectScoping(
    client: ProjectClient,
    projectId: string,
    signal: AbortSignal,
): Promise<ProjectScoping> {
    const project = await client.showAgentProject(projectId, signal)
    const memoryIds = boundIds(project.memory_ids, 'memory_ids', 1)
    const knowledgeBaseIds = boundIds(project.knowledge_base_ids, 'knowledge_base_ids')

    const spaceId = memoryIds[0]
    const memoryPromise =
        spaceId === undefined
            ? Promise.resolve(undefined)
            : client.showCoreSpace(spaceId, signal).then(space => memoryFromSpace(space, spaceId))

    const knowledgePromise = Promise.all(
        knowledgeBaseIds.map(id =>
            client.showKnowledgeBase(id, signal).then(kb => knowledgeFromDetail(kb, id)),
        ),
    )

    const [memory, knowledgeBases] = await Promise.all([memoryPromise, knowledgePromise])
    return { memory, knowledgeBases }
}

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
    for (const value of values) {
        if (typeof value === 'string' && value.trim() !== '') return value.trim()
    }
    return undefined
}
