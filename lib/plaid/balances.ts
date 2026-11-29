import type { Sql } from "@/lib/db";
import { errorMessage } from "@/lib/logError";
import { getBalances, PlaidApiError, type PlaidBalance, type PlaidCreds } from "@/lib/plaid/client";

/**
 * Account balances from the bank feed — the source of truth for every
 * account a connection feeds (services/accountBalancesService.ts
 * `computeAccountBalances`). Stored on each sync and each Settings visit
 * (migration 012) so pages never call Plaid themselves.
 *
 * Plaid's figure is the bank's own as of Plaid's last update (usually within
 * the day). It is "current", the posted balance: a pending charge is in it
 * only once it posts. Past `STALE_DAYS` (a connection that needs signing in
 * again stops updating), Stash falls back to its own count and says so.
 */

export const BANK_BALANCE_STALE_DAYS = 3;

/** One stored balance, already in Stash's sign. */
export type BankBalance = {
  /** Stash's sign: what you have is positive, what you owe negative. */
  balance: number;
  /** The bank's own figures, its own sign (a card's `current` is what's owed). */
  current: number;
  available: number | null;
  limit: number | null;
  /** Plaid account type: "depository", "credit", "loan", "investment", … */
  type: string | null;
  asOf: string;
  institution: string | null;
  mask: string | null;
  /** Older than BANK_BALANCE_STALE_DAYS: shown, but not used as the balance. */
  stale: boolean;
};

/** The bank's sign → Stash's: a card or loan's balance is what's owed. */
export function toStashSign(type: string | null, current: number): number {
  const owed = type === "credit" || type === "loan";
  return Math.round((owed ? -current : current) * 100) / 100;
}

export type StoredBalanceRow = {
  financial_account_id: string | null;
  type: string | null;
  balance_current: string | number | null;
  balance_available: string | number | null;
  balance_limit: string | number | null;
  balance_currency: string | null;
  balance_as_of: string | Date | null;
  institution_name: string | null;
  mask: string | null;
};

function num(v: string | number | null): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * PURE. Stored rows → one balance per Stash account. The same card through
 * two logins feeds one account twice; the fresher figure wins. Non-USD
 * balances are left out (Stash has no currency conversion).
 */
export function pickBankBalances(rows: StoredBalanceRow[], now = Date.now()): Record<string, BankBalance> {
  const out: Record<string, BankBalance> = {};
  for (const r of rows) {
    const current = num(r.balance_current);
    if (!r.financial_account_id || current === null || !r.balance_as_of) continue;
    if (r.balance_currency && r.balance_currency !== "USD") continue;
    const asOf = (r.balance_as_of instanceof Date ? r.balance_as_of : new Date(r.balance_as_of)).toISOString();
    const id = String(r.financial_account_id);
    if (out[id] && out[id].asOf >= asOf) continue;
    out[id] = {
      balance: toStashSign(r.type, current),
      current,
      available: num(r.balance_available),
      limit: num(r.balance_limit),
      type: r.type,
      asOf,
      institution: r.institution_name,
      mask: r.mask,
      stale: now - Date.parse(asOf) > BANK_BALANCE_STALE_DAYS * 86_400_000,
    };
  }
  return out;
}

/**
 * Every live connection's stored balances, by Stash account. Never throws:
 * before migration 012 runs (or on any read failure) balances simply come
 * from Stash's own count, as they always have.
 */
export async function loadBankBalances(sql: Sql, userId: string): Promise<Record<string, BankBalance>> {
  try {
    const rows = (await sql`
      SELECT pa.financial_account_id, pa.type, pa.balance_current, pa.balance_available, pa.balance_limit,
             pa.balance_currency, pa.balance_as_of, i.institution_name, pa.mask
        FROM plaid_accounts pa
        JOIN plaid_items i ON i.user_id = pa.user_id AND i.id = pa.plaid_item_id
       WHERE pa.user_id = ${userId}
         AND i.removed_at IS NULL
         AND NOT pa.skip
         AND pa.financial_account_id IS NOT NULL
         AND pa.balance_current IS NOT NULL
    `) as StoredBalanceRow[];
    return pickBankBalances(rows);
  } catch (err) {
    console.error("plaid: loading balances failed", errorMessage(err));
    return {};
  }
}

/** Store what Plaid returned. Never throws (a balance is never worth failing a sync). */
export async function storeBalances(sql: Sql, userId: string, accounts: PlaidBalance[]): Promise<void> {
  try {
    for (const a of accounts) {
      const b = a.balances ?? ({} as PlaidBalance["balances"]);
      const asOf = b.last_updated_datetime && !Number.isNaN(Date.parse(b.last_updated_datetime)) ? b.last_updated_datetime : null;
      await sql`
        UPDATE plaid_accounts
           SET balance_current = ${b.current ?? null},
               balance_available = ${b.available ?? null},
               balance_limit = ${b.limit ?? null},
               balance_currency = ${b.iso_currency_code ?? null},
               balance_as_of = COALESCE(${asOf}::timestamptz, now())
         WHERE user_id = ${userId} AND account_id = ${a.account_id}
      `;
    }
  } catch (err) {
    console.error("plaid: storing balances failed", errorMessage(err));
  }
}

/** Fetch a connection's balances from Plaid (/accounts/get, free) and store them. */
export async function refreshBalances(sql: Sql, userId: string, creds: PlaidCreds, accessToken: string): Promise<void> {
  try {
    await storeBalances(sql, userId, await getBalances(creds, accessToken));
  } catch (err) {
    console.error("plaid: balance refresh failed", err instanceof PlaidApiError ? err.errorCode : "unknown error");
  }
}
