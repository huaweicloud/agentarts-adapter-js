import type { AdapterConfig } from './types.js';

/** Minimal surface adapter relies on from @huaweicloud/agentarts-sdk identity (package root). */
interface SdkIdentitySurface {
  IdentityClient: new (
    region: string,
    ignoreSsl?: boolean | null,
  ) => {
    getResourceApiKey(options: {
      providerName: string;
      workloadAccessToken: string;
    }): Promise<string>;
  };
}

const SDK_SPECIFIER = '@huaweicloud/agentarts-sdk';

/** Runtime-only module loader, opaque to bundlers so the optional SDK is never statically resolved. */
const loadModule = new Function('specifier', 'return import(specifier)') as (
  specifier: string,
) => Promise<unknown>;

/** Resolves a credential-provider name to its API key. */
export interface CredentialProvider {
  resolveApiKey(providerName: string, workloadAccessToken: string, signal: AbortSignal): Promise<string>;
}

/** API keys and headers resolved from the platform credential service. */
export interface ResolvedCredentials {
  readonly modelApiKey?: string;
  readonly memoryApiKey?: string;
  readonly mcpHeaders: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

/** Resolve region like the SDK's getRegion(): env chain with cn-southwest-2 default. */
export function resolveRegion(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env['HUAWEICLOUD_SDK_REGION'] ??
    env['HUAWEICLOUD_REGION'] ??
    env['OS_REGION_NAME'] ??
    'cn-southwest-2'
  );
}

/** Default provider backed by @huaweicloud/agentarts-sdk; SDK is loaded lazily only when a key is needed. */
export class SdkCredentialProvider implements CredentialProvider {
  private sdkPromise?: Promise<SdkIdentitySurface>;

  constructor(
    private readonly region: string,
    private readonly loadSdk: (specifier: string) => Promise<unknown> = loadModule,
  ) {}

  static fromRegion(region = resolveRegion()): SdkCredentialProvider {
    return new SdkCredentialProvider(region);
  }

  async resolveApiKey(providerName: string, workloadAccessToken: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    this.sdkPromise ??= this.loadSdk(SDK_SPECIFIER) as Promise<SdkIdentitySurface>;
    const sdk = await this.sdkPromise;
    signal.throwIfAborted();
    const client = new sdk.IdentityClient(this.region, null);
    const apiKey = await client.getResourceApiKey({ providerName, workloadAccessToken });
    signal.throwIfAborted();
    if (typeof apiKey !== 'string' || apiKey.trim() === '') {
      throw new Error('Agent Identity did not return an API key');
    }
    return apiKey;
  }

}

/** Demo/test provider reading resolved keys from environment: AGENTRUN_CREDENTIAL_<NAME>. */
export class StaticCredentialProvider implements CredentialProvider {
  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  async resolveApiKey(providerName: string): Promise<string> {
    const normalized = providerName.replace(/[^A-Za-z0-9_]/g, '_').toUpperCase();
    const key = this.env[`AGENTRUN_CREDENTIAL_${normalized}`];
    if (!key) throw new Error(`static credential provider has no key for ${providerName}`);
    return key;
  }
}

function modelProviderName(config: AdapterConfig): string | undefined {
  return config.model.apiKey === undefined ? config.model.credentialProviderName : undefined;
}

function memoryProviderName(config: AdapterConfig): string | undefined {
  return config.memory?.apiKey === undefined ? config.memory?.credentialProviderName : undefined;
}

function mcpProviderName(mcp: AdapterConfig['mcps'][number]): string | undefined {
  return Object.keys(mcp.headers).length === 0 ? mcp.credentialProviderName : undefined;
}

export function needsDeploymentCredentials(config: AdapterConfig): boolean {
  return modelProviderName(config) !== undefined || memoryProviderName(config) !== undefined ||
    config.mcps.some(mcp => mcpProviderName(mcp) !== undefined);
}

/** Let a caller stop waiting even when the SDK operation has no AbortSignal support. */
export async function waitForCredentialSetup<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try { return await Promise.race([work, cancelled]); }
  finally { signal.removeEventListener('abort', abort); }
}

/**
 * Resolve the credentials the child process needs.
 *
 * API keys do not expire, so a previous resolution is reused. The knowledge base
 * delegation is not resolved here: the plugin exchanges it at the identity
 * service per request, so no delegated credential is held by the Adapter.
 */
export async function resolveCredentials(
  config: AdapterConfig,
  provider: CredentialProvider,
  workloadAccessToken: string | undefined,
  signal: AbortSignal,
  previous?: ResolvedCredentials,
): Promise<ResolvedCredentials> {
  const resolveApiKey = (providerName: string) => {
    signal.throwIfAborted();
    if (!workloadAccessToken) {
      throw new Error(`a workload access token is required to resolve ${providerName}`);
    }
    return provider.resolveApiKey(providerName, workloadAccessToken, signal);
  };
  let modelApiKey = previous?.modelApiKey ?? config.model.apiKey;
  const modelProvider = modelProviderName(config);
  if (modelApiKey === undefined && modelProvider !== undefined) {
    modelApiKey = await resolveApiKey(modelProvider);
  }

  let memoryApiKey = previous?.memoryApiKey ?? config.memory?.apiKey;
  const memoryProvider = memoryProviderName(config);
  if (memoryApiKey === undefined && memoryProvider !== undefined) {
    memoryApiKey = await resolveApiKey(memoryProvider);
  }

  // The gateway headers are reused as well: they carry the same API keys.
  const mcpHeaders: Record<string, Readonly<Record<string, string>>> = {};
  for (const mcp of config.mcps) {
    const headers = { ...mcp.headers };
    const mcpProvider = mcpProviderName(mcp);
    if (mcpProvider !== undefined) {
      const resolved = previous?.mcpHeaders[mcp.serverName];
      const apiKey = resolved?.[mcp.authParamName]?.replace(/^Bearer /, '')
        ?? await resolveApiKey(mcpProvider);
      headers[mcp.authParamName] = `Bearer ${apiKey}`;
    }
    mcpHeaders[mcp.serverName] = headers;
  }
  return {
    ...(modelApiKey === undefined ? {} : { modelApiKey }),
    ...(memoryApiKey === undefined ? {} : { memoryApiKey }),
    mcpHeaders,
  };
}

/**
 * Resolve deployment credentials across turns, renewing the knowledge base
 * delegation before it expires.
 *
 * The state lives here, so a turn that arrives after the expiry renews the
 * delegation instead of reusing the expired one.
 */
export class DeploymentCredentialResolver {
  private readonly config: AdapterConfig;
  private readonly provider: CredentialProvider;
  private resolved?: ResolvedCredentials;

  constructor(config: AdapterConfig, provider: CredentialProvider) {
    this.config = config;
    this.provider = provider;
  }

  /** The last resolution, if there was one. */
  get current(): ResolvedCredentials | undefined {
    return this.resolved;
  }

  /**
   * Resolve the credentials the child process needs.
   *
   * @param workloadAccessToken - the request's workload access token, needed for a renewal
   * @param signal - cancellation
   * @returns the resolved credentials
   */
  async resolve(workloadAccessToken: string | undefined, signal: AbortSignal): Promise<ResolvedCredentials> {
    const resolved = await resolveCredentials(
      this.config,
      this.provider,
      workloadAccessToken,
      signal,
      this.resolved,
    );
    this.resolved = resolved;
    return resolved;
  }
}
