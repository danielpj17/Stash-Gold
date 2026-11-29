import type { Sql } from "@/lib/db";
import type { BankProfile } from "@/services/reconciliationService";

export const ACCOUNT_KINDS = [
  "checking",
  "savings",
  "credit_card",
  "cash",
  "brokerage",
  "other",
] as const;

export type AccountKind = (typeof ACCOUNT_KINDS)[number];

export type FinancialAccount = {
  id: string;
  name: string;
  kind: AccountKind;
  openingBalance: number;
  isActive: boolean;
  /** Where expenses land when none is specified (e.g. the iOS Shortcut). */
  isDefault: boolean;
  sortOrder: number;
  /**
   * Soft-deleted. Kept so reconciliation history — which references accounts
   * by id — can still resolve a name. Hidden from every picker and list.
   */
  isDeleted: boolean;
  /** Present once the user has confirmed a CSV mapping for this account. */
  csvProfile: StoredCsvProfile | null;
  /**
   * Email sync routing (migration 005): which parser's alerts belong here, and
   * the card's last four — or, for sources with no last four (Venmo), whose
   * inbox forwards them. All null until set in Manage Accounts.
   */
  alertSource: string | null;
  alertLast4: string | null;
  alertForwardedFrom: string | null;
  /** Also receives the source's alerts that name no account — Bill Pay (008). */
  alertUnnumbered: boolean;
  /**
   * Credit cards: the account this card's payments come from (009), so the
   * card's "payment received" email alone is a complete transfer.
   */
  paymentsFromAccountId: string | null;
  /** What an unanswered email purchase does after the timeout (migration 007). */
  unattendedAction: "keep_in_review" | "auto_guess";
};

export type StoredCsvProfile = {
  hasHeader: boolean;
  headerRowIndex: number;
  dateIndex: number | null;
  amountIndex: number | null;
  descriptionIndex: number | null;
  debitIndex: number | null;
  creditIndex: number | null;
  outflowIsPositive: boolean;
  deriveDateFromDescription: boolean;
  detectedAutomatically: boolean;
  sampleHeaders: string[];
};

export function normalizeAccountKind(value: unknown): AccountKind {
  const raw = String(value ?? "").trim();
  return (ACCOUNT_KINDS as readonly string[]).includes(raw) ? (raw as AccountKind) : "other";
}

/** Shape the parser wants. Returns null when the account has no confirmed mapping. */
export function toBankProfile(profile: StoredCsvProfile | null | undefined): BankProfile | null {
  if (!profile) return null;
  return {
    dateIndex: profile.dateIndex,
    amountIndex: profile.amountIndex,
    descriptionIndex: profile.descriptionIndex,
    debitIndex: profile.debitIndex,
    creditIndex: profile.creditIndex,
    deriveDateFromDescription: profile.deriveDateFromDescription,
  };
}

type AccountRow = {
  id: string;
  name: string;
  kind: string;
  opening_balance: string | number;
  is_active: boolean;
  is_default: boolean;
  sort_order: number;
  deleted_at: string | null;
  alert_source: string | null;
  alert_last4: string | null;
  alert_forwarded_from: string | null;
  alert_unnumbered: boolean | null;
  payments_from_account_id: string | null;
  unattended_action: string | null;
  has_header: boolean | null;
  header_row_index: number | null;
  date_index: number | null;
  amount_index: number | null;
  description_index: number | null;
  debit_index: number | null;
  credit_index: number | null;
  outflow_is_positive: boolean | null;
  derive_date_from_description: boolean | null;
  detected_automatically: boolean | null;
  sample_headers: unknown;
};

function mapRow(row: AccountRow): FinancialAccount {
  // date_index is NOT NULL-able in the profile table only when a profile row
  // exists; LEFT JOIN gives all-null when it doesn't.
  const hasProfile = row.has_header !== null;
  return {
    id: String(row.id),
    name: String(row.name),
    kind: normalizeAccountKind(row.kind),
    openingBalance: Number(row.opening_balance ?? 0),
    isActive: row.is_active !== false,
    isDefault: row.is_default === true,
    sortOrder: Number(row.sort_order ?? 0),
    isDeleted: row.deleted_at !== null,
    alertSource: row.alert_source ?? null,
    alertLast4: row.alert_last4 ?? null,
    alertForwardedFrom: row.alert_forwarded_from ?? null,
    alertUnnumbered: row.alert_unnumbered === true,
    paymentsFromAccountId: row.payments_from_account_id ? String(row.payments_from_account_id) : null,
    unattendedAction: row.unattended_action === "auto_guess" ? "auto_guess" : "keep_in_review",
    csvProfile: hasProfile
      ? {
          hasHeader: row.has_header === true,
          headerRowIndex: Number(row.header_row_index ?? 0),
          dateIndex: row.date_index,
          amountIndex: row.amount_index,
          descriptionIndex: row.description_index,
          debitIndex: row.debit_index,
          creditIndex: row.credit_index,
          outflowIsPositive: row.outflow_is_positive === true,
          deriveDateFromDescription: row.derive_date_from_description === true,
          detectedAutomatically: row.detected_automatically === true,
          sampleHeaders: Array.isArray(row.sample_headers)
            ? row.sample_headers.map((h) => String(h ?? ""))
            : [],
        }
      : null,
  };
}

const SELECT_ACCOUNTS = (sql: Sql, userId: string) => sql`
  SELECT
    a.id, a.name, a.kind, a.opening_balance, a.is_active, a.is_default,
    a.sort_order, a.deleted_at,
    a.alert_source, a.alert_last4, a.alert_forwarded_from, a.alert_unnumbered, a.payments_from_account_id,
    a.unattended_action,
    p.has_header, p.header_row_index, p.date_index, p.amount_index,
    p.description_index, p.debit_index, p.credit_index,
    p.outflow_is_positive, p.derive_date_from_description,
    p.detected_automatically, p.sample_headers
  FROM financial_accounts a
  LEFT JOIN account_csv_profiles p ON p.account_id = a.id
  WHERE a.user_id = ${userId}
  ORDER BY a.sort_order ASC, a.name ASC
`;

/**
 * Every account including soft-deleted ones.
 *
 * Deleted accounts have to come back: reconciliation history references
 * accounts by id, so without them a past match would render its account as a
 * raw UUID. Callers filter on `isDeleted` for anything user-facing.
 */
export async function listAccounts(sql: Sql, userId: string): Promise<FinancialAccount[]> {
  const rows = (await SELECT_ACCOUNTS(sql, userId)) as AccountRow[];
  return rows.map(mapRow);
}

export async function getAccount(
  sql: Sql,
  userId: string,
  accountId: string,
): Promise<FinancialAccount | null> {
  const accounts = await listAccounts(sql, userId);
  return accounts.find((a) => a.id === accountId) ?? null;
}

/**
 * Names an account can't take: the "money left the tracked set" labels
 * transfers use (`EXTERNAL_TRANSFER_SOURCES` / `_DESTINATIONS`). An account
 * called "Other" would be indistinguishable from the label. Lowercase.
 */
export const RESERVED_ACCOUNT_NAMES = ["cash", "parents", "misc.", "other"] as const;

export const MAX_ACCOUNT_NAME_LENGTH = 60;

export function isReservedAccountName(name: string): boolean {
  return (RESERVED_ACCOUNT_NAMES as readonly string[]).includes(name.trim().toLowerCase());
}

/** Postgres unique_violation, as the HTTP driver reports it. */
export function isUniqueViolation(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "23505") return true;
  return err instanceof Error && err.message.toLowerCase().includes("unique");
}

/**
 * Create one account; returns its id. The one INSERT both creation paths share
 * (`POST /api/accounts` and a bank connection's "Add to Stash"), so the rules
 * below can't drift between them. The caller validates the name; a name a
 * live account already has throws (see `isUniqueViolation`).
 *
 * - It goes to the end of the user's order.
 * - The first live account becomes the default, so expenses logged without an
 *   account (the iOS Shortcut) have somewhere to go.
 * - It notifies only whoever created it (plan §5.9): `notification_prefs` is
 *   actor-scoped, like push_subscriptions. Best-effort: a database without
 *   migration 007 still creates accounts.
 */
export async function createAccount(
  sql: Sql,
  ids: { userId: string; actorId: string },
  fields: { name: string; kind: AccountKind; openingBalance?: number },
): Promise<string> {
  const { userId, actorId } = ids;
  const rows = (await sql`
    INSERT INTO financial_accounts (user_id, name, kind, opening_balance, sort_order, is_default)
    VALUES (
      ${userId}::uuid,
      ${fields.name},
      ${fields.kind},
      ${fields.openingBalance ?? 0},
      COALESCE(
        (SELECT MAX(sort_order) + 1 FROM financial_accounts WHERE user_id = ${userId}::uuid),
        0
      ),
      NOT EXISTS (
        SELECT 1 FROM financial_accounts
        WHERE user_id = ${userId}::uuid AND deleted_at IS NULL
      )
    )
    RETURNING id
  `) as Array<{ id: string }>;
  const id = String(rows[0].id);
  try {
    await sql`
      INSERT INTO notification_prefs (user_id, account_id, enabled)
      VALUES (${actorId}::uuid, ${id}::uuid, true)
      ON CONFLICT (user_id, account_id) DO NOTHING
    `;
  } catch {
    /* notification_prefs not migrated yet */
  }
  return id;
}

/**
 * The account an expense belongs to when the caller didn't name one — the New
 * Expense form, and the iOS Shortcut when the user picks "Default" (or sends an
 * id `/api/ingest` couldn't resolve). Falls back to the first live account if
 * no default is marked.
 */
export async function getDefaultAccountId(sql: Sql, userId: string): Promise<string | null> {
  const rows = (await sql`
    SELECT id
    FROM financial_accounts
    WHERE user_id = ${userId} AND deleted_at IS NULL AND is_active
    ORDER BY is_default DESC, sort_order ASC, created_at ASC
    LIMIT 1
  `) as Array<{ id: string }>;
  return rows[0]?.id ?? null;
}

/**
 * `outflow_is_positive` for every account, keyed by account id.
 *
 * Anything comparing amounts ACROSS accounts needs this. A checking export
 * writes an outflow as negative while a credit-card export writes a payment
 * received as negative, so a raw sign only means something within one account.
 * Pair it with `normalizedFlowDirection` from `lib/flowDirection.ts`.
 *
 * Deliberately loads every account in one query rather than per id: the callers
 * compare a new leg against an unknown number of stored ones, and a lookup per
 * leg would be a query per leg.
 */
export async function getOutflowIsPositiveByAccount(
  sql: Sql,
  userId: string,
): Promise<Record<string, boolean>> {
  const rows = (await sql`
    SELECT a.id, p.outflow_is_positive
    FROM financial_accounts a
    LEFT JOIN account_csv_profiles p
      ON p.user_id = a.user_id AND p.account_id = a.id
    WHERE a.user_id = ${userId}
  `) as Array<{ id: string; outflow_is_positive: boolean | null }>;

  const byId: Record<string, boolean> = {};
  for (const row of rows) {
    byId[String(row.id)] = row.outflow_is_positive === true;
  }
  return byId;
}

/**
 * Load the parsing profile for one account. Routes that parse CSV call this
 * instead of consulting a hardcoded bank table.
 */
export async function getBankProfile(
  sql: Sql,
  userId: string,
  accountId: string,
): Promise<BankProfile | null> {
  const account = await getAccount(sql, userId, accountId);
  return toBankProfile(account?.csvProfile);
}
