import { afterEach, describe, expect, it, vi } from "vitest";
import { handleAdminApi, probeAnthropicConnection, probeOpenAICapabilities } from "../src/admin";
import type { Env, ProviderConfig } from "../src/types";
import { encryptSecret } from "../src/crypto";

const ROOT_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const PEPPER = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

afterEach(() => vi.unstubAllGlobals());

class FakeStatement {
  values: unknown[] = [];
  constructor(
    readonly sql: string,
    readonly availableModelIds: string[] = [],
    readonly gatewayKeyRow: Record<string, unknown> | null = null,
  ) {}
  bind(...values: unknown[]) { this.values = values; return this; }
  async first() { return this.sql.includes("FROM gateway_keys") ? this.gatewayKeyRow : null; }
  async all() {
    if (this.sql.includes("SELECT mr.id")) {
      return { results: this.availableModelIds.map((id) => ({ id })) };
    }
    return { results: [] };
  }
  async run() { return { success: true, meta: { changes: 1 } }; }
}

function fakeEnv(availableModelIds: string[] = [], gatewayKeyRow: Record<string, unknown> | null = null) {
  const batches: FakeStatement[][] = [];
  const db = {
    prepare(sql: string) { return new FakeStatement(sql, availableModelIds, gatewayKeyRow); },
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

  it("returns a gateway key while never storing its plaintext", async () => {
    const { env, batches } = fakeEnv();
    const response = await handleAdminApi(adminRequest("/admin/api/gateway-keys", { name: "Hong Kong users" }), env);
    const payload = await response.json() as { secret: string };
    expect(payload.secret).toMatch(/^sk-gw-/);
    const storedValues = batches[0]!.flatMap((statement) => statement.values).map(String);
    expect(storedValues).not.toContain(payload.secret);
    expect(storedValues.some((value) => value.length > 35 && !value.startsWith("sk-gw-"))).toBe(true);
  });

  it("stores selected model permissions for a scoped gateway key", async () => {
    const { env, batches } = fakeEnv(["model-a", "model-b"]);
    const response = await handleAdminApi(adminRequest("/admin/api/gateway-keys", {
      name: "Scoped client",
      allowAllModels: false,
      modelIds: ["model-a", "model-b"],
    }), env);
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      allowAllModels: false,
      modelIds: ["model-a", "model-b"],
    });
    const permissionStatements = batches[0]!.filter((statement) => statement.sql.includes("gateway_key_models"));
    expect(permissionStatements).toHaveLength(2);
    expect(permissionStatements.map((statement) => statement.values[1])).toEqual(["model-a", "model-b"]);
  });

  it("reveals an encrypted gateway key only through the administrator API", async () => {
    const keyId = "key_recoverable";
    const secret = "sk-gw-recoverable-secret";
    const encrypted = await encryptSecret(secret, ROOT_KEY, `gateway-key:${keyId}:key-version:1`);
    const { env } = fakeEnv([], {
      id: keyId,
      name: "Recoverable client",
      secret_ciphertext: encrypted.ciphertext,
      secret_nonce: encrypted.nonce,
      secret_key_version: encrypted.keyVersion,
    });
    const response = await handleAdminApi(adminRequest(`/admin/api/gateway-keys/${keyId}/reveal`, {}), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: keyId, name: "Recoverable client", secret });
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

  it("falls back to the OpenAI catalog when an Anthropic-compatible endpoint has no models API", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url === "https://api.example/anthropic/v1/models") {
        expect(headers.get("x-api-key")).toBe("temporary-key");
        expect(headers.get("anthropic-version")).toBe("2023-06-01");
        return new Response(null, { status: 404 });
      }
      expect(url).toBe("https://api.example/models");
      expect(headers.get("authorization")).toBe("Bearer temporary-key");
      return new Response(JSON.stringify({ data: [{ id: "model-pro" }, { id: "model-flash" }] }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const { env } = fakeEnv();
    const result = await handleAdminApi(adminRequest("/admin/api/provider-models", {
      protocol: "anthropic",
      baseUrl: "https://api.example/anthropic",
      apiKey: "temporary-key",
      anthropicVersion: "2023-06-01",
      fallbackEndpoint: {
        protocol: "openai",
        baseUrl: "https://api.example",
        apiKey: "temporary-key",
      },
    }), env);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({
      ok: true,
      models: ["model-flash", "model-pro"],
      catalogProtocol: "openai",
      fallbackUsed: true,
    });
  });

  it("tests an Anthropic connection through validation without invoking a model", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://api.example/anthropic/v1/messages");
      expect(init?.method).toBe("POST");
      expect(init?.body).toBe("{}");
      expect(new Headers(init?.headers).get("x-api-key")).toBe("temporary-key");
      return new Response(JSON.stringify({
        type: "error",
        error: { type: "invalid_request_error", message: "model: Field required" },
      }), { status: 400 });
    }));
    const provider: ProviderConfig = {
      id: "test",
      protocol: "anthropic",
      baseUrl: "https://api.example/anthropic",
      apiKey: "temporary-key",
      anthropicVersion: "2023-06-01",
      models: [],
    };
    const result = await probeAnthropicConnection(provider);
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ ok: true, status: 400, models: [] });
  });

  it("detects which OpenAI request surfaces an upstream implements", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://api.deepseek.com/v1/chat/completions") {
        // Empty body fails validation but proves the route exists.
        return new Response(JSON.stringify({ error: { message: "model required" } }), { status: 400 });
      }
      if (url === "https://api.deepseek.com/v1/responses") {
        return new Response("Not Found", { status: 404 });
      }
      throw new Error(`unexpected probe url: ${url}`);
    }));
    const provider: ProviderConfig = {
      id: "test",
      protocol: "openai",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "temporary-key",
      models: [],
    };
    expect(await probeOpenAICapabilities(provider)).toEqual({ chatCompletions: true, responses: false });
  });

  it("treats an OpenAI-style error envelope as proof the route exists (Moonshot 401 / 404)", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://api.moonshot.cn/v1/chat/completions") {
        // Auth is checked at the API layer: envelope error means the route exists.
        return new Response(JSON.stringify({ error: { message: "Incorrect API key", type: "incorrect_api_key_error" } }), { status: 401 });
      }
      if (url === "https://api.moonshot.cn/v1/responses") {
        // Proxy-level 404 with a *string* error → route genuinely missing.
        return new Response(JSON.stringify({ code: 5, error: "url.not_found", message: "没找到对象", status: false }), { status: 404 });
      }
      throw new Error(`unexpected probe url: ${url}`);
    }));
    const provider: ProviderConfig = {
      id: "test",
      protocol: "openai",
      baseUrl: "https://api.moonshot.cn/v1",
      apiKey: "temporary-key",
      models: [],
    };
    expect(await probeOpenAICapabilities(provider)).toEqual({ chatCompletions: true, responses: false });
  });

  it("keeps an unreachable probe as unknown (null) rather than reporting it unsupported", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://api.example/v1/chat/completions") throw new Error("connection reset");
      return new Response(JSON.stringify({ error: "url.not_found" }), { status: 404 });
    }));
    const provider: ProviderConfig = {
      id: "test",
      protocol: "openai",
      baseUrl: "https://api.example/v1",
      apiKey: "temporary-key",
      models: [],
    };
    expect(await probeOpenAICapabilities(provider)).toEqual({ chatCompletions: null, responses: false });
  });

  it("reports null capabilities when the upstream is unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down"); }));
    const provider: ProviderConfig = {
      id: "test",
      protocol: "openai",
      baseUrl: "https://api.example/v1",
      apiKey: "temporary-key",
      models: [],
    };
    expect(await probeOpenAICapabilities(provider)).toBeNull();
  });

  it("does not accept an Anthropic authentication error as a successful connection", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      error: { type: "authentication_error", message: "Invalid API key" },
    }), { status: 401 })));
    const provider: ProviderConfig = {
      id: "test",
      protocol: "anthropic",
      baseUrl: "https://api.example/anthropic",
      apiKey: "bad-key",
      models: [],
    };
    const result = await probeAnthropicConnection(provider);
    expect(result.status).toBe(422);
    expect(await result.json()).toMatchObject({ ok: false, status: 401 });
  });
});
