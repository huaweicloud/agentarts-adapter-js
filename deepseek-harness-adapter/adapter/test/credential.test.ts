import { describe, expect, it, vi } from 'vitest';

import { loadAdapterConfig } from '../src/config.js';
import {
  resolveCredentials,
  resolveRegion,
  SdkCredentialProvider,
  StaticCredentialProvider,
  type CredentialProvider,
} from '../src/credential.js';

class FakeProvider implements CredentialProvider {
  readonly calls: string[] = [];
  readonly stsCalls: Array<{ provider: string; agencySessionName?: string }> = [];

  constructor(private readonly prefix = 'key-for-') {}

  async resolveApiKey(providerName: string): Promise<string> {
    this.calls.push(providerName);
    return `${this.prefix}${providerName}`;
  }

  async resolveStsCredentials(
    providerName: string,
    _workloadAccessToken: string,
    _signal: AbortSignal,
    agencySessionName?: string,
  ) {
    this.stsCalls.push({ provider: providerName, agencySessionName });
    return {
      accessKey: `ak-for-${providerName}`,
      secretKey: `sk-for-${providerName}`,
      securityToken: `token-for-${providerName}`,
    };
  }
}

function configWith(metadata: Record<string, unknown>) {
  return loadAdapterConfig({
    env: {},
    argv: { metadata: JSON.stringify({ agent_metadata: metadata }) },
  });
}

describe('resolveCredentials', () => {
  it('resolves model and MCP api keys from credential_provider_name', async () => {
    const config = configWith({
      model_config: { name: 'm', credential_provider_name: 'model-provider' },
      mcp_config: [
        {
          id: 'gw',
          endpoint: 'https://mcp.example/mcp',
          protocol_type: 'mcp',
          credential_provider_name: 'mcp-provider',
        },
      ],
    });
    const provider = new FakeProvider();
    const credentials = await resolveCredentials(config, provider, 'request-wat', new AbortController().signal);
    expect(credentials.modelApiKey).toBe('key-for-model-provider');
    expect(credentials.mcpHeaders['gw']).toEqual({ Authorization: 'Bearer key-for-mcp-provider' });
    expect(provider.calls).toEqual(['model-provider', 'mcp-provider']);
  });

  it('keeps inline api keys and only resolves the missing gateway header', async () => {
    const config = configWith({
      model_config: { name: 'm', api_key: 'inline-model-key' },
      mcp_config: [
        {
          id: 'gw',
          endpoint: 'https://mcp.example/mcp',
          protocol_type: 'mcp',
          credential_provider_name: 'mcp-provider',
        },
      ],
    });
    const provider = new FakeProvider();
    const credentials = await resolveCredentials(config, provider, 'request-wat', new AbortController().signal);
    expect(credentials.modelApiKey).toBe('inline-model-key');
    expect(credentials.mcpHeaders['gw']).toEqual({ Authorization: 'Bearer key-for-mcp-provider' });
    expect(provider.calls).toEqual(['mcp-provider']);
  });

  it('resolves a missing memory key through its credential provider', async () => {
    const config = configWith({
      model_config: { name: 'm', api_key: 'inline' },
      memory_config: { id: 'space-1', credential_provider_name: 'memory-provider' },
    });
    const provider = new FakeProvider();
    const credentials = await resolveCredentials(config, provider, 'request-wat', new AbortController().signal);
    expect(credentials.memoryApiKey).toBe('key-for-memory-provider');
    expect(provider.calls).toEqual(['memory-provider']);
  });

  it('resolves no provider calls when everything is inline or absent', async () => {
    const config = configWith({
      model_config: { name: 'm', api_key: 'inline' },
      memory_config: { id: 'space-1', api_key: 'inline-memory' },
    });
    const provider = new FakeProvider();
    const credentials = await resolveCredentials(config, provider, 'request-wat', new AbortController().signal);
    expect(credentials.modelApiKey).toBe('inline');
    expect(credentials.memoryApiKey).toBe('inline-memory');
    expect(credentials.mcpHeaders).toEqual({});
    expect(provider.calls).toEqual([]);
  });

  it('exchanges the knowledge base delegation for STS credentials', async () => {
    const config = configWith({
      model_config: { name: 'm', api_key: 'inline' },
      knowledge_config: [{ id: 'kb-1', credential_provider_name: 'kb-provider' }],
    });
    const provider = new FakeProvider();
    const credentials = await resolveCredentials(config, provider, 'request-wat', new AbortController().signal);
    expect(credentials.knowledgeBaseSts).toEqual({
      accessKey: 'ak-for-kb-provider',
      secretKey: 'sk-for-kb-provider',
      securityToken: 'token-for-kb-provider',
    });
    expect(provider.stsCalls).toEqual([{ provider: 'kb-provider', agencySessionName: undefined }]);
  });

  it('passes the named agency session to the delegation exchange', async () => {
    const config = configWith({
      model_config: { name: 'm', api_key: 'inline' },
      knowledge_config: [{
        id: 'kb-1',
        credential_provider_name: 'kb-provider',
        agency_session_name: 'agency-1',
      }],
    });
    const provider = new FakeProvider();
    await resolveCredentials(config, provider, 'request-wat', new AbortController().signal);
    expect(provider.stsCalls).toEqual([{ provider: 'kb-provider', agencySessionName: 'agency-1' }]);
  });

  it('does not exchange a delegation when the knowledge base names no provider', async () => {
    const config = configWith({
      model_config: { name: 'm', api_key: 'inline' },
      knowledge_config: [{ id: 'kb-1' }],
    });
    const provider = new FakeProvider();
    const credentials = await resolveCredentials(config, provider, 'request-wat', new AbortController().signal);
    expect(credentials.knowledgeBaseSts).toBeUndefined();
    expect(provider.stsCalls).toEqual([]);
  });
});

describe('providers', () => {
  it('StaticCredentialProvider reads AGENTRUN_CREDENTIAL_<NAME>', async () => {
    const provider = new StaticCredentialProvider({
      AGENTRUN_CREDENTIAL_MY_PROVIDER: 'static-key',
    });
    await expect(provider.resolveApiKey('my-provider')).resolves.toBe('static-key');
  });

  it('SdkCredentialProvider loads the SDK lazily only when resolving a key', async () => {
    const getResourceApiKey = vi.fn().mockResolvedValue('model-key');
    const loadSdk = vi.fn(async () => ({ IdentityClient: class { getResourceApiKey = getResourceApiKey; } }));
    const provider = new SdkCredentialProvider('cn-southwest-2', loadSdk);
    expect(loadSdk).not.toHaveBeenCalled();
    await expect(provider.resolveApiKey('model-provider', 'request-wat', new AbortController().signal))
      .resolves.toBe('model-key');
    expect(loadSdk.mock.calls).toEqual([['@huaweicloud/agentarts-sdk']]);
    expect(getResourceApiKey).toHaveBeenCalledWith({ providerName: 'model-provider', workloadAccessToken: 'request-wat' });
  });

  it('resolveRegion follows env chain with cn-southwest-2 default', () => {
    expect(resolveRegion({})).toBe('cn-southwest-2');
    expect(resolveRegion({ HUAWEICLOUD_REGION: 'cn-north-4' })).toBe('cn-north-4');
    expect(
      resolveRegion({ HUAWEICLOUD_SDK_REGION: 'ap-southeast-4', HUAWEICLOUD_REGION: 'cn-north-4' }),
    ).toBe('ap-southeast-4');
  });
});
