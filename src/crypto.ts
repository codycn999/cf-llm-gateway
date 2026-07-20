import { GatewayError } from "./types";

export interface EncryptedSecret {
  ciphertext: string;
  nonce: string;
  keyVersion: number;
  hint: string;
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64Url(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  let binary: string;
  try { binary = atob(padded); } catch {
    throw new GatewayError(500, "invalid_configuration", "A cryptographic root key is not valid base64url.");
  }
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function importAesKey(encoded: string): Promise<CryptoKey> {
  const raw = decodeBase64Url(encoded);
  if (raw.byteLength !== 32) {
    throw new GatewayError(500, "invalid_configuration", "CONFIG_ENCRYPTION_KEY must decode to 32 bytes.");
  }
  return crypto.subtle.importKey("raw", arrayBuffer(raw), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function importHmacKey(encoded: string): Promise<CryptoKey> {
  const raw = decodeBase64Url(encoded);
  if (raw.byteLength < 32) {
    throw new GatewayError(500, "invalid_configuration", "TOKEN_PEPPER must decode to at least 32 bytes.");
  }
  return crypto.subtle.importKey("raw", arrayBuffer(raw), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

function additionalData(value: string): ArrayBuffer {
  return arrayBuffer(new TextEncoder().encode(value));
}

export async function encryptSecret(
  plaintext: string,
  rootKey: string,
  context: string,
): Promise<EncryptedSecret> {
  const key = await importAesKey(rootKey);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: arrayBuffer(nonce), additionalData: additionalData(context), tagLength: 128 },
    key,
    arrayBuffer(new TextEncoder().encode(plaintext)),
  );
  return {
    ciphertext: encodeBase64Url(new Uint8Array(encrypted)),
    nonce: encodeBase64Url(nonce),
    keyVersion: 1,
    hint: plaintext.length <= 4 ? "••••" : `••••${plaintext.slice(-4)}`,
  };
}

export async function decryptSecret(
  ciphertext: string,
  nonce: string,
  rootKey: string,
  context: string,
): Promise<string> {
  try {
    const key = await importAesKey(rootKey);
    const decrypted = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: arrayBuffer(decodeBase64Url(nonce)),
        additionalData: additionalData(context),
        tagLength: 128,
      },
      key,
      arrayBuffer(decodeBase64Url(ciphertext)),
    );
    return new TextDecoder().decode(decrypted);
  } catch (error) {
    if (error instanceof GatewayError) throw error;
    throw new GatewayError(500, "credential_decryption_failed", "Unable to decrypt the selected provider credential.");
  }
}

export async function hashGatewayToken(token: string, pepper: string): Promise<string> {
  const key = await importHmacKey(pepper);
  const signature = await crypto.subtle.sign("HMAC", key, arrayBuffer(new TextEncoder().encode(token)));
  return encodeBase64Url(new Uint8Array(signature));
}

export function randomSecret(prefix: string, bytes = 24): string {
  return `${prefix}${encodeBase64Url(crypto.getRandomValues(new Uint8Array(bytes)))}`;
}
