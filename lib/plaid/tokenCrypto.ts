import { createCipheriv, createDecipheriv, randomBytes } from "crypto";

/**
 * Plaid access tokens at rest: AES-256-GCM under PLAID_TOKEN_KEY.
 *
 * An access token reads every transaction in a bank login, indefinitely, so
 * it is never stored in the clear and never leaves the server. Neon holding
 * only ciphertext means a database dump alone can't read anyone's bank.
 *
 * PLAID_TOKEN_KEY is 32 random bytes, base64 — generate it with
 *   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
 * Changing it makes every stored token unreadable: each bank has to be
 * connected again.
 *
 * Format: "v1." + base64url(iv[12] ‖ tag[16] ‖ ciphertext).
 */

function key(): Buffer {
  const raw = process.env.PLAID_TOKEN_KEY ?? "";
  const buf = Buffer.from(raw, "base64");
  if (buf.length !== 32) throw new Error("PLAID_TOKEN_KEY must be 32 bytes, base64-encoded");
  return buf;
}

export function encryptToken(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `v1.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")}`;
}

export function decryptToken(stored: string): string {
  if (!stored.startsWith("v1.")) throw new Error("Unrecognized token format");
  const data = Buffer.from(stored.slice(3), "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key(), data.subarray(0, 12));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8");
}
