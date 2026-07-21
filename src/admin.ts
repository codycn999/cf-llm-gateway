import { requireAdmin } from "./auth";
import { credentialContext } from "./db";
import { decryptSecret, encryptSecret, hashGatewayToken, randomSecret } from "./crypto";
import { upstreamHeaders, upstreamUrl } from "./config";
import {
  GatewayError,
  type AdminIdentity,
  type Env,
  type JsonObject,
  type ProviderConfig,
  type ProviderProtocol,
} from "./types";

interface EndpointInput {
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey?: string;
  enabled?: boolean;
  anthropicVersion?: string;
}

interface ModelInput {
  alias: string;
  upstream: string;
  nativeProtocol: ProviderProtocol;
  enabled?: boolean;
}

interface ProviderInput {
  name: string;
  enabled?: boolean;
  endpoints: EndpointInput[];
  models: ModelInput[];
}

interface ProviderRow {
  id: string;
  name: string;
  enabled: number;
  created_at: number;
  updated_at: number;
}

interface EndpointRow {
  id: string;
  provider_id: string;
  protocol: ProviderProtocol;
  base_url: string;
  api_key_ciphertext: string;
  api_key_nonce: string;
  key_version: number;
  key_hint: string;
  anthropic_version: string | null;
  enabled: number;
}

interface ModelRow {
  id: string;
  provider_id: string;
  alias: string;
  upstream_model: string;
  native_protocol: ProviderProtocol;
  enabled: number;
}

function record(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function body(request: Request): Promise<JsonObject> {
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > 128 * 1024) throw new GatewayError(413, "request_too_large", "Admin request body is too large.");
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed as JsonObject;
  } catch {
    throw new GatewayError(400, "invalid_request", "Request body must be a JSON object.");
  }
}

function actor(identity: AdminIdentity): string {
  return identity.email ?? identity.method;
}

function now(): number {
  return Math.floor(Date.now() / 1000);
}

function id(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

function privateIpv4(hostname: string): boolean {
  const parts = hostname.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  return parts[0] === 10 ||
    parts[0] === 127 ||
    (parts[0] === 169 && parts[1] === 254) ||
    (parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31) ||
    (parts[0] === 192 && parts[1] === 168) ||
    parts[0] === 0;
}

function validateBaseUrl(raw: unknown): string {
  if (typeof raw !== "string" || raw.length > 2048) {
    throw new GatewayError(400, "invalid_base_url", "Base URL is required and must be shorter than 2048 characters.");
  }
  let url: URL;
  try { url = new URL(raw); } catch { throw new GatewayError(400, "invalid_base_url", "Base URL is invalid."); }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const forbiddenHost = hostname === "localhost" || hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") || hostname.endsWith(".internal") ||
    hostname === "::1" || hostname.startsWith("fe80:") || hostname.startsWith("fc") || hostname.startsWith("fd") ||
    privateIpv4(hostname);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || forbiddenHost) {
    throw new GatewayError(
      400,
      "invalid_base_url",
      "Base URL must be a public HTTPS URL without credentials, query parameters, or a fragment.",
    );
  }
  return raw.replace(/\/+$/, "");
}

function stringField(value: unknown, name: string, max = 200): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new GatewayError(400, "invalid_request", `${name} is required and must be shorter than ${max} characters.`);
  }
  return value.trim();
}

function validateProviderInput(raw: JsonObject, requireKeys: boolean): ProviderInput {
  const name = stringField(raw.name, "Provider name", 120);
  if (!Array.isArray(raw.endpoints) || raw.endpoints.length < 1 || raw.endpoints.length > 2) {
    throw new GatewayError(400, "invalid_request", "A provider needs one or two protocol endpoints.");
  }
  const protocols = new Set<ProviderProtocol>();
  const endpoints = raw.endpoints.map((rawEndpoint) => {
    const endpoint = record(rawEndpoint);
    const protocol = endpoint.protocol;
    if (protocol !== "openai" && protocol !== "anthropic") {
      throw new GatewayError(400, "invalid_request", "Endpoint protocol must be openai or anthropic.");
    }
    if (protocols.has(protocol)) throw new GatewayError(400, "invalid_request", `Duplicate ${protocol} endpoint.`);
    protocols.add(protocol);
    const apiKey = typeof endpoint.apiKey === "string" ? endpoint.apiKey.trim() : undefined;
    if (requireKeys && !apiKey) throw new GatewayError(400, "invalid_request", `${protocol} endpoint API Key is required.`);
    if (apiKey && (apiKey.length > 2048 || /[\r\n]/.test(apiKey))) {
      throw new GatewayError(400, "invalid_request", `${protocol} endpoint API Key is invalid.`);
    }
    return {
      protocol,
      baseUrl: validateBaseUrl(endpoint.baseUrl),
      apiKey,
      enabled: endpoint.enabled !== false,
      anthropicVersion: protocol === "anthropic"
        ? (typeof endpoint.anthropicVersion === "string" && endpoint.anthropicVersion.trim()
          ? endpoint.anthropicVersion.trim()
          : "2023-06-01")
        : undefined,
    } satisfies EndpointInput;
  });

  if (!Array.isArray(raw.models) || raw.models.length < 1 || raw.models.length > 200) {
    throw new GatewayError(400, "invalid_request", "At least one model route is required.");
  }
  const aliases = new Set<string>();
  const models = raw.models.map((rawModel) => {
    const model = record(rawModel);
    const alias = stringField(model.alias, "Model alias", 160);
    const upstream = stringField(model.upstream, "Upstream model", 200);
    const nativeProtocol = model.nativeProtocol;
    if (nativeProtocol !== "openai" && nativeProtocol !== "anthropic") {
      throw new GatewayError(400, "invalid_request", `Model ${alias} has an invalid native protocol.`);
    }
    if (!protocols.has(nativeProtocol)) {
      throw new GatewayError(400, "invalid_request", `Model ${alias} refers to a missing ${nativeProtocol} endpoint.`);
    }
    if (aliases.has(alias)) throw new GatewayError(400, "invalid_request", `Duplicate model alias: ${alias}`);
    aliases.add(alias);
    return { alias, upstream, nativeProtocol, enabled: model.enabled !== false } satisfies ModelInput;
  });
  return { name, enabled: raw.enabled !== false, endpoints, models };
}

async function audit(
  env: Env,
  identity: AdminIdentity,
  action: string,
  targetType: string,
  targetId: string | null,
  details?: JsonObject,
): Promise<D1Result> {
  return env.DB.prepare(`
    INSERT INTO audit_events (id, actor, action, target_type, target_id, details, created_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
  `).bind(id("audit"), actor(identity), action, targetType, targetId, details ? JSON.stringify(details) : null, now()).run();
}

async function providerPayload(env: Env): Promise<JsonObject> {
  const [providersResult, endpointsResult, modelsResult] = await Promise.all([
    env.DB.prepare("SELECT * FROM providers ORDER BY created_at DESC").all<ProviderRow>(),
    env.DB.prepare("SELECT * FROM provider_endpoints ORDER BY protocol").all<EndpointRow>(),
    env.DB.prepare("SELECT * FROM model_routes ORDER BY alias").all<ModelRow>(),
  ]);
  return {
    providers: providersResult.results.map((provider) => ({
      id: provider.id,
      name: provider.name,
      enabled: provider.enabled === 1,
      createdAt: provider.created_at,
      updatedAt: provider.updated_at,
      endpoints: endpointsResult.results
        .filter((endpoint) => endpoint.provider_id === provider.id)
        .map((endpoint) => ({
          id: endpoint.id,
          protocol: endpoint.protocol,
          baseUrl: endpoint.base_url,
          apiKeyHint: endpoint.key_hint,
          anthropicVersion: endpoint.anthropic_version,
          enabled: endpoint.enabled === 1,
        })),
      models: modelsResult.results
        .filter((model) => model.provider_id === provider.id)
        .map((model) => ({
          id: model.id,
          alias: model.alias,
          upstream: model.upstream_model,
          nativeProtocol: model.native_protocol,
          enabled: model.enabled === 1,
        })),
    })),
  };
}

async function createProvider(env: Env, identity: AdminIdentity, input: ProviderInput): Promise<Response> {
  const providerId = id("provider");
  const timestamp = now();
  const statements: D1PreparedStatement[] = [
    env.DB.prepare(`
      INSERT INTO providers (id, name, enabled, created_at, updated_at)
      VALUES (?1, ?2, ?3, ?4, ?4)
    `).bind(providerId, input.name, input.enabled ? 1 : 0, timestamp),
  ];
  for (const endpoint of input.endpoints) {
    const encrypted = await encryptSecret(
      endpoint.apiKey!,
      env.CONFIG_ENCRYPTION_KEY,
      credentialContext(providerId, endpoint.protocol, 1),
    );
    statements.push(env.DB.prepare(`
      INSERT INTO provider_endpoints (
        id, provider_id, protocol, base_url, api_key_ciphertext, api_key_nonce,
        key_version, key_hint, anthropic_version, enabled
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
    `).bind(
      id("endpoint"), providerId, endpoint.protocol, endpoint.baseUrl,
      encrypted.ciphertext, encrypted.nonce, encrypted.keyVersion, encrypted.hint,
      endpoint.anthropicVersion ?? null, endpoint.enabled ? 1 : 0,
    ));
  }
  for (const model of input.models) {
    statements.push(env.DB.prepare(`
      INSERT INTO model_routes (
        id, alias, provider_id, upstream_model, native_protocol, enabled, created_at, updated_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
    `).bind(id("model"), model.alias, providerId, model.upstream, model.nativeProtocol, model.enabled ? 1 : 0, timestamp));
  }
  statements.push(env.DB.prepare(`
    INSERT INTO audit_events (id, actor, action, target_type, target_id, details, created_at)
    VALUES (?1, ?2, 'provider.created', 'provider', ?3, ?4, ?5)
  `).bind(id("audit"), actor(identity), providerId, JSON.stringify({ name: input.name }), timestamp));
  try { await env.DB.batch(statements); } catch (error) {
    if (String(error).includes("UNIQUE")) throw new GatewayError(409, "duplicate_model_alias", "A model alias is already in use.");
    throw error;
  }
  return response({ id: providerId }, 201);
}

async function updateProvider(
  env: Env,
  identity: AdminIdentity,
  providerId: string,
  input: ProviderInput,
): Promise<Response> {
  const existingProvider = await env.DB.prepare("SELECT id FROM providers WHERE id = ?1").bind(providerId).first();
  if (!existingProvider) throw new GatewayError(404, "not_found", "Provider not found.");
  const existingEndpoints = await env.DB.prepare(
    "SELECT * FROM provider_endpoints WHERE provider_id = ?1",
  ).bind(providerId).all<EndpointRow>();
  const timestamp = now();
  const preparedEndpoints: Array<{ input: EndpointInput; encrypted: Awaited<ReturnType<typeof encryptSecret>> }> = [];
  for (const endpoint of input.endpoints) {
    const existing = existingEndpoints.results.find((candidate) => candidate.protocol === endpoint.protocol);
    if (!endpoint.apiKey && !existing) {
      throw new GatewayError(400, "invalid_request", `${endpoint.protocol} endpoint needs an API Key.`);
    }
    const encrypted = endpoint.apiKey
      ? await encryptSecret(endpoint.apiKey, env.CONFIG_ENCRYPTION_KEY, credentialContext(providerId, endpoint.protocol, 1))
      : {
          ciphertext: existing!.api_key_ciphertext,
          nonce: existing!.api_key_nonce,
          keyVersion: existing!.key_version,
          hint: existing!.key_hint,
        };
    preparedEndpoints.push({ input: endpoint, encrypted });
  }

  const statements: D1PreparedStatement[] = [
    env.DB.prepare("UPDATE providers SET name = ?1, enabled = ?2, updated_at = ?3 WHERE id = ?4")
      .bind(input.name, input.enabled ? 1 : 0, timestamp, providerId),
    env.DB.prepare("DELETE FROM model_routes WHERE provider_id = ?1").bind(providerId),
    env.DB.prepare("DELETE FROM provider_endpoints WHERE provider_id = ?1").bind(providerId),
  ];
  for (const item of preparedEndpoints) {
    statements.push(env.DB.prepare(`
      INSERT INTO provider_endpoints (
        id, provider_id, protocol, base_url, api_key_ciphertext, api_key_nonce,
        key_version, key_hint, anthropic_version, enabled
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
    `).bind(
      id("endpoint"), providerId, item.input.protocol, item.input.baseUrl,
      item.encrypted.ciphertext, item.encrypted.nonce, item.encrypted.keyVersion, item.encrypted.hint,
      item.input.anthropicVersion ?? null, item.input.enabled ? 1 : 0,
    ));
  }
  for (const model of input.models) {
    statements.push(env.DB.prepare(`
      INSERT INTO model_routes (
        id, alias, provider_id, upstream_model, native_protocol, enabled, created_at, updated_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
    `).bind(id("model"), model.alias, providerId, model.upstream, model.nativeProtocol, model.enabled ? 1 : 0, timestamp));
  }
  statements.push(env.DB.prepare(`
    INSERT INTO audit_events (id, actor, action, target_type, target_id, details, created_at)
    VALUES (?1, ?2, 'provider.updated', 'provider', ?3, ?4, ?5)
  `).bind(id("audit"), actor(identity), providerId, JSON.stringify({ name: input.name }), timestamp));
  try { await env.DB.batch(statements); } catch (error) {
    if (String(error).includes("UNIQUE")) throw new GatewayError(409, "duplicate_model_alias", "A model alias is already in use.");
    throw error;
  }
  return response({ ok: true });
}

async function testEndpoint(env: Env, providerId: string, protocol: ProviderProtocol): Promise<Response> {
  const endpoint = await env.DB.prepare(`
    SELECT * FROM provider_endpoints WHERE provider_id = ?1 AND protocol = ?2 LIMIT 1
  `).bind(providerId, protocol).first<EndpointRow>();
  if (!endpoint) throw new GatewayError(404, "not_found", `${protocol} endpoint not found.`);
  const apiKey = await decryptSecret(
    endpoint.api_key_ciphertext,
    endpoint.api_key_nonce,
    env.CONFIG_ENCRYPTION_KEY,
    credentialContext(providerId, protocol, endpoint.key_version),
  );
  const provider: ProviderConfig = {
    id: providerId,
    protocol,
    baseUrl: endpoint.base_url,
    apiKey,
    models: [{ alias: "test", upstream: "test" }],
    anthropicVersion: endpoint.anthropic_version ?? "2023-06-01",
  };
  return modelCatalog(provider);
}

async function previewModelCatalog(env: Env, value: JsonObject): Promise<Response> {
  const protocol = value.protocol;
  if (protocol !== "openai" && protocol !== "anthropic") {
    throw new GatewayError(400, "invalid_request", "protocol must be openai or anthropic.");
  }

  const providerId = typeof value.providerId === "string" ? value.providerId.trim() : "";
  const stored = providerId
    ? await env.DB.prepare(`
        SELECT * FROM provider_endpoints WHERE provider_id = ?1 AND protocol = ?2 LIMIT 1
      `).bind(providerId, protocol).first<EndpointRow>()
    : null;
  const baseUrl = value.baseUrl === undefined && stored
    ? stored.base_url
    : validateBaseUrl(value.baseUrl);
  let apiKey = typeof value.apiKey === "string" ? value.apiKey.trim() : "";
  if (!apiKey && stored) {
    apiKey = await decryptSecret(
      stored.api_key_ciphertext,
      stored.api_key_nonce,
      env.CONFIG_ENCRYPTION_KEY,
      credentialContext(stored.provider_id, protocol, stored.key_version),
    );
  }
  if (!apiKey) throw new GatewayError(400, "invalid_request", `${protocol} endpoint API Key is required to fetch models.`);
  if (apiKey.length > 2048 || /[\r\n]/.test(apiKey)) {
    throw new GatewayError(400, "invalid_request", `${protocol} endpoint API Key is invalid.`);
  }

  const anthropicVersion = protocol === "anthropic"
    ? (typeof value.anthropicVersion === "string" && value.anthropicVersion.trim()
      ? value.anthropicVersion.trim()
      : stored?.anthropic_version ?? "2023-06-01")
    : undefined;
  return modelCatalog({
    id: providerId || "preview",
    protocol,
    baseUrl,
    apiKey,
    models: [{ alias: "preview", upstream: "preview" }],
    anthropicVersion,
  });
}

async function modelCatalog(provider: ProviderConfig): Promise<Response> {
  const started = Date.now();
  let upstream: Response;
  try {
    upstream = await fetch(upstreamUrl(provider, "/models"), {
      method: "GET",
      headers: upstreamHeaders(provider),
      redirect: "manual",
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new GatewayError(
      502,
      "upstream_connection_error",
      `Unable to reach the upstream models endpoint: ${detail.slice(0, 200)}`,
    );
  }
  let models: string[] = [];
  let upstreamMessage = "";
  const text = await upstream.text();
  try {
    const parsed = record(JSON.parse(text));
    const items = Array.isArray(parsed.data) ? parsed.data : Array.isArray(parsed.models) ? parsed.models : [];
    models = [...new Set(items.map((item) => {
      if (typeof item === "string") return item;
      const model = record(item);
      return String(model.id ?? model.name ?? model.model ?? "");
    }).filter(Boolean))].sort().slice(0, 500);
    upstreamMessage = String(record(parsed.error).message ?? parsed.message ?? "");
  } catch { upstreamMessage = text.slice(0, 300); }
  if (upstream.status >= 300 && upstream.status < 400) {
    const location = upstream.headers.get("location");
    upstreamMessage = location
      ? `Upstream redirected the models endpoint to ${location}`
      : "Upstream redirected the models endpoint without a Location header.";
  }
  return response({
    ok: upstream.ok,
    status: upstream.status,
    latencyMs: Date.now() - started,
    models,
    message: upstream.ok ? "Connection successful." : (upstreamMessage || "Upstream rejected the request."),
  }, upstream.ok ? 200 : 422);
}

async function gatewayKeys(env: Env): Promise<Response> {
  const result = await env.DB.prepare(`
    SELECT id, name, key_prefix, key_hint, enabled, expires_at, last_used_at, created_at
    FROM gateway_keys ORDER BY created_at DESC
  `).all<{
    id: string; name: string; key_prefix: string; key_hint: string; enabled: number;
    expires_at: number | null; last_used_at: number | null; created_at: number;
  }>();
  return response({ keys: result.results.map((key) => ({
    id: key.id,
    name: key.name,
    prefix: key.key_prefix,
    hint: key.key_hint,
    enabled: key.enabled === 1,
    expiresAt: key.expires_at,
    lastUsedAt: key.last_used_at,
    createdAt: key.created_at,
  })) });
}

async function createGatewayKey(env: Env, identity: AdminIdentity, raw: JsonObject): Promise<Response> {
  const name = stringField(raw.name, "Key name", 120);
  let expiresAt: number | null = null;
  if (raw.expiresAt !== undefined && raw.expiresAt !== null && raw.expiresAt !== "") {
    expiresAt = typeof raw.expiresAt === "number" ? raw.expiresAt : Math.floor(new Date(String(raw.expiresAt)).getTime() / 1000);
    if (!Number.isFinite(expiresAt) || expiresAt <= now()) {
      throw new GatewayError(400, "invalid_request", "Expiration must be a future date.");
    }
  }
  const secret = randomSecret("sk-gw-");
  const hash = await hashGatewayToken(secret, env.TOKEN_PEPPER);
  const keyId = id("key");
  const timestamp = now();
  await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO gateway_keys (
        id, name, key_prefix, key_hint, key_hash, enabled, expires_at, last_used_at, created_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, NULL, ?7)
    `).bind(keyId, name, secret.slice(0, 13), `••••${secret.slice(-4)}`, hash, expiresAt, timestamp),
    env.DB.prepare(`
      INSERT INTO audit_events (id, actor, action, target_type, target_id, details, created_at)
      VALUES (?1, ?2, 'gateway_key.created', 'gateway_key', ?3, ?4, ?5)
    `).bind(id("audit"), actor(identity), keyId, JSON.stringify({ name }), timestamp),
  ]);
  return response({ id: keyId, secret, message: "This key is shown once. Store it securely." }, 201);
}

async function recentAudit(env: Env): Promise<Response> {
  const result = await env.DB.prepare(`
    SELECT id, actor, action, target_type, target_id, details, created_at
    FROM audit_events ORDER BY created_at DESC LIMIT 50
  `).all();
  return response({ events: result.results });
}

export async function handleAdminApi(request: Request, env: Env): Promise<Response> {
  const identity = await requireAdmin(request, env);
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");

  if (path === "/admin/api/session" && request.method === "GET") {
    return response({ authenticated: true, identity });
  }
  if (path === "/admin/api/providers") {
    if (request.method === "GET") return response(await providerPayload(env));
    if (request.method === "POST") return createProvider(env, identity, validateProviderInput(await body(request), true));
  }
  if (path === "/admin/api/provider-models" && request.method === "POST") {
    return previewModelCatalog(env, await body(request));
  }
  const providerMatch = /^\/admin\/api\/providers\/([^/]+)$/.exec(path);
  if (providerMatch) {
    const providerId = providerMatch[1]!;
    if (request.method === "PUT") return updateProvider(env, identity, providerId, validateProviderInput(await body(request), false));
    if (request.method === "DELETE") {
      const result = await env.DB.prepare("UPDATE providers SET enabled = 0, updated_at = ?1 WHERE id = ?2")
        .bind(now(), providerId).run();
      if (!result.meta.changes) throw new GatewayError(404, "not_found", "Provider not found.");
      await audit(env, identity, "provider.disabled", "provider", providerId);
      return response({ ok: true });
    }
  }
  const testMatch = /^\/admin\/api\/providers\/([^/]+)\/test$/.exec(path);
  if (testMatch && request.method === "POST") {
    const value = await body(request);
    if (value.protocol !== "openai" && value.protocol !== "anthropic") {
      throw new GatewayError(400, "invalid_request", "protocol must be openai or anthropic.");
    }
    return testEndpoint(env, testMatch[1]!, value.protocol);
  }
  if (path === "/admin/api/gateway-keys") {
    if (request.method === "GET") return gatewayKeys(env);
    if (request.method === "POST") return createGatewayKey(env, identity, await body(request));
  }
  const keyMatch = /^\/admin\/api\/gateway-keys\/([^/]+)$/.exec(path);
  if (keyMatch && request.method === "DELETE") {
    const result = await env.DB.prepare("UPDATE gateway_keys SET enabled = 0 WHERE id = ?1").bind(keyMatch[1]!).run();
    if (!result.meta.changes) throw new GatewayError(404, "not_found", "Gateway key not found.");
    await audit(env, identity, "gateway_key.revoked", "gateway_key", keyMatch[1]!);
    return response({ ok: true });
  }
  if (path === "/admin/api/audit" && request.method === "GET") return recentAudit(env);
  throw new GatewayError(404, "not_found", "Unknown administrator endpoint.");
}
