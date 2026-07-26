import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/types";
import { credentialContext } from "../src/db";
import { encryptSecret } from "../src/crypto";

afterEach(() => vi.unstubAllGlobals());

const ROOT_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const TOKEN_PEPPER = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

function context(): ExecutionContext {
  return { waitUntil: vi.fn(), passThroughOnException: vi.fn(), props: {} } as unknown as ExecutionContext;
}

async function envWith(provider: Record<string, unknown>): Promise<Env> {
  const protocol = provider.protocol as "openai" | "anthropic";
  const providerId = String(provider.id);
  const encrypted = await encryptSecret(
    String(provider.apiKey),
    ROOT_KEY,
    credentialContext(providerId, protocol, 1),
  );
  const routeRow = {
    alias: (provider.models as Array<Record<string, string>>)[0]!.alias,
    upstream_model: (provider.models as Array<Record<string, string>>)[0]!.upstream,
    provider_id: providerId,
    provider_name: providerId,
    protocol,
    base_url: provider.baseUrl,
    api_key_ciphertext: encrypted.ciphertext,
    api_key_nonce: encrypted.nonce,
    key_version: 1,
    anthropic_version: "2023-06-01",
    allowed: provider.allowed === false ? 0 : 1,
  };
  const db = {
    prepare(sql: string) {
      return {
        bind() { return this; },
        async first() {
          if (sql.includes("FROM gateway_keys")) return { id: "key_test", name: "Test client" };
          if (sql.includes("FROM model_routes")) return routeRow;
          return null;
        },
        async all() {
          if (sql.includes("SELECT mr.alias")) return { results: [{ alias: routeRow.alias }] };
          return { results: [] };
        },
        async run() { return { success: true, meta: { changes: 1 } }; },
      };
    },
  } as unknown as D1Database;
  return {
    DB: db,
    ASSETS: { fetch: vi.fn() } as unknown as Fetcher,
    CONFIG_ENCRYPTION_KEY: ROOT_KEY,
    TOKEN_PEPPER,
  };
}

describe("worker routing", () => {
  it("serves the chat playground without requiring a gateway key", async () => {
    const env = await envWith({
      id: "openai",
      protocol: "openai",
      baseUrl: "https://api.openai.example/v1",
      apiKey: "upstream-secret",
      models: [{ alias: "gpt", upstream: "gpt" }],
    });
    const assetFetch = vi.fn(async (_request: Request) => new Response("chat playground"));
    env.ASSETS = { fetch: assetFetch } as unknown as Fetcher;

    const response = await worker.fetch(new Request("https://gateway.example/chat"), env, context());

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("chat playground");
    expect(assetFetch).toHaveBeenCalledOnce();
    expect(assetFetch.mock.calls[0]![0].url).toBe("https://gateway.example/chat/index.html");
  });

  it("converts an OpenAI Chat request to an Anthropic upstream", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(new Headers(init?.headers).get("x-api-key")).toBe("upstream-secret");
      return new Response(JSON.stringify({
        id: "msg_upstream",
        type: "message",
        role: "assistant",
        model: "claude-real",
        content: [{ type: "text", text: "converted" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 4, output_tokens: 2 },
      }), { headers: { "content-type": "application/json" } });
    });

    const request = new Request("https://gateway.example/openai/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer sk-gw-test", "content-type": "application/json" },
      body: JSON.stringify({ model: "sonnet", messages: [{ role: "user", content: "hello" }] }),
    });
    const response = await worker.fetch(request, await envWith({
      id: "anthropic",
      protocol: "anthropic",
      baseUrl: "https://api.anthropic.example/v1",
      apiKey: "upstream-secret",
      models: [{ alias: "sonnet", upstream: "claude-real" }],
    }), context());

    expect(capturedUrl).toBe("https://api.anthropic.example/v1/messages");
    expect(capturedBody).toMatchObject({ model: "claude-real", messages: [{ role: "user", content: "hello" }] });
    expect(await response.json()).toMatchObject({
      model: "sonnet",
      choices: [{ message: { content: "converted" } }],
      usage: { total_tokens: 6 },
    });
  });

  it("returns the authenticated gateway key name with its model catalog", async () => {
    const response = await worker.fetch(new Request("https://gateway.example/v1/models", {
      headers: { authorization: "Bearer sk-gw-test" },
    }), await envWith({
      id: "openai",
      protocol: "openai",
      baseUrl: "https://api.openai.example/v1",
      apiKey: "upstream-secret",
      models: [{ alias: "gpt", upstream: "gpt" }],
    }), context());

    expect(await response.json()).toMatchObject({
      data: [{ id: "gpt" }],
      gateway_key: { name: "Test client" },
    });
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("answers a CORS preflight without requiring a gateway key", async () => {
    const env = await envWith({
      id: "openai",
      protocol: "openai",
      baseUrl: "https://api.openai.example/v1",
      apiKey: "upstream-secret",
      models: [{ alias: "gpt", upstream: "gpt" }],
    });
    const response = await worker.fetch(new Request("https://gateway.example/v1/models", {
      method: "OPTIONS",
      headers: {
        origin: "https://platform.agentscope.io",
        "access-control-request-method": "GET",
        "access-control-request-headers": "authorization",
      },
    }), env, context());

    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("https://platform.agentscope.io");
    expect(response.headers.get("access-control-allow-methods")).toContain("GET");
    expect(response.headers.get("access-control-allow-headers")).toBe("authorization");
    expect(response.headers.get("access-control-allow-credentials")).toBe("true");
  });

  it("reflects the request origin on cross-origin model fetches", async () => {
    const response = await worker.fetch(new Request("https://gateway.example/v1/models", {
      headers: { authorization: "Bearer sk-gw-test", origin: "https://platform.agentscope.io" },
    }), await envWith({
      id: "openai",
      protocol: "openai",
      baseUrl: "https://api.openai.example/v1",
      apiKey: "upstream-secret",
      models: [{ alias: "gpt", upstream: "gpt" }],
    }), context());

    expect(response.headers.get("access-control-allow-origin")).toBe("https://platform.agentscope.io");
    expect(response.headers.get("vary")).toContain("Origin");
  });

  it("preserves a native OpenAI response body", async () => {
    const raw = '{"id":"native","object":"chat.completion","vendor_extension":{"kept":true}}';
    vi.stubGlobal("fetch", async () => new Response(raw, { headers: { "content-type": "application/json" } }));
    const request = new Request("https://gateway.example/openai/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer sk-gw-test", "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt", messages: [{ role: "user", content: "hello" }] }),
    });
    const response = await worker.fetch(request, await envWith({
      id: "openai",
      protocol: "openai",
      baseUrl: "https://api.openai.example/v1",
      apiKey: "upstream-secret",
      models: [{ alias: "gpt", upstream: "gpt" }],
    }), context());
    expect(await response.text()).toBe(raw);
  });

  it("rejects a missing virtual key before calling upstream", async () => {
    const upstream = vi.fn();
    vi.stubGlobal("fetch", upstream);
    const request = new Request("https://gateway.example/openai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt", messages: [] }),
    });
    const response = await worker.fetch(request, await envWith({
      id: "openai",
      protocol: "openai",
      baseUrl: "https://api.openai.example/v1",
      apiKey: "upstream-secret",
      models: [{ alias: "gpt", upstream: "gpt" }],
    }), context());
    expect(response.status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("rejects a model that is outside the gateway key scope", async () => {
    const upstream = vi.fn();
    vi.stubGlobal("fetch", upstream);
    const request = new Request("https://gateway.example/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer sk-gw-test", "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt", messages: [{ role: "user", content: "hello" }] }),
    });
    const response = await worker.fetch(request, await envWith({
      id: "openai",
      protocol: "openai",
      baseUrl: "https://api.openai.example/v1",
      apiKey: "upstream-secret",
      models: [{ alias: "gpt", upstream: "gpt" }],
      allowed: false,
    }), context());

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "model_not_allowed" } });
    expect(upstream).not.toHaveBeenCalled();
  });

  it("reports an upstream network failure without returning an internal error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("network unavailable")));
    const request = new Request("https://gateway.example/openai/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer sk-gw-test", "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt", messages: [{ role: "user", content: "hello" }] }),
    });
    const response = await worker.fetch(request, await envWith({
      id: "openai",
      protocol: "openai",
      baseUrl: "https://api.openai.example/v1",
      apiKey: "upstream-secret",
      models: [{ alias: "gpt", upstream: "gpt" }],
    }), context());
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      error: {
        code: "upstream_connection_error",
        message: expect.stringContaining("network unavailable"),
      },
    });
  });
});
