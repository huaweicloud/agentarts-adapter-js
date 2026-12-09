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
    getResourceStsToken(options: {
      providerName: string;
      workloadAccessToken: string;
      agencySessionName?: string;
    }): Promise<{
      accessKeyId?: string;
      secretAccessKey?: string;
      securityToken?: string;
      expiration?: string;
    }>;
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
  /** Resolves a credential-provider name to delegated (STS) credentials. */
  resolveStsCredentials(
    providerName: string,
    workloadAccessToken: string,
    signal: AbortSignal,
    agencySessionName?: string,
  ): Promise<StsCredentials>;
}

/** Delegated credentials: an access key, its secret and the delegation session token. */
export interface StsCredentials {
  readonly accessKey: string;
  readonly secretKey: string;
  readonly securityToken?: string;
  /** When the delegation expires, as reported by the identity service. */
  readonly expiration?: string;
}

/** API keys and headers resolved from the platform credential service. */
export interface ResolvedCredentials {
  readonly modelApiKey?: string;
  readonly memoryApiKey?: string;
  readonly knowledgeBaseSts?: StsCredentials;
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

  async resolveStsCredentials(
    providerName: string,
    workloadAccessToken: string,
    signal: AbortSignal,
    agencySessionName?: string,
  ): Promise<StsCredentials> {
    signal.throwIfAborted();
    this.sdkPromise ??= this.loadSdk(SDK_SPECIFIER) as Promise<SdkIdentitySurface>;
    const sdk = await this.sdkPromise;
    signal.throwIfAborted();
    const client = new sdk.IdentityClient(this.region, null);
    const credentials = await client.getResourceStsToken({
      providerName,
      workloadAccessToken,
      ...(agencySessionName === undefined ? {} : { agencySessionName }),
    });
    signal.throwIfAborted();
    const accessKey = credentials?.accessKeyId;
    const secretKey = credentials?.secretAccessKey;
    if (typeof accessKey !== 'string' || accessKey.trim() === '') {
      throw new Error('Agent Identity did not return a delegated access key');
    }
    if (typeof secretKey !== 'string' || secretKey.trim() === '') {
      throw new Error('Agent Identity did not return a delegated secret key');
    }
    const securityToken = credentials?.securityToken;
    return {
      accessKey: accessKey.trim(),
      secretKey: secretKey.trim(),
      ...(typeof securityToken === 'string' && securityToken.trim() !== ''
        ? { securityToken: securityToken.trim() }
        : {}),
      ...(typeof credentials?.expiration === 'string' ? { expiration: credentials.expiration } : {}),
    };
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

  async resolveStsCredentials(providerName: string): Promise<StsCredentials> {
    const normalized = providerName.replace(/[^A-Za-z0-9_]/g, '_').toUpperCase();
    const accessKey = this.env[`AGENTRUN_CREDENTIAL_${normalized}_AK`];
    const secretKey = this.env[`AGENTRUN_CREDENTIAL_${normalized}_SK`];
    if (!accessKey || !secretKey) {
      throw new Error(`static credential provider has no delegated credentials for ${providerName}`);
    }
    const securityToken = this.env[`AGENTRUN_CREDENTIAL_${normalized}_TOKEN`];
    return {
      accessKey,
      secretKey,
      ...(securityToken ? { securityToken } : {}),
    };
  }
}

function modelProviderName(config: AdapterConfig): string | undefined {
  return config.model.apiKey === undefined ? config.model.credentialProviderName : undefined;
}

function memoryProviderName(config: AdapterConfig): string | undefined {
  return config.memory?.apiKey === undefined ? config.memory?.credentialProviderName : undefined;
}

/**
 * The credential provider the platform delegates the knowledge base access to.
 *
 * The platform's `knowledge_config` does not name one today, so the
 * deployment supplies it (environment, or a `credential_provider_name` on the
 * knowledge base entry).
 */
function knowledgeBaseProviderName(config: AdapterConfig): string | undefined {
  return config.knowledgeBases.find(kb => kb.credentialProviderName !== undefined)
    ?.credentialProviderName;
}

/** The IAM agency session to assume for the knowledge base delegation. */
function knowledgeBaseAgencySession(config: AdapterConfig): string | undefined {
  return config.knowledgeBases.find(kb => kb.agencySessionName !== undefined)?.agencySessionName;
}

function mcpProviderName(mcp: AdapterConfig['mcps'][number]): string | undefined {
  return Object.keys(mcp.headers).length === 0 ? mcp.credentialProviderName : undefined;
}

export function needsDeploymentCredentials(config: AdapterConfig): boolean {
  return modelProviderName(config) !== undefined || memoryProviderName(config) !== undefined ||
    knowledgeBaseProviderName(config) !== undefined ||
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
 * Resolve the API keys the child process needs, only when the platform did not
 * already supply them inline. Model and each MCP gateway resolve independently.
 */
export async function resolveCredentials(
  config: AdapterConfig,
  provider: CredentialProvider,
  workloadAccessToken: string,
  signal: AbortSignal,
): Promise<ResolvedCredentials> {
  const resolveApiKey = (providerName: string) => {
    signal.throwIfAborted();
    return provider.resolveApiKey(providerName, workloadAccessToken, signal);
  };
  let modelApiKey = config.model.apiKey;
  const modelProvider = modelProviderName(config);
  if (modelProvider !== undefined) {
    modelApiKey = await resolveApiKey(modelProvider);
  }

  let memoryApiKey = config.memory?.apiKey;
  const memoryProvider = memoryProviderName(config);
  if (memoryProvider !== undefined) {
    memoryApiKey = await resolveApiKey(memoryProvider);
  }

  let knowledgeBaseSts: StsCredentials | undefined;
  const knowledgeBaseProvider = knowledgeBaseProviderName(config);
  if (knowledgeBaseProvider !== undefined) {
    signal.throwIfAborted();
    knowledgeBaseSts = await provider.resolveStsCredentials(
      knowledgeBaseProvider,
      workloadAccessToken,
      signal,
      knowledgeBaseAgencySession(config),
    );
  }

  const mcpHeaders: Record<string, Readonly<Record<string, string>>> = {};
  for (const mcp of config.mcps) {
    const headers = { ...mcp.headers };
    const mcpProvider = mcpProviderName(mcp);
    if (mcpProvider !== undefined) {
      const apiKey = await resolveApiKey(mcpProvider);
      headers[mcp.authParamName] = `Bearer ${apiKey}`;
    }
    mcpHeaders[mcp.serverName] = headers;
  }
  return {
    ...(modelApiKey === undefined ? {} : { modelApiKey }),
    ...(memoryApiKey === undefined ? {} : { memoryApiKey }),
    ...(knowledgeBaseSts === undefined ? {} : { knowledgeBaseSts }),
    mcpHeaders,
  };
}
