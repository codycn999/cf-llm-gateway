import type { ProviderConfig } from "./types";

export function upstreamUrl(provider: ProviderConfig, endpoint: string): string {
  let base = provider.baseUrl.replace(/\/+$/, "");
  // Anthropic-compatible services such as DeepSeek publish an SDK-style base
  // URL ending in /anthropic. Anthropic SDKs append /v1 before the resource,
  // while this gateway otherwise expects a versioned API base URL.
  if (provider.protocol === "anthropic" && /\/anthropic$/i.test(base)) base += "/v1";
  const normalizedEndpoint = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
  return `${base}${normalizedEndpoint}`;
}

export function upstreamHeaders(provider: ProviderConfig): Headers {
  const headers = new Headers(provider.headers);
  headers.set("content-type", "application/json");
  headers.set("accept", "application/json");
  if (provider.protocol === "openai") {
    headers.set("authorization", `Bearer ${provider.apiKey}`);
  } else {
    headers.set("x-api-key", provider.apiKey);
    headers.set("anthropic-version", provider.anthropicVersion ?? "2023-06-01");
  }
  return headers;
}
