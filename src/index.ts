import { requireGatewayKey } from "./auth";
import { upstreamHeaders, upstreamUrl } from "./config";
import { handleAdminApi } from "./admin";
import { listEnabledModelAliases, resolveModelFromDb } from "./db";
import {
  ANTHROPIC_ONLY_FIELDS,
  OPENAI_ONLY_FIELDS,
  OPENAI_RESPONSES_ONLY_FIELDS,
  anthropicResponseToOpenAIChat,
  anthropicResponseToOpenAIResponses,
  anthropicToOpenAIChat,
  droppedFields,
  openAIChatResponseToAnthropic,
  openAIChatToAnthropic,
  openAIResponsesToAnthropic,
} from "./convert";
import { anthropicStreamToOpenAIChat, openAIChatStreamToAnthropic } from "./sse";
import { GatewayError, type Env, type JsonObject, type ProviderProtocol, type ResolvedModel } from "./types";

type ClientProtocol = ProviderProtocol;
type Endpoint = "chat" | "responses" | "messages";

function record(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

function jsonResponse(value: unknown, status = 200, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("content-type", "application/json; charset=utf-8");
  responseHeaders.set("cache-control", "no-store");
  return new Response(JSON.stringify(value), { status, headers: responseHeaders });
}

function errorResponse(protocol: ClientProtocol, status: number, code: string, message: string): Response {
  if (protocol === "anthropic") {
    return jsonResponse({ type: "error", error: { type: code, message } }, status);
  }
  return jsonResponse({ error: { message, type: code, param: null, code } }, status);
}

const CORS_EXPOSE_HEADERS = "x-gateway-conversion, x-gateway-dropped-fields";
const CORS_DEFAULT_ALLOW_HEADERS =
  "authorization, content-type, x-api-key, anthropic-version, anthropic-beta, idempotency-key";

/**
 * Browser-based clients (e.g. platform.agentscope.io's QwenPaw agent) fetch the
 * model list and call the gateway cross-origin with an `Authorization` header,
 * which triggers a CORS preflight. Reflect the request origin so those clients
 * can read the response; without this the browser blocks the request.
 */
function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("origin");
  const headers: Record<string, string> = {
    "access-control-allow-origin": origin ?? "*",
    "access-control-expose-headers": CORS_EXPOSE_HEADERS,
    vary: "Origin",
  };
  if (origin) headers["access-control-allow-credentials"] = "true";
  return headers;
}

function corsPreflight(request: Request): Response {
  const requestedHeaders = request.headers.get("access-control-request-headers");
  return new Response(null, {
    status: 204,
    headers: {
      ...corsHeaders(request),
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": requestedHeaders ?? CORS_DEFAULT_ALLOW_HEADERS,
      "access-control-max-age": "86400",
    },
  });
}

function withCors(response: Response, request: Request): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(corsHeaders(request))) {
    if (name === "vary") headers.append("vary", value);
    else headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function pathRoute(pathname: string): { protocol: ClientProtocol; endpoint: Endpoint } | null {
  const path = pathname.replace(/\/+$/, "");
  if (path === "/openai/v1/chat/completions" || path === "/v1/chat/completions") {
    return { protocol: "openai", endpoint: "chat" };
  }
  if (path === "/openai/v1/responses" || path === "/v1/responses") {
    return { protocol: "openai", endpoint: "responses" };
  }
  if (path === "/anthropic/v1/messages" || path === "/v1/messages") {
    return { protocol: "anthropic", endpoint: "messages" };
  }
  return null;
}

function isModelsPath(pathname: string): ClientProtocol | null {
  const path = pathname.replace(/\/+$/, "");
  if (path === "/openai/v1/models" || path === "/v1/models") return "openai";
  if (path === "/anthropic/v1/models") return "anthropic";
  return null;
}

function modelList(aliases: string[], protocol: ClientProtocol, gatewayKeyName: string): JsonObject {
  if (protocol === "anthropic") {
    return {
      data: aliases.map((id) => ({ type: "model", id, display_name: id, created_at: "1970-01-01T00:00:00Z" })),
      has_more: false,
      first_id: aliases[0] ?? null,
      last_id: aliases.at(-1) ?? null,
      gateway_key: { name: gatewayKeyName },
    };
  }
  return {
    object: "list",
    data: aliases.map((id) => ({ id, object: "model", created: 0, owned_by: "gateway" })),
    gateway_key: { name: gatewayKeyName },
  };
}

/**
 * Tags a cross-protocol (lossy) response with the conversion direction and the
 * request fields that were dropped because the target protocol has no faithful
 * equivalent. Native same-protocol responses use "native (lossless)" instead.
 */
function markLossy(headers: Headers, direction: string, dropped: string[]): Headers {
  headers.set("x-gateway-conversion", `${direction} (lossy)`);
  if (dropped.length) headers.set("x-gateway-dropped-fields", dropped.join(","));
  return headers;
}

function cleanResponseHeaders(upstream: Response, streaming: boolean): Headers {
  const headers = new Headers(upstream.headers);
  for (const name of ["content-length", "content-encoding", "transfer-encoding", "connection", "set-cookie"]) {
    headers.delete(name);
  }
  headers.set("cache-control", "no-store");
  if (streaming) headers.set("content-type", "text/event-stream; charset=utf-8");
  else headers.set("content-type", "application/json; charset=utf-8");
  return headers;
}

function requestBody(raw: string): JsonObject {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch {
    throw new GatewayError(400, "invalid_request", "Request body must be valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new GatewayError(400, "invalid_request", "Request body must be a JSON object.");
  }
  return parsed as JsonObject;
}

async function callUpstream(
  provider: ResolvedModel["provider"],
  endpoint: string,
  body: JsonObject,
  inbound: Request,
): Promise<Response> {
  const headers = upstreamHeaders(provider);
  if (body.stream === true) headers.set("accept", "text/event-stream");
  const beta = inbound.headers.get("anthropic-beta");
  if (provider.protocol === "anthropic" && beta) headers.set("anthropic-beta", beta);
  const idempotencyKey = inbound.headers.get("idempotency-key");
  if (idempotencyKey) headers.set("idempotency-key", idempotencyKey);
  return fetchUpstream(provider, endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: inbound.signal,
  });
}

async function fetchUpstream(
  provider: ResolvedModel["provider"],
  endpoint: string,
  init: RequestInit,
): Promise<Response> {
  try {
    const upstream = await fetch(upstreamUrl(provider, endpoint), {
      ...init,
      redirect: "manual",
    });
    if (upstream.status >= 300 && upstream.status < 400) {
      const location = upstream.headers.get("location");
      throw new GatewayError(
        502,
        "upstream_redirect",
        location
          ? `Upstream redirected ${endpoint} to ${location}`
          : `Upstream redirected ${endpoint} without a Location header.`,
      );
    }
    return upstream;
  } catch (error) {
    if (error instanceof GatewayError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new GatewayError(
      502,
      "upstream_connection_error",
      `Unable to reach upstream ${endpoint}: ${detail.slice(0, 200)}`,
    );
  }
}

async function translatedUpstreamError(upstream: Response, protocol: ClientProtocol): Promise<Response> {
  const raw = await upstream.text();
  let parsed: JsonObject = {};
  try { parsed = record(JSON.parse(raw)); } catch { /* use status text */ }
  const nested = record(parsed.error);
  const message = String(nested.message ?? parsed.message ?? upstream.statusText ?? "Upstream request failed.");
  const type = String(nested.type ?? "upstream_error");
  return errorResponse(protocol, upstream.status, type, message);
}

async function nativeForward(
  request: Request,
  endpoint: Endpoint,
  body: JsonObject,
  rawBody: string,
  resolved: ResolvedModel,
): Promise<Response> {
  const endpointPath = endpoint === "chat" ? "/chat/completions" : endpoint === "responses" ? "/responses" : "/messages";
  const headers = upstreamHeaders(resolved.provider);
  if (body.stream === true) headers.set("accept", "text/event-stream");
  const beta = request.headers.get("anthropic-beta");
  if (resolved.provider.protocol === "anthropic" && beta) headers.set("anthropic-beta", beta);
  const idempotencyKey = request.headers.get("idempotency-key");
  if (idempotencyKey) headers.set("idempotency-key", idempotencyKey);
  const outgoingBody = resolved.alias === resolved.upstream
    ? rawBody
    : JSON.stringify({ ...body, model: resolved.upstream });
  const upstream = await fetchUpstream(resolved.provider, endpointPath, {
    method: "POST",
    headers,
    body: outgoingBody,
    signal: request.signal,
  });
  const responseHeaders = cleanResponseHeaders(upstream, body.stream === true);
  responseHeaders.set("x-gateway-conversion", "native (lossless)");
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}

async function handleOpenAIChat(
  request: Request,
  body: JsonObject,
  rawBody: string,
  resolved: ResolvedModel,
): Promise<Response> {
  if (resolved.provider.protocol === "openai") {
    return nativeForward(request, "chat", body, rawBody, resolved);
  }

  const dropped = droppedFields(body, OPENAI_ONLY_FIELDS);
  const converted = openAIChatToAnthropic(body, resolved.upstream);
  const upstream = await callUpstream(resolved.provider, "/messages", converted, request);
  if (!upstream.ok) return translatedUpstreamError(upstream, "openai");
  if (body.stream === true) {
    if (!upstream.body) throw new GatewayError(502, "upstream_error", "Upstream returned no stream body.");
    return new Response(anthropicStreamToOpenAIChat(upstream.body, resolved.alias), {
      headers: markLossy(cleanResponseHeaders(upstream, true), "openai->anthropic", dropped),
    });
  }
  return jsonResponse(
    anthropicResponseToOpenAIChat(record(await upstream.json()), resolved.alias),
    upstream.status,
    markLossy(new Headers(), "openai->anthropic", dropped),
  );
}

async function handleOpenAIResponses(
  request: Request,
  body: JsonObject,
  rawBody: string,
  resolved: ResolvedModel,
): Promise<Response> {
  if (resolved.provider.protocol === "openai") {
    return nativeForward(request, "responses", body, rawBody, resolved);
  }
  if (body.stream === true) {
    throw new GatewayError(
      400,
      "unsupported_feature",
      "Streaming OpenAI Responses→Anthropic conversion is not implemented. Use /openai/v1/chat/completions or stream=false.",
    );
  }
  const dropped = droppedFields(body, OPENAI_RESPONSES_ONLY_FIELDS);
  const converted = openAIResponsesToAnthropic(body, resolved.upstream);
  const upstream = await callUpstream(resolved.provider, "/messages", converted, request);
  if (!upstream.ok) return translatedUpstreamError(upstream, "openai");
  return jsonResponse(
    anthropicResponseToOpenAIResponses(record(await upstream.json()), resolved.alias),
    upstream.status,
    markLossy(new Headers(), "openai-responses->anthropic", dropped),
  );
}

async function handleAnthropicMessages(
  request: Request,
  body: JsonObject,
  rawBody: string,
  resolved: ResolvedModel,
): Promise<Response> {
  if (resolved.provider.protocol === "anthropic") {
    return nativeForward(request, "messages", body, rawBody, resolved);
  }

  const dropped = droppedFields(body, ANTHROPIC_ONLY_FIELDS);
  const converted = anthropicToOpenAIChat(body, resolved.upstream);
  const upstream = await callUpstream(resolved.provider, "/chat/completions", converted, request);
  if (!upstream.ok) return translatedUpstreamError(upstream, "anthropic");
  if (body.stream === true) {
    if (!upstream.body) throw new GatewayError(502, "upstream_error", "Upstream returned no stream body.");
    return new Response(openAIChatStreamToAnthropic(upstream.body, resolved.alias), {
      headers: markLossy(cleanResponseHeaders(upstream, true), "anthropic->openai", dropped),
    });
  }
  return jsonResponse(
    openAIChatResponseToAnthropic(record(await upstream.json()), resolved.alias),
    upstream.status,
    markLossy(new Headers(), "anthropic->openai", dropped),
  );
}

async function handleRequest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname.startsWith("/admin/api/")) return handleAdminApi(request, env);
  if (request.method === "GET" && (url.pathname === "/admin" || url.pathname === "/admin/")) {
    return env.ASSETS.fetch(new Request(new URL("/admin/index.html", url.origin).toString(), { headers: request.headers }));
  }
  if (request.method === "GET" && url.pathname.startsWith("/admin/")) {
    return env.ASSETS.fetch(request);
  }
  if (request.method === "GET" && (url.pathname === "/chat" || url.pathname === "/chat/")) {
    return env.ASSETS.fetch(new Request(new URL("/chat/index.html", url.origin).toString(), { headers: request.headers }));
  }
  if (request.method === "GET" && url.pathname.startsWith("/chat/")) {
    return env.ASSETS.fetch(request);
  }
  if (request.method === "GET" && url.pathname === "/") {
    return jsonResponse({
      service: "dual-protocol-llm-gateway",
      openai_base_url: `${url.origin}/openai/v1`,
      anthropic_base_url: `${url.origin}/anthropic`,
      admin_url: `${url.origin}/admin/`,
      chat_url: `${url.origin}/chat/`,
      endpoints: [
        "POST /openai/v1/chat/completions",
        "POST /openai/v1/responses",
        "POST /anthropic/v1/messages",
      ],
    });
  }

  const route = pathRoute(url.pathname);
  const modelsProtocol = isModelsPath(url.pathname);
  const clientProtocol: ClientProtocol = route?.protocol ?? modelsProtocol ?? "openai";
  const gatewayKey = await requireGatewayKey(request, env);
  ctx.waitUntil(env.DB.prepare("UPDATE gateway_keys SET last_used_at = ?1 WHERE id = ?2")
    .bind(Math.floor(Date.now() / 1000), gatewayKey.id).run());

  if (modelsProtocol && request.method === "GET") {
    return jsonResponse(modelList(
      await listEnabledModelAliases(env, gatewayKey.id),
      modelsProtocol,
      gatewayKey.name,
    ));
  }
  if (!route) return errorResponse(clientProtocol, 404, "not_found", "Unknown gateway endpoint.");
  if (request.method !== "POST") return errorResponse(clientProtocol, 405, "method_not_allowed", "Use POST for this endpoint.");

  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > 10 * 1024 * 1024) {
    throw new GatewayError(413, "request_too_large", "Request bodies are limited to 10 MiB by this gateway.");
  }
  const rawBody = await request.text();
  const body = requestBody(rawBody);
  const resolved = await resolveModelFromDb(env, body.model, gatewayKey.id);

  if (route.endpoint === "chat") return handleOpenAIChat(request, body, rawBody, resolved);
  if (route.endpoint === "responses") return handleOpenAIResponses(request, body, rawBody, resolved);
  return handleAnthropicMessages(request, body, rawBody, resolved);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method === "OPTIONS") return corsPreflight(request);
    const route = pathRoute(new URL(request.url).pathname);
    const protocol: ClientProtocol = route?.protocol ?? "openai";
    try {
      return withCors(await handleRequest(request, env, ctx), request);
    } catch (error) {
      if (error instanceof GatewayError) {
        return withCors(errorResponse(protocol, error.status, error.code, error.message), request);
      }
      console.error("gateway_error", error instanceof Error ? error.message : String(error));
      return withCors(errorResponse(protocol, 500, "gateway_error", "Internal gateway error."), request);
    }
  },
} satisfies ExportedHandler<Env>;
