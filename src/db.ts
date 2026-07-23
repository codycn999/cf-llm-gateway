import { decryptSecret } from "./crypto";
import { GatewayError, type Env, type ProviderProtocol, type ResolvedModel } from "./types";

interface RuntimeRouteRow {
  alias: string;
  upstream_model: string;
  provider_id: string;
  provider_name: string;
  protocol: ProviderProtocol;
  base_url: string;
  api_key_ciphertext: string;
  api_key_nonce: string;
  key_version: number;
  anthropic_version: string | null;
  allowed: number;
}

function credentialContext(providerId: string, protocol: ProviderProtocol, version: number): string {
  return `provider:${providerId}:protocol:${protocol}:key-version:${version}`;
}

export async function resolveModelFromDb(env: Env, alias: unknown, gatewayKeyId: string): Promise<ResolvedModel> {
  if (typeof alias !== "string" || !alias) {
    throw new GatewayError(400, "invalid_request", "The model field is required.");
  }
  const row = await env.DB.prepare(`
    SELECT
      mr.alias,
      mr.upstream_model,
      p.id AS provider_id,
      p.name AS provider_name,
      pe.protocol,
      pe.base_url,
      pe.api_key_ciphertext,
      pe.api_key_nonce,
      pe.key_version,
      pe.anthropic_version,
      CASE WHEN gk.allow_all_models = 1 OR EXISTS (
        SELECT 1 FROM gateway_key_models gkm
        WHERE gkm.gateway_key_id = gk.id AND gkm.model_route_id = mr.id
      ) THEN 1 ELSE 0 END AS allowed
    FROM model_routes mr
    INNER JOIN providers p ON p.id = mr.provider_id
    INNER JOIN provider_endpoints pe
      ON pe.provider_id = p.id AND pe.protocol = mr.native_protocol
    INNER JOIN gateway_keys gk ON gk.id = ?2
    WHERE mr.alias = ?1
      AND mr.enabled = 1
      AND p.enabled = 1
      AND pe.enabled = 1
    LIMIT 1
  `).bind(alias, gatewayKeyId).first<RuntimeRouteRow>();

  if (!row) throw new GatewayError(404, "model_not_found", `Unknown or disabled model alias: ${alias}`);
  if (row.allowed !== 1) {
    throw new GatewayError(403, "model_not_allowed", `This gateway key is not allowed to use model: ${alias}`);
  }
  const apiKey = await decryptSecret(
    row.api_key_ciphertext,
    row.api_key_nonce,
    env.CONFIG_ENCRYPTION_KEY,
    credentialContext(row.provider_id, row.protocol, row.key_version),
  );
  return {
    alias: row.alias,
    upstream: row.upstream_model,
    provider: {
      id: row.provider_id,
      protocol: row.protocol,
      baseUrl: row.base_url,
      apiKey,
      models: [{ alias: row.alias, upstream: row.upstream_model }],
      anthropicVersion: row.anthropic_version ?? "2023-06-01",
    },
  };
}

export async function listEnabledModelAliases(env: Env, gatewayKeyId: string): Promise<string[]> {
  const result = await env.DB.prepare(`
    SELECT mr.alias
    FROM model_routes mr
    INNER JOIN providers p ON p.id = mr.provider_id
    INNER JOIN provider_endpoints pe
      ON pe.provider_id = p.id AND pe.protocol = mr.native_protocol
    INNER JOIN gateway_keys gk ON gk.id = ?1
    WHERE mr.enabled = 1 AND p.enabled = 1 AND pe.enabled = 1
      AND (
        gk.allow_all_models = 1 OR EXISTS (
          SELECT 1 FROM gateway_key_models gkm
          WHERE gkm.gateway_key_id = gk.id AND gkm.model_route_id = mr.id
        )
      )
    ORDER BY mr.alias
  `).bind(gatewayKeyId).all<{ alias: string }>();
  return result.results.map((row) => row.alias);
}

export { credentialContext };
