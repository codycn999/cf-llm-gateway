import { describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret, hashGatewayToken, randomSecret } from "../src/crypto";

const ROOT_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const PEPPER = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

describe("runtime credential protection", () => {
  it("encrypts and decrypts a provider key with associated data", async () => {
    const encrypted = await encryptSecret("sk-provider-secret", ROOT_KEY, "provider:one:protocol:openai:key-version:1");
    expect(encrypted.ciphertext).not.toContain("provider-secret");
    expect(encrypted.hint).toBe("••••cret");
    await expect(decryptSecret(
      encrypted.ciphertext,
      encrypted.nonce,
      ROOT_KEY,
      "provider:one:protocol:openai:key-version:1",
    )).resolves.toBe("sk-provider-secret");
  });

  it("rejects ciphertext moved to a different provider context", async () => {
    const encrypted = await encryptSecret("sk-provider-secret", ROOT_KEY, "provider:one:protocol:openai:key-version:1");
    await expect(decryptSecret(
      encrypted.ciphertext,
      encrypted.nonce,
      ROOT_KEY,
      "provider:two:protocol:openai:key-version:1",
    )).rejects.toThrow(/Unable to decrypt/);
  });

  it("hashes gateway tokens deterministically without storing them", async () => {
    const first = await hashGatewayToken("sk-gw-example", PEPPER);
    const second = await hashGatewayToken("sk-gw-example", PEPPER);
    expect(first).toBe(second);
    expect(first).not.toContain("sk-gw-example");
    expect(randomSecret("sk-gw-")).toMatch(/^sk-gw-[A-Za-z0-9_-]+$/);
  });
});
