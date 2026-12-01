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

import type { PlaidHoldingsResponse } from "@/lib/plaid/investments";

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
    /**
     * Plaid's own sentence about what it refused ("redirect_uri must be …").
     * Kept OUT of `message`, so `errorMessage(err)` never logs it. Only the
     * setup checks show it, to the person whose keys or settings were just
     * checked (/api/plaid/credentials, /api/plaid/link-token): there it names
     * the field to fix, and there is no bank data in the request.
     */
    readonly plaidMessage: string | null = null,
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
    throw new PlaidApiError(
      res.status,
      str(json.error_type),
      str(json.error_code),
      str(json.request_id),
      (str(json.error_message) ?? str(json.display_message))?.slice(0, 300) ?? null,
    );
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

/**
 * Does this connection have Transactions? `products` is Plaid's list, stored
 * on the connection (migration 017); NULL — every connection made before
 * brokerages could connect on their own — was made for transactions.
 */
export function readsTransactions(products: string[] | null | undefined): boolean {
  return !products || products.includes("transactions");
}

/** Link-token errors that mean "this Plaid account can't ask for that product". */
export const PRODUCT_REFUSED_CODES = new Set(["INVALID_PRODUCT", "PRODUCT_NOT_ENABLED", "PRODUCTS_NOT_SUPPORTED", "INVALID_FIELD"]);

export async function createLinkToken(
  creds: PlaidCreds,
  input: {
    /** The PERSON (actorId): Plaid's end-user id. An opaque UUID, no personal data. */
    clientUserId: string;
    webhook: string | null;
    redirectUri: string | null;
    /** Set for update mode (re-sign-in to an existing connection). */
    accessToken?: string;
    /**
     * Update mode only: products the person is asked to share on top of what
     * the connection already shares — `["investments"]` when a brokerage
     * connected for transactions hasn't shared its holdings.
     */
    additionalConsentedProducts?: string[];
    /**
     * A new connection: "bank" (Transactions, the default — and consent to
     * read holdings, so a brokerage that also has transactions needs no
     * second sign-in), or "brokerage" (Investments only, so a brokerage
     * Plaid has no transactions for is listed at all).
     */
    kind?: "bank" | "brokerage";
    /** "bank" only: false leaves out the holdings consent (a Plaid account without Investments). */
    investmentsConsent?: boolean;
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
    if (input.additionalConsentedProducts?.length) body.additional_consented_products = input.additionalConsentedProducts;
  } else if (input.kind === "brokerage") {
    body.products = ["investments"];
  } else {
    body.products = ["transactions"];
    // Only lines posted from the connection day on are recorded, so a short
    // history is all that's needed (and the least data to hold).
    body.transactions = { days_requested: 30 };
    // Consent only: it hides no bank, bills nothing until holdings are read,
    // and holdings are read only for investment accounts (lib/plaid/holdings.ts).
    if (input.investmentsConsent !== false) body.additional_consented_products = ["investments"];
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
): Promise<{ accounts: PlaidAccount[]; institutionId: string | null; products: string[] | null }> {
  const res = await plaidPost<{
    accounts: PlaidAccount[];
    item: { institution_id?: string | null; products?: string[] | null };
  }>(creds, "/accounts/get", { access_token: accessToken });
  return {
    accounts: res.accounts ?? [],
    institutionId: res.item?.institution_id ?? null,
    products: Array.isArray(res.item?.products) ? res.item.products.map(String) : null,
  };
}

export type PlaidBalance = {
  account_id: string;
  balances: {
    /** Bank: the ledger balance. Card: what's owed. */
    current: number | null;
    available: number | null;
    limit: number | null;
    iso_currency_code: string | null;
    last_updated_datetime?: string | null;
  };
};

/**
 * The balances Plaid last fetched for a connection (/accounts/get — free, and
 * as fresh as Plaid's last update, usually within the day). Not the paid
 * real-time Balance product.
 */
export async function getBalances(creds: PlaidCreds, accessToken: string): Promise<PlaidBalance[]> {
  const res = await plaidPost<{ accounts: PlaidBalance[] }>(creds, "/accounts/get", { access_token: accessToken });
  return res.accounts ?? [];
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

/**
 * A connection's state at Plaid: its error, if any, and when Plaid last got
 * transactions from the bank itself — each bank's real update rhythm.
 */
export async function getItemStatus(
  creds: PlaidCreds,
  accessToken: string,
): Promise<{ errorCode: string | null; lastSuccessfulUpdate: string | null }> {
  const res = await plaidPost<{
    item: { error?: { error_code?: string } | null };
    status?: { transactions?: { last_successful_update?: string | null } | null } | null;
  }>(creds, "/item/get", { access_token: accessToken });
  return {
    errorCode: res.item?.error?.error_code ?? null,
    lastSuccessfulUpdate: res.status?.transactions?.last_successful_update ?? null,
  };
}

/** Error codes meaning "this bank (or plan) doesn't allow on-demand checks" — not a broken connection. */
export const REFRESH_UNSUPPORTED_CODES = new Set([
  "PRODUCTS_NOT_SUPPORTED", // Capital One credit cards
  "PRODUCT_NOT_ENABLED",
  "INVALID_PRODUCT",
  "ADDITION_LIMIT_EXCEEDED",
]);

/**
 * Ask Plaid to check the bank NOW instead of on its schedule (1–4 times a
 * day). Asynchronous: new lines arrive through the SYNC_UPDATES_AVAILABLE
 * webhook when Plaid has them. Free on the Trial plan; billed per call on
 * paid plans, so each connection has an off switch (`auto_refresh`). Plaid
 * allows 2 a minute per connection. lib/plaid/refresh.ts paces it.
 */
export async function refreshTransactions(creds: PlaidCreds, accessToken: string): Promise<void> {
  await plaidPost(creds, "/transactions/refresh", { access_token: accessToken });
}

/**
 * What a connection's investment accounts hold (/investments/holdings/get).
 * Plaid's figures as of its last update from the brokerage — at least once
 * each market day, mostly overnight. Calling it on a connection made for
 * transactions adds Investments to it, if the person's consent covers that
 * (else ADDITIONAL_CONSENT_REQUIRED: see lib/plaid/investments.ts).
 */
export async function getInvestmentHoldings(creds: PlaidCreds, accessToken: string): Promise<PlaidHoldingsResponse> {
  return plaidPost<PlaidHoldingsResponse>(creds, "/investments/holdings/get", { access_token: accessToken });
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
