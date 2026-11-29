/**
 * The Plaid API, server-side only. Plain `fetch` against Plaid's REST
 * endpoints — the handful of calls Stash makes don't justify the SDK.
 *
 * Every call takes the CREDENTIALS to use (lib/plaid/credentials.ts): this
 * deployment's own keys, or a scope's own keys (bring-your-own). A connection's
 * access token only works with the client_id that created it, so each
 * connection records which it used (`plaid_items.uses_own_keys`).
 *
 * NEVER log a response body or a secret: transactions are bank data, and an
 * error's message can quote it. Errors carry Plaid's code and request id only.
 */

const BASE_URLS: Record<PlaidEnv, string> = {
  production: "https://production.plaid.com",
  sandbox: "https://sandbox.plaid.com",
};

export type PlaidEnv = "production" | "sandbox";

export type PlaidCreds = {
  clientId: string;
  secret: string;
  env: PlaidEnv;
  /** Whose keys: this deployment's (env vars) or the scope's own (plaid_credentials). */
  source: "deployment" | "own";
};

export class PlaidApiError extends Error {
  constructor(
    readonly status: number,
    readonly errorType: string | null,
    readonly errorCode: string | null,
    readonly requestId: string | null,
  ) {
    super(`Plaid ${errorType ?? "error"}${errorCode ? `: ${errorCode}` : ""} (HTTP ${status})`);
    this.name = "PlaidApiError";
  }
}

/** Codes that mean the person has to sign in to their bank again (Link update mode). */
export const LOGIN_REQUIRED_CODES = new Set([
  "ITEM_LOGIN_REQUIRED",
  "PENDING_EXPIRATION",
  "PENDING_DISCONNECT",
  "INVALID_CREDENTIALS",
  "INSUFFICIENT_CREDENTIALS",
  "USER_PERMISSION_REVOKED",
  "ACCESS_NOT_GRANTED",
]);

export async function plaidPost<T>(creds: PlaidCreds, path: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${BASE_URLS[creds.env]}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Plaid-Version": "2020-09-14" },
    body: JSON.stringify({ client_id: creds.clientId, secret: creds.secret, ...body }),
    signal: AbortSignal.timeout(25_000),
    cache: "no-store",
  });

  let json: Record<string, unknown> = {};
  try {
    json = (await res.json()) as Record<string, unknown>;
  } catch {
    // Non-JSON (a proxy error page). Reported by status alone.
  }
  if (!res.ok) {
    const str = (v: unknown) => (typeof v === "string" ? v : null);
    throw new PlaidApiError(res.status, str(json.error_type), str(json.error_code), str(json.request_id));
  }
  return json as T;
}

// ---- the calls Stash makes -------------------------------------------------

export type PlaidAccount = {
  account_id: string;
  name: string | null;
  official_name: string | null;
  mask: string | null;
  type: string | null;
  subtype: string | null;
};

export async function createLinkToken(
  creds: PlaidCreds,
  input: {
    /** The PERSON (actorId): Plaid's end-user id. An opaque UUID, no personal data. */
    clientUserId: string;
    webhook: string | null;
    redirectUri: string | null;
    /** Set for update mode (re-sign-in to an existing connection). */
    accessToken?: string;
  },
): Promise<string> {
  const body: Record<string, unknown> = {
    client_name: "Stash",
    language: "en",
    country_codes: ["US"],
    user: { client_user_id: input.clientUserId },
  };
  if (input.webhook) body.webhook = input.webhook;
  if (input.redirectUri) body.redirect_uri = input.redirectUri;
  if (input.accessToken) {
    body.access_token = input.accessToken;
  } else {
    body.products = ["transactions"];
    // Only lines posted from the connection day on are recorded, so a short
    // history is all that's needed (and the least data to hold).
    body.transactions = { days_requested: 30 };
  }
  const res = await plaidPost<{ link_token: string }>(creds, "/link/token/create", body);
  return res.link_token;
}

export async function exchangePublicToken(
  creds: PlaidCreds,
  publicToken: string,
): Promise<{ accessToken: string; itemId: string }> {
  const res = await plaidPost<{ access_token: string; item_id: string }>(creds, "/item/public_token/exchange", {
    public_token: publicToken,
  });
  return { accessToken: res.access_token, itemId: res.item_id };
}

export async function getAccounts(
  creds: PlaidCreds,
  accessToken: string,
): Promise<{ accounts: PlaidAccount[]; institutionId: string | null }> {
  const res = await plaidPost<{ accounts: PlaidAccount[]; item: { institution_id?: string | null } }>(
    creds,
    "/accounts/get",
    { access_token: accessToken },
  );
  return { accounts: res.accounts ?? [], institutionId: res.item?.institution_id ?? null };
}

export async function getInstitutionName(creds: PlaidCreds, institutionId: string): Promise<string | null> {
  try {
    const res = await plaidPost<{ institution: { name?: string } }>(creds, "/institutions/get_by_id", {
      institution_id: institutionId,
      country_codes: ["US"],
    });
    return res.institution?.name ?? null;
  } catch {
    return null; // a display name only
  }
}

export async function getItemError(creds: PlaidCreds, accessToken: string): Promise<string | null> {
  const res = await plaidPost<{ item: { error?: { error_code?: string } | null } }>(creds, "/item/get", {
    access_token: accessToken,
  });
  return res.item?.error?.error_code ?? null;
}

export async function removeItem(creds: PlaidCreds, accessToken: string): Promise<void> {
  await plaidPost(creds, "/item/remove", { access_token: accessToken });
}

export type SyncPage<T> = {
  added: T[];
  modified: T[];
  removed: Array<{ transaction_id: string }>;
  accounts: PlaidAccount[];
  next_cursor: string;
  has_more: boolean;
};

export async function syncTransactions<T>(creds: PlaidCreds, accessToken: string, cursor: string | null): Promise<SyncPage<T>> {
  return plaidPost<SyncPage<T>>(creds, "/transactions/sync", {
    access_token: accessToken,
    ...(cursor ? { cursor } : {}),
    count: 250,
    options: { include_original_description: true },
  });
}
