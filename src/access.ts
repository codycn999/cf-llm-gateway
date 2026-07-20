import { createRemoteJWKSet, jwtVerify } from "jose";
import type { AdminIdentity, Env } from "./types";

const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function allowedEmails(env: Env): Set<string> {
  return new Set((env.ADMIN_EMAILS ?? "").split(",").map((email) => email.trim().toLowerCase()).filter(Boolean));
}

function issuerUrl(raw: string): URL | null {
  try {
    const value = raw.startsWith("https://") ? raw : `https://${raw}`;
    const url = new URL(value);
    if (url.protocol !== "https:" || !url.hostname.endsWith(".cloudflareaccess.com")) return null;
    url.pathname = "";
    url.search = "";
    url.hash = "";
    return url;
  } catch { return null; }
}

export async function verifyCloudflareAccess(request: Request, env: Env): Promise<AdminIdentity | null> {
  if (!env.CF_ACCESS_TEAM_DOMAIN || !env.CF_ACCESS_AUD || !env.ADMIN_EMAILS) return null;
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) return null;
  const issuer = issuerUrl(env.CF_ACCESS_TEAM_DOMAIN);
  if (!issuer) return null;
  const issuerString = issuer.origin;
  const certsUrl = `${issuerString}/cdn-cgi/access/certs`;
  let keySet = keySets.get(certsUrl);
  if (!keySet) {
    keySet = createRemoteJWKSet(new URL(certsUrl));
    keySets.set(certsUrl, keySet);
  }
  try {
    const { payload } = await jwtVerify(token, keySet, {
      issuer: issuerString,
      audience: env.CF_ACCESS_AUD,
      algorithms: ["RS256"],
    });
    const email = typeof payload.email === "string" ? payload.email.toLowerCase() : "";
    if (!email || !allowedEmails(env).has(email)) return null;
    return { method: "cloudflare-access", email };
  } catch {
    return null;
  }
}
