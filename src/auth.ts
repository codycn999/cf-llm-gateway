import { hashGatewayToken } from "./crypto";
import { verifyCloudflareAccess } from "./access";
import { GatewayError, type AdminIdentity, type Env, type GatewayKeyIdentity } from "./types";

function clientKey(request: Request): string {
  const authorization = request.headers.get("authorization") ?? "";
  if (/^Bearer\s+/i.test(authorization)) return authorization.replace(/^Bearer\s+/i, "").trim();
  return (request.headers.get("x-api-key") ?? "").trim();
}

async function digest(value: string): Promise<Uint8Array> {
  const encoded = new TextEncoder().encode(value);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoded));
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left[index]! ^ right[index]!;
  }
  return difference === 0;
}

export async function requireGatewayKey(request: Request, env: Env): Promise<GatewayKeyIdentity> {
  const supplied = clientKey(request);
  if (!supplied) {
    throw new GatewayError(401, "authentication_error", "Invalid or missing gateway API key.");
  }
  const keyHash = await hashGatewayToken(supplied, env.TOKEN_PEPPER);
  const now = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare(`
    SELECT id, name
    FROM gateway_keys
    WHERE key_hash = ?1
      AND enabled = 1
      AND (expires_at IS NULL OR expires_at > ?2)
    LIMIT 1
  `).bind(keyHash, now).first<GatewayKeyIdentity>();
  if (!row) {
    throw new GatewayError(401, "authentication_error", "Invalid or missing gateway API key.");
  }
  return row;
}

export async function requireAdmin(request: Request, env: Env): Promise<AdminIdentity> {
  const accessIdentity = await verifyCloudflareAccess(request, env);
  if (accessIdentity) return accessIdentity;

  const supplied = clientKey(request);
  if (supplied && env.ADMIN_TOKEN) {
    const [left, right] = await Promise.all([digest(supplied), digest(env.ADMIN_TOKEN)]);
    if (equalBytes(left, right)) return { method: "admin-token" };
  }
  throw new GatewayError(401, "admin_authentication_required", "Administrator authentication is required.");
}
