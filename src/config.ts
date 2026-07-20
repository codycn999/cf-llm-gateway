import type { ProviderConfig } from "./types";

export function upstreamUrl(provider: ProviderConfig, endpoint: string): string {
  const base = provider.baseUrl.replace(/\/+$/, "");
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
