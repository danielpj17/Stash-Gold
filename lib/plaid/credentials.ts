import type { Sql } from "@/lib/db";
import type { PlaidCreds, PlaidEnv } from "@/lib/plaid/client";
import { decryptToken } from "@/lib/plaid/tokenCrypto";

/**
 * Whose Plaid keys a request uses. Server-only.
 *
 * Plaid's Trial plan allows 10 bank connections in TOTAL, and Stash lets
 * anyone sign up — so this deployment's own keys (PLAID_CLIENT_ID /
 * PLAID_SECRET) serve only the scopes whose OWNER signs in with an address in
 * PLAID_ALLOWED_EMAILS. A household member shares the owner's scope, so they
 * are covered with no entry of their own. Empty or unset = nobody: fail closed.
 *
 * Everyone else can bring their own: a free Plaid account of their own, its
 * keys saved under Settings → Bank connections (`plaid_credentials`, the
 * secret encrypted under PLAID_TOKEN_KEY like an access token). A scope with
 * its own keys always uses them for new connections.
 *
 * Environment (docs/plaid-setup.md):
 *   PLAID_TOKEN_KEY       required for the feature at all — encrypts access
 *                         tokens and saved secrets (lib/plaid/tokenCrypto.ts)
 *   PLAID_CLIENT_ID, PLAID_SECRET, PLAID_ENV   this deployment's keys (optional)
 *   PLAID_ALLOWED_EMAILS  comma-separated owner emails that may use them
 *   PLAID_REDIRECT_URI    the OAuth return page, the same for everyone
 */

/** The bank feed can run at all: there is a valid key to encrypt tokens with. */
export function tokenKeyConfigured(): boolean {
  const raw = process.env.PLAID_TOKEN_KEY ?? "";
  return raw.length > 0 && Buffer.from(raw, "base64").length === 32;
}

export function deploymentEnv(): PlaidEnv {
  return process.env.PLAID_ENV === "sandbox" ? "sandbox" : "production";
}

function deploymentCreds(): PlaidCreds | null {
  const clientId = (process.env.PLAID_CLIENT_ID ?? "").trim();
  const secret = (process.env.PLAID_SECRET ?? "").trim();
  if (!clientId || !secret) return null;
  return { clientId, secret, env: deploymentEnv(), source: "deployment" };
}

function allowedEmails(): Set<string> {
  return new Set(
    (process.env.PLAID_ALLOWED_EMAILS ?? "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** May this scope use the deployment's keys? Checked on the scope OWNER's email. */
export async function deploymentAllowed(sql: Sql, userId: string): Promise<boolean> {
  if (!deploymentCreds()) return false;
  const allowed = allowedEmails();
  if (allowed.size === 0) return false;
  const rows = (await sql`SELECT email FROM users WHERE id = ${userId}::uuid`) as Array<{ email: string | null }>;
  const email = (rows[0]?.email ?? "").trim().toLowerCase();
  return email !== "" && allowed.has(email);
}

type CredRow = { client_id: string; secret_enc: string; env: string };

export async function ownCredentials(sql: Sql, userId: string): Promise<PlaidCreds | null> {
  const rows = (await sql`
    SELECT client_id, secret_enc, env FROM plaid_credentials WHERE user_id = ${userId}::uuid
  `) as CredRow[];
  const r = rows[0];
  if (!r) return null;
  return {
    clientId: r.client_id,
    secret: decryptToken(r.secret_enc),
    env: r.env === "sandbox" ? "sandbox" : "production",
    source: "own",
  };
}

/** For a NEW connection: the scope's own keys if it has them, else the deployment's if allowed. */
export async function credentialsForNew(sql: Sql, userId: string): Promise<PlaidCreds | null> {
  const own = await ownCredentials(sql, userId);
  if (own) return own;
  return (await deploymentAllowed(sql, userId)) ? deploymentCreds() : null;
}

/**
 * For an EXISTING connection: the keys it was made with. A deployment-key
 * connection stops syncing if its scope is taken off the allow-list — but may
 * still be disconnected with them (`forRemoval`), so revoking it at Plaid is
 * always possible.
 */
export async function credentialsForItem(
  sql: Sql,
  userId: string,
  usesOwnKeys: boolean,
  opts: { forRemoval?: boolean } = {},
): Promise<PlaidCreds | null> {
  if (usesOwnKeys) return ownCredentials(sql, userId);
  if (opts.forRemoval) return deploymentCreds();
  return (await deploymentAllowed(sql, userId)) ? deploymentCreds() : null;
}

/** What Settings shows: which keys this scope would use, never a secret. */
export async function accessSummary(sql: Sql, userId: string) {
  const rows = (await sql`
    SELECT client_id, env, updated_at FROM plaid_credentials WHERE user_id = ${userId}::uuid
  `) as Array<{ client_id: string; env: string; updated_at: string }>;
  const own = rows[0]
    ? { clientIdHint: `••••${rows[0].client_id.slice(-4)}`, env: rows[0].env, updatedAt: rows[0].updated_at }
    : null;
  const deployment = await deploymentAllowed(sql, userId);
  return { own, deploymentAllowed: deployment, canConnect: own !== null || deployment };
}
