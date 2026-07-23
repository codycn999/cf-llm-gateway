export type JsonObject = Record<string, unknown>;

export type ProviderProtocol = "openai" | "anthropic";

export interface ModelRoute {
  /** Model name exposed to gateway users. */
  alias: string;
  /** Model name sent to the upstream provider. */
  upstream: string;
}

export interface ProviderConfig {
  id: string;
  protocol: ProviderProtocol;
  /** Must be an HTTPS URL. It may include /v1. */
  baseUrl: string;
  apiKey: string;
  models: ModelRoute[];
  /** Optional additional upstream headers. Authorization headers are forbidden. */
  headers?: Record<string, string>;
  /** Anthropic API version used when this provider is called natively. */
  anthropicVersion?: string;
}

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  /** Base64url-encoded 32-byte AES key. */
  CONFIG_ENCRYPTION_KEY: string;
  /** Base64url-encoded random value used as the HMAC key for gateway tokens. */
  TOKEN_PEPPER: string;
  /** Optional fallback administrator bearer token. */
  ADMIN_TOKEN?: string;
  /** Optional comma-separated allowlist for Cloudflare Access authenticated emails. */
  ADMIN_EMAILS?: string;
  /** Cloudflare Access issuer, for example https://example.cloudflareaccess.com. */
  CF_ACCESS_TEAM_DOMAIN?: string;
  /** Cloudflare Access application audience tag. */
  CF_ACCESS_AUD?: string;
}

export interface ResolvedModel {
  provider: ProviderConfig;
  alias: string;
  upstream: string;
}

export interface AdminIdentity {
  method: "cloudflare-access" | "admin-token";
  email?: string;
}

export interface GatewayKeyIdentity {
  id: string;
  name: string;
}

export class GatewayError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "GatewayError";
  }
}
