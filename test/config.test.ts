import { describe, expect, it } from "vitest";
import { upstreamUrl } from "../src/config";
import type { ProviderConfig } from "../src/types";

function provider(protocol: ProviderConfig["protocol"], baseUrl: string): ProviderConfig {
  return { id: "test", protocol, baseUrl, apiKey: "key", models: [] };
}

describe("upstream URL construction", () => {
  it("adds the Anthropic API version for SDK-style compatibility URLs", () => {
    expect(upstreamUrl(provider("anthropic", "https://api.deepseek.com/anthropic"), "/messages"))
      .toBe("https://api.deepseek.com/anthropic/v1/messages");
  });

  it("does not duplicate an explicitly configured API version", () => {
    expect(upstreamUrl(provider("anthropic", "https://api.example/anthropic/v1"), "/models"))
      .toBe("https://api.example/anthropic/v1/models");
  });
});
