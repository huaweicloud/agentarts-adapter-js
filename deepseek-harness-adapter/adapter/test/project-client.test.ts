import { describe, expect, it, vi } from 'vitest';

import { applyMonitoringContext, applyProjectKnowledgeBases, applyProjectMemory, MEMORY_AUTH_TYPE_ENV } from '../src/config.js';
import { ProjectClient, ProjectError, resolveProjectScoping } from '../src/project-client.js';

/** The SDK's AKSKSigner reads the key pair through getters, not the fields. */
function credential(ak = 'AK', sk = 'SK', securityToken?: string) {
  return {
    ak,
    sk,
    securityToken,
    getAk: () => ak,
    getSk: () => sk,
    getSecurityToken: () => securityToken,
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('ProjectClient', () => {
  it('signs a GET with SDK-HMAC-SHA256', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> });
      return jsonResponse(200, { project_id: 'p1', memory_ids: ['space-1'], knowledge_base_ids: [] });
    }) as typeof fetch;

    const client = new ProjectClient({
      region: 'cn-north-4',
      endpoint: 'https://agentarts.example',
      credentialFactory: async () => credential('AK', 'SK', 'TOKEN'),
      fetch: fetchImpl,
    });
    await client.showAgentProject('p1', new AbortController().signal);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://agentarts.example/v1/core/agent-projects/p1');
    const headers = calls[0]!.headers;
    expect(headers['Authorization']).toMatch(/^SDK-HMAC-SHA256 Access=AK,/);
    expect(headers['X-Security-Token']).toBe('TOKEN');
  });

  it('maps a 404 into a notFound ProjectError', async () => {
    const client = new ProjectClient({
      region: 'cn-north-4',
      endpoint: 'https://agentarts.example',
      credentialFactory: async () => credential(),
      fetch: (async () =>
        jsonResponse(404, { error_code: 'AgentArts.03010001', error_msg: '项目不存在' })) as typeof fetch,
    });

    const error = await client.showAgentProject('missing', new AbortController().signal).then(
      () => null,
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(ProjectError);
    expect((error as ProjectError).notFound).toBe(true);
    expect((error as ProjectError).statusCode).toBe(404);
    expect((error as ProjectError).errorCode).toBe('AgentArts.03010001');
  });

  it('falls back to the region control plane when no endpoint is given', () => {
    const client = new ProjectClient({ region: 'cn-north-4' });
    expect(client.baseUrl).toBe('https://agentarts.cn-north-4.myhuaweicloud.com');
  });

  it.each([
    ['non-JSON text', new Response('not-json', { status: 200 })],
    ['an array', jsonResponse(200, [])],
  ])('rejects %s as an invalid success response', async (_label, response) => {
    const client = new ProjectClient({
      region: 'cn-north-4', endpoint: 'https://agentarts.example',
      credentialFactory: async () => credential(), fetch: (async () => response) as typeof fetch,
    });
    await expect(client.showAgentProject('p1', new AbortController().signal))
      .rejects.toMatchObject({ name: 'ProjectError', errorCode: 'protocol' });
  });

  it.each(['success', 'failure'] as const)('honours the timeout during slow credential %s', async outcome => {
    const fetchImpl = vi.fn();
    const started = Date.now();
    const client = new ProjectClient({
      region: 'cn-north-4', endpoint: 'https://agentarts.example', timeoutMs: 30,
      credentialFactory: () => new Promise((resolve, reject) => setTimeout(() => {
        if (outcome === 'success') resolve(credential())
        else reject(new Error('late credential failure'))
      }, 200)),
      fetch: fetchImpl as typeof fetch,
    });
    await expect(client.showAgentProject('p1', new AbortController().signal))
      .rejects.toMatchObject({ errorCode: 'timeout' });
    expect(Date.now() - started).toBeLessThan(180);
    expect(fetchImpl).not.toHaveBeenCalled();
    // Let the late SDK result settle as well; it must not become unhandled.
    await new Promise(resolve => setTimeout(resolve, 220));
  });
});

describe('resolveProjectScoping', () => {
  it('resolves both the memory space and the knowledge bases', async () => {
    const client = {
      showAgentProject: async () => ({
        project_id: 'p1',
        memory_ids: ['space-1'],
        knowledge_base_ids: ['kb-1', 'kb-2'],
      }),
      showCoreSpace: async () => ({
        id: 'space-1',
        name: 'Project memory',
        private_access: { domain_name: 'memory-private.example.com' },
        public_access: { domain_name: 'memory-public.example.com' },
        auth_type: 'iam',
      }),
      showKnowledgeBase: async (id: string) =>
        id === 'kb-1'
          ? { id: 'kb-1', name: '手册', public_access: { domain_name: 'kb-1.example.com' } }
          : { id: 'kb-2', name: '发票', public_access: { domain_name: 'kb-2.example.com' } },
    } as unknown as ProjectClient;

    const scoping = await resolveProjectScoping(client, 'p1', new AbortController().signal);
    expect(scoping.memory).toEqual({
      spaceId: 'space-1',
      name: 'Project memory',
      endpoint: 'memory-private.example.com',
      authType: 'iam',
    });
    expect(scoping.knowledgeBases).toEqual([
      { id: 'kb-1', name: '手册', auth_type: 'IAM', endpoint: 'kb-1.example.com' },
      { id: 'kb-2', name: '发票', auth_type: 'IAM', endpoint: 'kb-2.example.com' },
    ]);
  });

  it('returns an empty scoping when the project has no bound resources', async () => {
    const client = {
      showAgentProject: async () => ({ project_id: 'p1', memory_ids: [], knowledge_base_ids: [] }),
      showCoreSpace: async () => ({ id: 'space-1' }),
      showKnowledgeBase: async () => ({ id: 'kb-1' }),
    } as unknown as ProjectClient;

    await expect(
      resolveProjectScoping(client, 'p1', new AbortController().signal),
    ).resolves.toEqual({ memory: undefined, knowledgeBases: [] });
  });

  it('fails the whole resolution when project memory is not IAM', async () => {
    const client = {
      showAgentProject: async () => ({ project_id: 'p1', memory_ids: ['space-1'], knowledge_base_ids: [] }),
      showCoreSpace: async () => ({
        id: 'space-1', auth_type: 'api_key', public_access: { domain_name: 'memory.example.com' },
      }),
    } as unknown as ProjectClient;
    await expect(resolveProjectScoping(client, 'p1', new AbortController().signal))
      .rejects.toMatchObject({ name: 'ProjectError', errorCode: 'unsupported_memory_auth' });
  });

  it('rejects bound resources without a usable endpoint', async () => {
    const memoryClient = {
      showAgentProject: async () => ({ project_id: 'p1', memory_ids: ['space-1'], knowledge_base_ids: [] }),
      showCoreSpace: async () => ({ id: 'space-1', auth_type: 'iam', public_access: {} }),
    } as unknown as ProjectClient;
    await expect(resolveProjectScoping(memoryClient, 'p1', new AbortController().signal))
      .rejects.toMatchObject({ errorCode: 'protocol' });

    const knowledgeClient = {
      showAgentProject: async () => ({ project_id: 'p1', memory_ids: [], knowledge_base_ids: ['kb-1'] }),
      showKnowledgeBase: async () => ({ id: 'kb-1', name: 'KB' }),
    } as unknown as ProjectClient;
    await expect(resolveProjectScoping(knowledgeClient, 'p1', new AbortController().signal))
      .rejects.toMatchObject({ errorCode: 'protocol' });
  });
});

describe('applyProjectMemory / applyProjectKnowledgeBases', () => {
  it('overlays the IAM project memory and drops the agent api key', () => {
    const env = applyProjectMemory(
      { HUAWEICLOUD_SDK_MEMORY_API_KEY: 'secret', HUAWEICLOUD_SDK_REGION: 'cn-southwest-2' },
      { spaceId: 'space-1', name: 'n', endpoint: 'memory.example.com' },
    );
    expect(env['AGENTARTS_MEMORY_SPACE_ID']).toBe('space-1');
    expect(env['AGENTARTS_MEMORY_DATA_ENDPOINT']).toBe('memory.example.com');
    expect(env[MEMORY_AUTH_TYPE_ENV]).toBe('iam');
    expect(env['HUAWEICLOUD_SDK_MEMORY_API_KEY']).toBeUndefined();
    expect(env['HUAWEICLOUD_SDK_REGION']).toBe('cn-southwest-2');
  });

  it('clears the agent memory when the project has none', () => {
    const env = applyProjectMemory(
      { AGENTARTS_MEMORY_SPACE_ID: 'agent-space', HUAWEICLOUD_SDK_MEMORY_API_KEY: 'secret' },
      undefined,
    );
    expect(env['AGENTARTS_MEMORY_SPACE_ID']).toBeUndefined();
    expect(env['HUAWEICLOUD_SDK_MEMORY_API_KEY']).toBeUndefined();
  });

  it('overlays and clears the knowledge base list', () => {
    const withKbs = applyProjectKnowledgeBases(
      { DSH_KNOWLEDGE_BASE_CONFIG: '[{"id":"agent-kb"}]' },
      [{ id: 'kb-1', name: '手册', auth_type: 'IAM', endpoint: 'kb-1.example.com' }],
    );
    expect(JSON.parse(withKbs['DSH_KNOWLEDGE_BASE_CONFIG']!)).toEqual([
      { id: 'kb-1', name: '手册', auth_type: 'IAM', endpoint: 'kb-1.example.com' },
    ]);

    const withoutKbs = applyProjectKnowledgeBases({ DSH_KNOWLEDGE_BASE_CONFIG: '[{"id":"agent-kb"}]' }, []);
    expect(withoutKbs['DSH_KNOWLEDGE_BASE_CONFIG']).toBeUndefined();
  });
});

describe('applyMonitoringContext', () => {
  it('overlays the request-scoped gateway context', () => {
    const env = applyMonitoringContext({}, {
      projectId: 'p-1', workspaceId: 'w-1', userId: 'u-1', channelId: 'c-1',
    });
    expect(env['AGENTARTS_AGENT_PROJECT_ID']).toBe('p-1');
    expect(env['AGENTARTS_WORKSPACE_ID']).toBe('w-1');
    expect(env['AGENTARTS_USER_ID']).toBe('u-1');
    expect(env['AGENTARTS_CHANNEL_ID']).toBe('c-1');
  });

  it('skips missing values instead of clearing existing ones', () => {
    const env = applyMonitoringContext(
      { AGENTARTS_WORKSPACE_ID: 'w-default' },
      { projectId: 'p-1' },
    );
    expect(env['AGENTARTS_AGENT_PROJECT_ID']).toBe('p-1');
    expect(env['AGENTARTS_WORKSPACE_ID']).toBe('w-default');
    expect(env['AGENTARTS_USER_ID']).toBeUndefined();
    expect(env['AGENTARTS_CHANNEL_ID']).toBeUndefined();
  });
});
