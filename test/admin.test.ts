import { afterEach, describe, expect, it, vi } from "vitest";
import { handleAdminApi } from "../src/admin";
import type { Env } from "../src/types";

const ROOT_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const PEPPER = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

afterEach(() => vi.unstubAllGlobals());

class FakeStatement {
  values: unknown[] = [];
  constructor(readonly sql: string) {}
  bind(...values: unknown[]) { this.values = values; return this; }
  async first() { return null; }
  async all() { return { results: [] }; }
  async run() { return { success: true, meta: { changes: 1 } }; }
}

function fakeEnv() {
  const batches: FakeStatement[][] = [];
  const db = {
    prepare(sql: string) { return new FakeStatement(sql); },
    async batch(statements: FakeStatement[]) { batches.push(statements); return []; },
  } as unknown as D1Database;
  const env: Env = {
    DB: db,
    ASSETS: { fetch: vi.fn() } as unknown as Fetcher,
    CONFIG_ENCRYPTION_KEY: ROOT_KEY,
    TOKEN_PEPPER: PEPPER,
    ADMIN_TOKEN: "adm_test",
  };
  return { env, batches };
}

function adminRequest(path: string, value: unknown): Request {
  return new Request(`https://gateway.example${path}`, {
    method: "POST",
    headers: { authorization: "Bearer adm_test", "content-type": "application/json" },
    body: JSON.stringify(value),
  });
}

describe("administrator API", () => {
  it("encrypts endpoint keys before writing a provider to D1", async () => {
    const { env, batches } = fakeEnv();
    const response = await handleAdminApi(adminRequest("/admin/api/providers", {
      name: "Dual API",
      endpoints: [
        { protocol: "openai", baseUrl: "https://openai.example/v1", apiKey: "sk-openai-plaintext" },
        { protocol: "anthropic", baseUrl: "https://anthropic.example/v1", apiKey: "sk-anthropic-plaintext" },
      ],
      models: [
        { alias: "gpt-main", upstream: "gpt-real", nativeProtocol: "openai" },
        { alias: "sonnet-main", upstream: "sonnet-real", nativeProtocol: "anthropic" },
      ],
    }), env);
    expect(response.status).toBe(201);
    expect(batches).toHaveLength(1);
    const serialized = JSON.stringify(batches[0]!.map((statement) => statement.values));
    expect(serialized).not.toContain("sk-openai-plaintext");
    expect(serialized).not.toContain("sk-anthropic-plaintext");
    expect(serialized).toContain("••••text");
  });

  it("rejects private-network provider URLs", async () => {
    const { env } = fakeEnv();
    await expect(handleAdminApi(adminRequest("/admin/api/providers", {
      name: "Unsafe",
      endpoints: [{ protocol: "openai", baseUrl: "https://127.0.0.1/v1", apiKey: "secret" }],
      models: [{ alias: "unsafe", upstream: "unsafe", nativeProtocol: "openai" }],
    }), env)).rejects.toMatchObject({ status: 400, code: "invalid_base_url" });
  });

  it("returns a gateway key once while storing only its HMAC", async () => {
    const { env, batches } = fakeEnv();
    const response = await handleAdminApi(adminRequest("/admin/api/gateway-keys", { name: "Hong Kong users" }), env);
    const payload = await response.json() as { secret: string };
    expect(payload.secret).toMatch(/^sk-gw-/);
    const storedValues = batches[0]!.flatMap((statement) => statement.values).map(String);
    expect(storedValues).not.toContain(payload.secret);
    expect(storedValues.some((value) => value.length > 35 && !value.startsWith("sk-gw-"))).toBe(true);
  });

  it("fetches a selectable model catalog with unsaved endpoint credentials", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://api.example/v1/models");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer temporary-key");
      return new Response(JSON.stringify({
        data: [{ id: "gpt-z" }, { id: "gpt-a" }, { id: "gpt-a" }],
      }), { headers: { "content-type": "application/json" } });
    }));
    const { env } = fakeEnv();
    const result = await handleAdminApi(adminRequest("/admin/api/provider-models", {
      protocol: "openai",
      baseUrl: "https://api.example/v1",
      apiKey: "temporary-key",
    }), env);
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ ok: true, models: ["gpt-a", "gpt-z"] });
  });
});
