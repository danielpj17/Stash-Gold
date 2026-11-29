#!/usr/bin/env node
/**
 * Re-encrypt every stored Plaid access token — and every saved
 * bring-your-own Plaid secret (plaid_credentials) — under a new PLAID_TOKEN_KEY,
 * so rotating the key doesn't mean reconnecting every bank (each reconnect
 * uses one of the Trial plan's 10 connections, and Disconnect itself needs a
 * readable token to tell Plaid).
 *
 *   PLAID_TOKEN_KEY_OLD=<current key> PLAID_TOKEN_KEY_NEW=<new key> \
 *     node scripts/rotate-plaid-token-key.mjs            # dry run: checks every token decrypts
 *   ... node scripts/rotate-plaid-token-key.mjs --apply  # writes
 *
 * Then set PLAID_TOKEN_KEY to the new key in Vercel (and .env.local) and
 * redeploy. Between --apply and the redeploy, syncs fail with
 * token_key_invalid and retry on their own afterwards.
 *
 * Same format as lib/plaid/tokenCrypto.ts: "v1." + base64url(iv ‖ tag ‖ ciphertext).
 * Operator tool: it touches every scope's rows, like check-schema. It never
 * prints a token. DATABASE_URL comes from the env, .env.local or .env.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";

function loadDatabaseUrl() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  for (const file of [".env.local", ".env"]) {
    try {
      const match = readFileSync(file, "utf8").match(/^DATABASE_URL[ \t]*=[ \t]*(.*)$/m);
      const value = match?.[1].trim().replace(/^["']|["']$/g, "");
      if (value) return value;
    } catch {
      /* file absent */
    }
  }
  return null;
}

function keyFrom(name) {
  const buf = Buffer.from(process.env[name] ?? "", "base64");
  if (buf.length !== 32) {
    console.error(`${name} must be 32 bytes, base64-encoded.`);
    process.exit(1);
  }
  return buf;
}

function decrypt(stored, key) {
  if (!stored.startsWith("v1.")) throw new Error("unrecognized format");
  const data = Buffer.from(stored.slice(3), "base64url");
  const d = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
  d.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([d.update(data.subarray(28)), d.final()]).toString("utf8");
}

function encrypt(plain, key) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `v1.${Buffer.concat([iv, c.getAuthTag(), body]).toString("base64url")}`;
}

async function main() {
  const apply = process.argv.includes("--apply");
  const url = loadDatabaseUrl();
  if (!url) {
    console.error("DATABASE_URL is not set (checked env, .env.local, .env).");
    process.exit(1);
  }
  const oldKey = keyFrom("PLAID_TOKEN_KEY_OLD");
  const newKey = keyFrom("PLAID_TOKEN_KEY_NEW");
  if (oldKey.equals(newKey)) {
    console.error("The old and new keys are the same.");
    process.exit(1);
  }

  const sql = neon(url);
  const rows = await sql`
    SELECT user_id, id, institution_name, access_token_enc FROM plaid_items
     WHERE removed_at IS NULL AND access_token_enc <> ''
  `;
  let ok = 0;
  let failed = 0;
  for (const row of rows) {
    const label = `${row.institution_name ?? "Bank"} (${row.id})`;
    let next;
    try {
      next = encrypt(decrypt(row.access_token_enc, oldKey), newKey);
    } catch {
      console.error(`  ✗ ${label}: doesn't decrypt with the OLD key — left unchanged`);
      failed += 1;
      continue;
    }
    if (apply) {
      // Only if nothing re-wrote it since the read (a reconnect, say).
      const updated = await sql`
        UPDATE plaid_items SET access_token_enc = ${next}
         WHERE user_id = ${row.user_id} AND id = ${row.id} AND access_token_enc = ${row.access_token_enc}
        RETURNING id
      `;
      if (updated.length === 0) {
        console.error(`  ✗ ${label}: changed while running — run again`);
        failed += 1;
        continue;
      }
    }
    console.log(`  ✓ ${label}`);
    ok += 1;
  }
  console.log(`${apply ? "Re-encrypted" : "Would re-encrypt"} ${ok} of ${rows.length} connection(s).`);

  // Saved bring-your-own Plaid secrets are under the same key.
  const creds = await sql`SELECT user_id, client_id, secret_enc FROM plaid_credentials`;
  let credsOk = 0;
  for (const row of creds) {
    const label = `own Plaid keys ••••${String(row.client_id).slice(-4)}`;
    let next;
    try {
      next = encrypt(decrypt(row.secret_enc, oldKey), newKey);
    } catch {
      console.error(`  ✗ ${label}: doesn't decrypt with the OLD key — left unchanged`);
      failed += 1;
      continue;
    }
    if (apply) {
      const updated = await sql`
        UPDATE plaid_credentials SET secret_enc = ${next}
         WHERE user_id = ${row.user_id} AND secret_enc = ${row.secret_enc}
        RETURNING user_id
      `;
      if (updated.length === 0) {
        console.error(`  ✗ ${label}: changed while running — run again`);
        failed += 1;
        continue;
      }
    }
    console.log(`  ✓ ${label}`);
    credsOk += 1;
  }
  console.log(`${apply ? "Re-encrypted" : "Would re-encrypt"} ${credsOk} of ${creds.length} saved Plaid secret(s).`);
  if (!apply && ok + credsOk > 0) console.log("Dry run only. Add --apply to write.");
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
