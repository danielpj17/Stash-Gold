"use client";

import { useMemo, useState, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { useDropzone } from "react-dropzone";
import Papa from "papaparse";
import { ArrowLeft, Ban, BookOpen, BookmarkCheck, Brain, Check, ChevronDown, DollarSign, Filter, History, Link2Off, ListFilter, Loader2, Pencil, PlusCircle, RefreshCw, Search, FileText, Trash2, Upload, Wallet, X } from "lucide-react";
import DashboardLayout from "@/components/DashboardLayout";
import { ReviewTabs, SectionHeader } from "@/components/SectionTabs";
import GlassDropdown, { type GlassDropdownOption } from "@/components/GlassDropdown";
import DateField from "@/components/DateField";
import NumberField from "@/components/NumberField";
import RowActionMenu, { type RowAction } from "@/components/RowActionMenu";
import {
  deleteTransaction,
  getExpenses,
  getTransfers,
  isUnconfirmed,
  submitExpense,
  updateExpense,
  updateTransfer,
  type SheetRow,
  type TransactionPatch,
  type TransferRow,
} from "@/services/transactionsApi";
import { useCategories } from "@/contexts/CategoriesContext";
import { EMAIL_SYNC_CONFIG } from "@/lib/email/config";
import type { BankTransaction, MatchResult } from "@/services/reconciliationService";
import { generateMerchantFingerprint } from "@/lib/merchantFingerprint";
import {
  bankBalanceFor,
  computeAccountBalances,
  getAccountAnchors,
  getStatementBalanceInputs,
  statementDirectionLooksReversed,
  type AccountAnchor,
  type StatementBalanceInputs,
} from "@/services/accountBalancesService";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import { useAccounts } from "@/contexts/AccountsContext";
import { CACHE_KEYS, readScopedCache, writeScopedCache } from "@/lib/clientCache";
import CsvMappingModal from "@/components/CsvMappingModal";
import ManageAccountsModal from "@/components/ManageAccountsModal";
import UnconfirmedChip from "@/components/UnconfirmedChip";
import { pendingAmountSuggestions, type PendingSuggestion } from "@/lib/email/csvSuggest";
import { RECONCILIATION_RESET_CONFIRM } from "@/lib/reconciliationReset";
import { backdropDismissProps, handleModalEnterKey, modalDragHandleProps } from "@/lib/modalBehavior";
import { stashAlert, stashConfirm } from "@/components/StashDialog";
import { POSTING_GRACE_DAYS } from "@/lib/syncStatus";

/**
 * An account's UUID. Accounts are user-defined now, so this can't be a closed
 * union — the id is the stable internal key and `labelFor(id)` renders it.
 */
type AccountOption = string;

type MatchResponse = {
  bankTransactions: BankTransaction[];
  matches: MatchResult[];
};

/** What the last visit settled on, per user (`CACHE_KEYS.reconcileBalances`). */
type CachedReconcileBalances = {
  balances: Record<string, number>;
  statementInputs: StatementBalanceInputs | null;
};

type QuickAddState = {
  open: boolean;
  rowId: string | null;
  expenseType: string;
  amount: string;
  description: string;
  submitting: boolean;
  error: string;
};

type SplitDraftLine = {
  key: string;
  sheetName: "Expenses" | "Transfers";
  rowId: string;
  amount: number;
  expenseType: string;
  description: string;
  timestamp?: string;
  date?: string;
  account?: string;
  transferFrom?: string;
  transferTo?: string;
};

type SplitModalState = {
  open: boolean;
  rowId: string | null;
  selectedKeys: string[];
  candidates: SplitDraftLine[];
  /** Used when claiming a Transfers sheet row (1 vs 2 bank legs). */
  transferExpectedLegs: 1 | 2;
  submitting: boolean;
  error: string;
};

type TransferClaimModalState = {
  open: boolean;
  rowId: string | null;
  expectedLegs: 1 | 2;
  submitting: boolean;
  error: string;
  pendingClaimSource: null | "manual" | "split";
};

type TransferClaimStatusByRowId = Record<
  string,
  {
    claimedCount: number;
    expectedLegs: number;
    isComplete: boolean;
    /** Accounts already holding a leg — the missing side is the other one. */
    claimedAccounts?: string[];
  }
>;

/** What `claimTransferLeg` reports back after saving one leg. */
type TransferLegResult = {
  claimedCount: number;
  expectedLegs: number;
  isComplete: boolean;
};

type ReconcileViewMode = "home" | "accountDetail";

/** `/api/reconciliation/feed-accounts`: an account a bank connection feeds. */
type FeedAccountInfo = { accountId: string; institution: string | null; since: string | null; itemIds?: string[] };

type UserInputtedEntry = {
  id: string;
  source: "Expenses" | "Transfers";
  dateValue: string;
  /** The entry's calendar day (YYYY-MM-DD, local), for "Waiting for the bank". */
  day: string;
  title: string;
  /** Tile line 2: amount and date — the two fields you scan a list by. */
  amountDateLine: string;
  /**
   * Tile line 3: category (or "Transfer"), the account it moves, and — only
   * when this Stash is shared — who entered it.
   *
   * The account is what tells you which balance the row affects, which is
   * otherwise invisible outside the Matched section. Transfers name both of
   * their accounts in `title` instead, so their detail line has no account.
   *
   * This is the one place in the app a person's name is shown.
   */
  detailLine: string;
  /**
   * The two lines joined, for the modals (which have room for one line) and
   * for the search haystack in homeFilteredIncompleteRows /
   * homeFilteredMatchedGroups — which is what makes rows searchable by person,
   * account and category for free.
   */
  subtitle: string;
  amount: number;
  isCompleted: boolean;
  /** Sheet "account" column for expense rows; used by home account filter. */
  expenseAccount?: string;
  /**
   * `labelFor(expenseAccount)`. Also embedded in `subtitle`, so this field now
   * exists for the account filter's sake and to keep the search haystack
   * explicit rather than depending on the subtitle's formatting.
   */
  accountLabel?: string;
  /** Raw category/description, unlike `title`/`subtitle` which are display strings. */
  expenseType?: string;
  description?: string;
  transferFrom?: string;
  transferTo?: string;
  /**
   * Leg progress for a transfer, from `transferClaimStatusByRowId`. Present only
   * on `source: "Transfers"` entries that have at least one leg claimed.
   *
   * A 2-leg transfer is half-done for as long as it takes to upload the other
   * account's statement, so the claim modal needs to know which side is still
   * outstanding and the review tile needs to say so.
   */
  transferLegsClaimed?: number;
  transferLegsExpected?: number;
  /**
   * Email sync (display only). `unconfirmed`: the category is a guess no
   * person chose (D2) — rendered as a chip that opens /categorize/[id].
   * `fromAlert`: the row came from a card/bank alert, which the home list's
   * "From alerts" chip filters on.
   */
  rowId?: string;
  unconfirmed?: boolean;
  fromAlert?: boolean;
  /**
   * Still pending on an account a bank connection feeds. Pending lines are
   * not statement rows, so there is nothing to link yet; the posted line
   * replaces it and links itself (feedLinked). Display only.
   */
  pendingAtBank?: boolean;
};

type AnchorModalState = {
  open: boolean;
  /**
   * Which account is being confirmed. Held here rather than read from
   * `selectedAccount`, because the Statement Accounts list opens this for any
   * account without changing the page's selection.
   */
  accountId: string;
  date: string;
  balance: string;
  loading: boolean;
  saving: boolean;
  error: string;
};

type EditEntryModalState = {
  open: boolean;
  entry: UserInputtedEntry | null;
  rowId: string;
  date: string;
  amount: string;
  /** Empty for transfer rows — they carry no category. */
  expenseType: string;
  description: string;
  submitting: boolean;
  error: string;
};

type DeleteEntryModalState = {
  open: boolean;
  entry: UserInputtedEntry | null;
  rowId: string;
  submitting: boolean;
  error: string;
};

type DismissModalState = {
  open: boolean;
  match: MatchResult | null;
  note: string;
  submitting: boolean;
  error: string;
};

/**
 * The note stored for "Keep entry without a match". That action is a user
 * dismissal under another name — `/user-dismissals` requires a note, and the
 * kept list hides this one rather than repeating it on every row. Notes typed
 * into the old "Dismiss this entry" modal still show.
 */
const KEPT_WITHOUT_MATCH_NOTE = "Kept without a statement match";

/**
 * Column labels drawn once above a two-column list, not on every tile:
 * repeated per row they cost a line of height each and said nothing new.
 * Hidden below md, where each tile stacks into one column and its own
 * `md:hidden` labels come back to say which half is which.
 *
 * `trailing` stands in for a list's action column (Claim + ⋮, Disconnect) so
 * the labels line up with the columns they name; `className` adds an indent
 * where tiles start with something else (the bulk-approve checkbox).
 */
function ColumnLabels({
  left,
  right,
  trailing,
  className = "",
}: {
  left: string;
  right: string;
  trailing?: string;
  className?: string;
}) {
  return (
    <div
      className={`hidden md:grid gap-3 px-3 text-[11px] uppercase tracking-wide text-gray-500 ${
        trailing ? "md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]" : "md:grid-cols-2"
      } ${className}`}
    >
      <span>{left}</span>
      <span>{right}</span>
      {trailing && <span className={trailing} aria-hidden />}
    </div>
  );
}

/**
 * A tile in Recorded: Matched — one bank line, or every bank line claimed for
 * one transfer. A two-legged transfer has a line on each account; listing
 * them as two tiles showed the same transfer twice.
 */
type MatchedGroup = { key: string; matches: MatchResult[] };

type ResetReconcileModalState = {
  open: boolean;
  confirmText: string;
  submitting: boolean;
  error: string;
};

type UserStatementClaimModalState = {
  open: boolean;
  entry: UserInputtedEntry | null;
  selectedBankRowId: string | null;
  searchQuery: string;
  accountFilter: AccountOption | typeof ALL_ACCOUNTS_OPTION;
  transferExpectedLegs: 1 | 2;
  submitting: boolean;
  error: string;
  /**
   * Second pass of a 2-leg transfer. Leg 1 is already saved; the modal reopens
   * asking for the other side rather than closing, because a transfer with one
   * leg claimed is a job half done and sending the user back to the list to
   * find the same entry again is the long way round.
   *
   * Leg 1 is persisted before this stage begins, so abandoning here is safe —
   * the entry stays in review reading "1 of 2 legs claimed".
   */
  legStage: 1 | 2;
  /** Leg 1's bank line, named in the leg-2 header so the pair is obvious. */
  firstLegLabel: string | null;
  /**
   * Transfer row whose second leg is being picked. The accounts already claimed
   * come from `transferClaimStatusByRowId`, which `claimTransferLeg` refreshes —
   * a sign was never enough to say which side is missing.
   */
  legTransferRowId: string | null;
};

const ALL_ACCOUNTS_OPTION = "All";

function claimKey(sheetName: string, rowId: string): string {
  return `${sheetName}:${rowId}`;
}

/** Extracts the raw sheet row ID from an entry id like `"Expenses:uuid"` → `"uuid"`. */
function rowIdFromEntryId(entryId: string): string {
  const parsed = parseSheetDismissKeyFromEntryId(entryId);
  return parsed?.sheetRowId ?? "";
}

/** For dismiss/claim APIs: real sheet row only (not `Expenses:missing:0`). */
function parseSheetDismissKeyFromEntryId(
  entryId: string,
): { sheetName: "Expenses" | "Transfers"; sheetRowId: string } | null {
  const firstColon = entryId.indexOf(":");
  if (firstColon === -1) return null;
  const sheetPrefix = entryId.slice(0, firstColon);
  if (sheetPrefix !== "Expenses" && sheetPrefix !== "Transfers") return null;
  const rest = entryId.slice(firstColon + 1);
  if (rest.startsWith("missing:")) return null;
  return { sheetName: sheetPrefix, sheetRowId: rest };
}

/**
 * Universal client-side key for a bank row. Uses the raw account id, never a
 * display name — this keys React lists, modal targets, dismissal notes and
 * bulk selection, so it must not change when an account is renamed.
 */
function idForTx(tx: BankTransaction): string {
  return `${tx.accountName}|${tx.hash}`;
}

/** Merge match arrays by hash; incoming rows replace older versions of same hash. */
function mergeMatchArrays(existing: MatchResult[] | undefined, incoming: MatchResult[]): MatchResult[] {
  const byHash = new Map<string, MatchResult>();
  for (const row of existing ?? []) {
    byHash.set(row.bankTransaction.hash, row);
  }
  for (const row of incoming) {
    byHash.set(row.bankTransaction.hash, row);
  }
  return Array.from(byHash.values());
}

function parseStoredStatementCsvRows(raw: unknown): Record<string, string[][]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const next: Record<string, string[][]> = {};
  for (const [accountName, rows] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(rows)) continue;
    const normalizedRows = rows
      .filter((row): row is unknown[] => Array.isArray(row))
      .map((row) => row.map((cell) => String(cell ?? "")));
    if (normalizedRows.length > 0) {
      next[accountName] = normalizedRows;
    }
  }
  return next;
}

function fmtMoney(amount: number): string {
  return amount.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function fmtDate(raw?: string): string {
  if (!raw) return "—";
  // A bare YYYY-MM-DD (every parsed bank line) is a calendar date, not an
  // instant: new Date() would read it as UTC midnight and show the day
  // before anywhere west of Greenwich. Display only; hashes never see this.
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (dateOnly) return `${Number(dateOnly[2])}/${Number(dateOnly[3])}/${dateOnly[1]}`;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw;
  return d.toLocaleDateString("en-US");
}

function sortByNewestDate<T>(rows: T[], getDate: (row: T) => string | undefined): T[] {
  return [...rows].sort((a, b) => {
    const aTime = Date.parse(getDate(a) ?? "");
    const bTime = Date.parse(getDate(b) ?? "");
    const safeATime = Number.isFinite(aTime) ? aTime : 0;
    const safeBTime = Number.isFinite(bTime) ? bTime : 0;
    return safeBTime - safeATime;
  });
}

function isStatementManualReview(match: MatchResult): boolean {
  return (
    match.matchType === "unmatched" ||
    match.matchType === "questionable_match_fuzzy" ||
    match.matchType === "suggested_match" ||
    match.matchType === "transfer"
  );
}

function hasLinkedUserInputtedEntry(match: MatchResult): boolean {
  return Boolean(match.matchedSheetExpense || match.matchedSheetTransfer);
}

function hasLinkedOrClaimedEntry(
  match: MatchResult,
  bankHashesWithNeonClaim: Set<string>,
): boolean {
  return hasLinkedUserInputtedEntry(match) || bankHashesWithNeonClaim.has(match.bankTransaction.hash);
}

/** Processed in Neon but no row in claim tables — should show in review, not "closed without sheet". */
function isProcessedWithoutNeonClaim(
  match: MatchResult,
  processedHashes: Set<string>,
  dismissalNotesById: Record<string, string>,
  bankHashesWithNeonClaim: Set<string>,
): boolean {
  const id = idForTx(match.bankTransaction);
  const hash = match.bankTransaction.hash;
  return (
    processedHashes.has(hash) &&
    !dismissalNotesById[id] &&
    !bankHashesWithNeonClaim.has(hash)
  );
}

function normalizeDateOnly(raw?: string): string {
  if (!raw) return "";
  const trimmed = String(raw).trim();
  if (!trimmed) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return "";
  const y = parsed.getUTCFullYear();
  const m = String(parsed.getUTCMonth() + 1).padStart(2, "0");
  const d = String(parsed.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function normalizeText(raw?: string): string {
  return String(raw ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Search-haystack text for an amount. Emits both "42.50" and "$42.50" (plus
 * "1,234.50" grouping) so "42.5", "42", "$42.50" and "1,234" all substring-hit.
 * The magnitude comes first because lists show logged entries unsigned; the
 * signed form is added for negatives so "-42.50" still finds a bank debit.
 */
function amountSearchText(amount?: number | null): string {
  const n = Number(amount);
  if (amount == null || !Number.isFinite(n)) return "";
  const abs = Math.abs(n);
  const parts = [abs.toFixed(2), fmtMoney(abs)];
  if (n < 0) parts.push(n.toFixed(2), fmtMoney(n));
  return parts.join(" ");
}

function buildExpenseSignature(amount: number, dateRaw?: string, description?: string): string {
  return `${toCents(Math.abs(Number(amount) || 0))}|${normalizeDateOnly(dateRaw)}|${normalizeText(description)}`;
}

function buildTransferSignature(
  amount: number,
  dateRaw?: string,
  transferFrom?: string,
  transferTo?: string,
): string {
  return `${toCents(Math.abs(Number(amount) || 0))}|${normalizeDateOnly(dateRaw)}|${normalizeText(
    transferFrom,
  )}|${normalizeText(transferTo)}`;
}

/** Same date field order as `findMatches` / matched sheet payloads: timestamp, then date. */
function sheetExpenseDateRaw(row: Pick<SheetRow, "timestamp" | "date">): string {
  return String(row.timestamp ?? row.date ?? "").trim();
}

function buildSheetExpenseSignatureFromRow(row: {
  amount?: number;
  timestamp?: string;
  date?: string;
  description?: string;
}): string {
  const dr = sheetExpenseDateRaw(row);
  return buildExpenseSignature(Number(row.amount ?? 0), dr || undefined, row.description);
}

function sheetTransferDateRaw(row: Pick<TransferRow, "timestamp" | "date">): string {
  return String(row.timestamp ?? row.date ?? "").trim();
}

/**
 * A logged row's calendar day: its `date` (the household's day) when sent,
 * else its timestamp read in this browser's time zone, never UTC (an evening
 * entry would land on the next day). "" when there is neither.
 */
function entryDay(row: { date?: string; timestamp?: string }): string {
  const date = String(row.date ?? "").trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(date)) return date.slice(0, 10);
  const t = Date.parse(String(row.timestamp ?? ""));
  if (!Number.isFinite(t)) return "";
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** YYYY-MM-DD `days` before `day` (calendar arithmetic, no time zone). */
function daysBefore(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

function toCents(value: number): number {
  return Math.round(value * 100);
}

function parseExpenseRowIdFromEntryId(id: string): string | null {
  if (!id.startsWith("Expenses:")) return null;
  const rest = id.slice("Expenses:".length);
  if (rest.startsWith("missing:")) return null;
  return rest || null;
}

function parseTransferRowIdFromEntryId(id: string): string | null {
  if (!id.startsWith("Transfers:")) return null;
  const rest = id.slice("Transfers:".length);
  if (rest.startsWith("missing:")) return null;
  return rest || null;
}

function dateDistanceInDaysSafe(a: string, b: string): number {
  const na = normalizeDateOnly(a);
  const nb = normalizeDateOnly(b);
  if (!na || !nb) return 9999;
  const da = Date.parse(na);
  const db = Date.parse(nb);
  if (!Number.isFinite(da) || !Number.isFinite(db)) return 9999;
  return Math.abs(Math.round((db - da) / (86400 * 1000)));
}

function findBestStatementMatchForUserEntry(
  entry: UserInputtedEntry,
  reviewMatches: MatchResult[],
): MatchResult | null {
  const absAmt = Math.abs(entry.amount);
  const centsUser = toCents(absAmt);

  if (entry.source === "Expenses") {
    const rowId = parseExpenseRowIdFromEntryId(entry.id);
    if (rowId) {
      const direct = reviewMatches.find(
        (m) => String(m.matchedSheetExpense?.rowId ?? "").trim() === rowId,
      );
      if (direct) return direct;
    }
    const candidates = reviewMatches.filter(
      (m) => toCents(Math.abs(m.bankTransaction.amount)) === centsUser,
    );
    if (candidates.length === 0) return null;
    return [...candidates].sort(
      (a, b) =>
        dateDistanceInDaysSafe(a.bankTransaction.date, entry.dateValue) -
        dateDistanceInDaysSafe(b.bankTransaction.date, entry.dateValue),
    )[0];
  }

  if (entry.source === "Transfers") {
    const rowId = parseTransferRowIdFromEntryId(entry.id);
    if (rowId) {
      const direct = reviewMatches.find(
        (m) => String(m.matchedSheetTransfer?.transferRowId ?? "").trim() === rowId,
      );
      if (direct) return direct;
    }
    const candidates = reviewMatches.filter(
      (m) => toCents(Math.abs(m.bankTransaction.amount)) === centsUser,
    );
    if (candidates.length === 0) return null;
    return [...candidates].sort(
      (a, b) =>
        dateDistanceInDaysSafe(a.bankTransaction.date, entry.dateValue) -
        dateDistanceInDaysSafe(b.bankTransaction.date, entry.dateValue),
    )[0];
  }

  return null;
}

function parseCsvFile(file: File): Promise<string[][]> {
  return new Promise((resolve, reject) => {
    Papa.parse<string[]>(file, {
      skipEmptyLines: true,
      complete(results) {
        if (results.errors.length > 0) {
          reject(new Error(results.errors[0]?.message || "Failed to parse CSV."));
          return;
        }
        const rows = (results.data ?? []).filter(
          (row): row is string[] => Array.isArray(row) && row.some((cell) => String(cell).trim() !== ""),
        );
        resolve(rows);
      },
      error(error) {
        reject(error);
      },
    });
  });
}

const NEON_SAVE_CHUNK_SIZE = 15;

// Phase 1 loading strategy: rolling 30-day window for completed matches.
// Suggested/unmatched/questionable matches are always returned regardless of date.
// "Load more" extends the watermark backwards in 30-day jumps.
const MATCH_CACHE_DEFAULT_DAYS = 30;
const MATCH_CACHE_LOAD_MORE_DAYS = 30;

/**
 * Matched / closed-on-statement lists are history: already-reconciled rows the
 * user scrolls past to reach anything else. They render newest-first in pages of
 * this size. Distinct from `MATCH_CACHE_LOAD_MORE_DAYS`, which widens the
 * *server* window — this only caps what is drawn from rows already loaded.
 */
const MATCHED_PAGE_SIZE = 15;

/**
 * Footer for a paged history list: the one way to see older rows. It first
 * draws more of what is loaded; once that runs out and the server still holds
 * older matches (`onLoadOlder`, from `olderMatchesByAccount`), the same button
 * fetches them. Renders nothing once everything is shown.
 */
function SeeMoreButton({
  total,
  visible,
  onMore,
  onLoadOlder,
  loadingOlder = false,
}: {
  total: number;
  visible: number;
  onMore: () => void;
  /** Present only while older rows wait on the server. */
  onLoadOlder?: () => void;
  loadingOlder?: boolean;
}) {
  const hasLoaded = total > visible;
  if (!hasLoaded && !onLoadOlder) return null;
  return (
    <div className="flex justify-center pt-1">
      <button
        type="button"
        onClick={hasLoaded ? onMore : onLoadOlder}
        disabled={!hasLoaded && loadingOlder}
        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#252525] border border-charcoal-dark text-gray-200 text-xs hover:text-white hover:bg-[#2d2d2d] disabled:opacity-60 transition-colors"
      >
        {!hasLoaded && loadingOlder && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden />}
        {hasLoaded ? `See more (${total - visible} more)` : loadingOlder ? "Loading older…" : "See more"}
      </button>
    </div>
  );
}

/**
 * One finished row in a history list (Matched, Closed without a match): one
 * amount (leftmost, right-aligned so the cents line up down the list), what
 * was recorded, the bank line, its account and date, and a ⋮ that
 * holds Disconnect. The old tiles printed the amount, date and account twice
 * and put an orange disconnect icon on every row.
 *
 * `first` is the column that leads: the recorded entry on All, the bank line
 * in an account's view (each list keeps the order it had). From md up the
 * parts are columns on one line; on a phone, two lines: the leading half,
 * then the date and the other half.
 */
function HistoryRow({
  recorded,
  bank,
  meta,
  date,
  amount,
  first,
  menu,
  below,
}: {
  recorded: React.ReactNode;
  bank: React.ReactNode;
  /** The third column: the account on All, the category in an account's view. */
  meta: string;
  date: string;
  amount: string;
  first: "recorded" | "bank";
  menu: React.ReactNode;
  below?: React.ReactNode;
}) {
  const lead = first === "recorded" ? recorded : bank;
  const second = first === "recorded" ? bank : recorded;
  return (
    <div className="rounded-lg border border-charcoal-dark bg-[#2c2c2c] px-3 py-1.5">
      <div className="flex items-center gap-2">
        <span className="shrink-0 w-[5.5rem] pr-1 text-right text-sm text-gray-200 tabular-nums">{amount}</span>
        <div className="min-w-0 flex-1 grid gap-x-3 md:grid-cols-[minmax(0,1.1fr)_minmax(0,1.2fr)_8.5rem_4.75rem] md:items-center">
          <div className="min-w-0 truncate text-sm">{lead}</div>
          <div className="flex min-w-0 items-center gap-1 text-xs md:text-sm text-gray-400 md:text-gray-300">
            {/* A phone has room for the date and the other half only; the
                account or category column is left out there. */}
            <span className="md:hidden shrink-0">{date} ·</span>
            <div className="min-w-0 truncate">{second}</div>
          </div>
          <div className="hidden md:block min-w-0 truncate text-xs text-gray-400">{meta}</div>
          <div className="hidden md:block text-xs text-gray-400 tabular-nums">{date}</div>
        </div>
        {menu}
      </div>
      {below}
    </div>
  );
}

/** `12 of 40` while a list is paged, plain `40` once it is fully shown. */
function pagedCountLabel(total: number, visible: number): string {
  return total > visible ? `${Math.min(visible, total)} of ${total}` : String(total);
}

/**
 * True for rows that structurally can't match an expense — money-in
 * (income/deposit) and account-to-account transfers. Used to keep the
 * "needs an expense" queue clean without deleting these rows.
 */
function isIncomeOrTransferRow(match: MatchResult): boolean {
  return (
    match.matchType === "unmatched" &&
    (match.unmatchedCategory === "income" || match.unmatchedCategory === "internal_transfer")
  );
}

function filterMatchForBulk(
  match: MatchResult,
  filter: "all" | "needs_expense" | "high_confidence" | "suggested" | "transfers" | "income",
): boolean {
  if (filter === "all") return true;
  if (filter === "needs_expense") return !isIncomeOrTransferRow(match);
  if (filter === "income") return isIncomeOrTransferRow(match);
  if (filter === "high_confidence") {
    return (
      match.matchType === "suggested_match" &&
      Boolean(match.matchedSheetExpense?.rowId) &&
      !match.accountMismatch &&
      (match.confidenceScore ?? 0) >= 1.0
    );
  }
  if (filter === "suggested") return match.matchType === "suggested_match";
  if (filter === "transfers") {
    return (
      match.matchType === "transfer" ||
      (match.matchType === "questionable_match_fuzzy" && Boolean(match.matchedSheetTransfer))
    );
  }
  return true;
}

/** `labelFor` is threaded in: payload `accountName` fields hold account ids. */
function summarizeActivityPayload(
  actionType: string,
  payload: unknown,
  labelFor: (accountId: string | null | undefined) => string,
): string {
  const p = (payload ?? {}) as Record<string, any>;
  switch (actionType) {
    case "claim_create":
    case "quick_log": {
      const links = Array.isArray(p.links) ? p.links : [];
      const linkSummary = links
        .map((l: any) => `${l.sheetName ?? "?"}:${l.sheetRowId ?? "?"} ($${((l.amountCents ?? 0) / 100).toFixed(2)})`)
        .join(", ");
      return `${labelFor(p.accountName) || "—"} • $${(p.bankAmount ?? 0).toFixed?.(2) ?? p.bankAmount} • ${p.bankDate ?? ""}\n${p.bankDescription ?? ""}\n→ ${linkSummary}`;
    }
    case "claim_delete":
      return `Removed claims for hash ${String(p.bankHash ?? "").slice(0, 12)}…`;
    case "transfer_claim_create":
      return `Transfer leg: row ${p.transferRowId ?? "?"} • $${((p.bankAmountCents ?? 0) / 100).toFixed(2)} • ${labelFor(p.bankAccountName) || "—"}`;
    case "transfer_claim_delete":
      return `Removed transfer claim for hash ${String(p.bankHash ?? "").slice(0, 12)}…`;
    case "dismiss_create":
      return `Dismissed ${labelFor(p.accountName) || "—"}: ${p.note ?? ""}`;
    case "dismiss_delete":
      return `Removed dismissal for hash ${String(p.hash ?? "").slice(0, 12)}…`;
    case "user_dismiss_create":
      return p.note === KEPT_WITHOUT_MATCH_NOTE
        ? `Kept without a match: ${p.sheetName}:${p.sheetRowId}`
        : `Dismissed sheet row ${p.sheetName}:${p.sheetRowId} — ${p.note ?? ""}`;
    case "user_dismiss_delete":
      return `Restored sheet row ${p.sheetName}:${p.sheetRowId}`;
    case "processed_mark":
      return `Marked processed: ${String(p.hash ?? "").slice(0, 12)}…`;
    case "processed_unmark":
      return `Unmarked processed: ${String(p.hash ?? "").slice(0, 12)}…`;
    default:
      return JSON.stringify(p, null, 2).slice(0, 240);
  }
}

function formatSinceDate(daysAgo: number): string {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - daysAgo);
  return d.toISOString().slice(0, 10);
}

async function saveMatchCacheToNeon(
  accountName: string,
  matches: MatchResult[],
  replace = false,
): Promise<void> {
  if (matches.length <= NEON_SAVE_CHUNK_SIZE) {
    const res = await fetch("/api/reconciliation/match-cache", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountName, matches, replace }),
    });
    if (!res.ok) throw new Error(`match-cache save failed (${res.status})`);
    return;
  }
  for (let i = 0; i < matches.length; i += NEON_SAVE_CHUNK_SIZE) {
    const chunk = matches.slice(i, i + NEON_SAVE_CHUNK_SIZE);
    const isFirst = i === 0;
    const res = await fetch("/api/reconciliation/match-cache", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountName, matches: chunk, replace: replace && isFirst }),
    });
    if (!res.ok) throw new Error(`match-cache save failed (${res.status})`);
  }
}

async function saveCsvRowsToNeon(accountName: string, rows: string[][]): Promise<void> {
  if (rows.length <= NEON_SAVE_CHUNK_SIZE) {
    const res = await fetch("/api/reconciliation/csv-rows", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountName, rows }),
    });
    if (!res.ok) throw new Error(`csv-rows save failed (${res.status})`);
    return;
  }
  for (let i = 0; i < rows.length; i += NEON_SAVE_CHUNK_SIZE) {
    const chunk = rows.slice(i, i + NEON_SAVE_CHUNK_SIZE);
    const res = await fetch("/api/reconciliation/csv-rows", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountName, rows: chunk }),
    });
    if (!res.ok) throw new Error(`csv-rows save failed (${res.status})`);
  }
}

/**
 * A bank line's description. A bank-feed line says so with a "Plaid" tag, and
 * its tooltip carries the bank's own statement text when Plaid sent it (the
 * description itself is Plaid's cleaned name).
 */
function BankLineDescription({ tx, className }: { tx: BankTransaction; className: string }) {
  if (tx.feed !== "plaid") return <p className={className}>{tx.description || "—"}</p>;
  return (
    <p
      className={`${className} flex items-center gap-1.5 min-w-0`}
      title={tx.bankText ? `From Plaid · bank's text: ${tx.bankText}` : "From Plaid"}
    >
      <span className="truncate">{tx.description || "—"}</span>
      <span className="shrink-0 rounded px-1 py-px text-[10px] font-semibold uppercase tracking-wide bg-[#50C878]/15 text-[#50C878]">
        Plaid
      </span>
    </p>
  );
}

export default function ReconcilePage() {
  const {
    accounts,
    activeAccounts,
    byId: accountsById,
    labelFor,
    loading: accountsLoading,
    setAccounts,
  } = useAccounts();
  const { names: categoryNames, typeOptions, emailConfig: emailCategories } = useCategories();
  const { data: session } = useSession();
  const userId = session?.user?.id ?? null;

  const accountIds = useMemo(() => new Set(accounts.map((a) => a.id)), [accounts]);
  const accountDropdownOptions = useMemo<GlassDropdownOption[]>(
    () => [
      { value: ALL_ACCOUNTS_OPTION, label: ALL_ACCOUNTS_OPTION },
      ...activeAccounts.map((a) => ({ value: a.id, label: a.name })),
    ],
    [activeAccounts],
  );
  /** An account can only parse a CSV once its column mapping is confirmed. */
  const accountHasConfiguredParser = useCallback(
    (accountId: string) => Boolean(accountsById.get(accountId)?.csvProfile),
    [accountsById],
  );

  const [selectedAccount, setSelectedAccount] = useState<AccountOption>("");
  /**
   * Set when a dropped file needs its column mapping confirmed first
   * (`pendingFile` is that file, uploaded once the mapping saves), or when the
   * format is opened from Manage Accounts to view/edit (`pendingFile: null`).
   */
  const [csvMapping, setCsvMapping] = useState<{
    accountId: string;
    rows: string[][];
    pendingFile: File | null;
  } | null>(null);
  /** Fallback for editing a format when the account has no stored statement rows. */
  const csvFormatFileInputRef = useRef<HTMLInputElement | null>(null);
  const csvFormatFileAccountRef = useRef<string | null>(null);
  const [manageAccountsOpen, setManageAccountsOpen] = useState(false);
  // Phone only: Statement Accounts opens as a sheet from the Accounts button
  // in the title row, which is also how a phone moves between accounts (there
  // is no account dropdown on a phone).
  const [accountsSheetOpen, setAccountsSheetOpen] = useState(false);
  // The account card's ⋮ → Statements: the uploaded files (each removable),
  // the bank-feed note and the card-alert summary, off the page itself.
  const [statementsOpen, setStatementsOpen] = useState(false);
  const router = useRouter();
  const [isUploading, setIsUploading] = useState(false);
  const [removingDuplicates, setRemovingDuplicates] = useState(false);
  const [rematching, setRematching] = useState(false);
  const [uploadError, setUploadError] = useState("");
  const matchedSectionRef = useRef<HTMLElement | null>(null);
  const [matchesByAccount, setMatchesByAccount] = useState<Record<string, MatchResult[]>>({});
  const [activeTab, setActiveTab] = useState<string>("");
  const [viewMode, setViewMode] = useState<ReconcileViewMode>("home");

  // Accounts are user-defined, so the initial selection can only be resolved
  // once they've loaded.
  useEffect(() => {
    if (accountsLoading || activeAccounts.length === 0) return;
    setSelectedAccount((prev) => (prev && accountIds.has(prev) ? prev : activeAccounts[0].id));
    setActiveTab((prev) => (prev && accountIds.has(prev) ? prev : activeAccounts[0].id));
  }, [accountsLoading, activeAccounts, accountIds]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const accountParam = params.get("account");
    if (accountParam && accountIds.has(accountParam)) {
      setSelectedAccount(accountParam as AccountOption);
      setActiveTab(accountParam);
      setViewMode("accountDetail");
    }
  }, [accountIds]);

  /**
   * Return to the all-accounts view. Dropping `?account=` matters — the
   * query-param effect above would otherwise put a reload straight back into
   * account detail.
   */
  const goToAllAccounts = useCallback(() => {
    setViewMode("home");
    history.replaceState(null, "", window.location.pathname);
  }, []);

  /**
   * The counterpart to goToAllAccounts: open one account's detail view.
   *
   * The Statement Accounts card is a single click target, so this is the whole
   * card's handler rather than a link inside it. `?account=` is what survives a
   * reload — the query-param effect reads it on mount.
   */
  const openAccountDetail = useCallback(
    (account: string) => {
      setActiveTab(account);
      if (accountIds.has(account)) setSelectedAccount(account);
      setViewMode("accountDetail");
      history.replaceState(
        null,
        "",
        `${window.location.pathname}?account=${encodeURIComponent(account)}`,
      );
    },
    [accountIds],
  );

  const [dismissalNotesById, setDismissalNotesById] = useState<Record<string, string>>({});
  const [userDismissedRowKeys, setUserDismissedRowKeys] = useState<Set<string>>(new Set());
  const [userDismissalNotesByEntryId, setUserDismissalNotesByEntryId] = useState<Record<string, string>>(
    {},
  );
  const [processedHashes, setProcessedHashes] = useState<Set<string>>(new Set());
  const [disconnectedIds, setDisconnectedIds] = useState<Set<string>>(new Set());
  const [actionError, setActionError] = useState("");
  const [processingId, setProcessingId] = useState<string | null>(null);
  const [sheetExpenses, setSheetExpenses] = useState<SheetRow[]>([]);
  const [sheetTransfers, setSheetTransfers] = useState<TransferRow[]>([]);
  const [uploadedFilesByAccount, setUploadedFilesByAccount] = useState<Record<string, string[]>>({});
  const [claimedRowKeys, setClaimedRowKeys] = useState<Set<string>>(new Set());
  /** Bank tx hashes that have a row in reconciliation_claim_links or reconciliation_transfer_claim_links. */
  const [bankHashesWithNeonClaim, setBankHashesWithNeonClaim] = useState<Set<string>>(new Set());
  const [transferClaimStatusByRowId, setTransferClaimStatusByRowId] =
    useState<TransferClaimStatusByRowId>({});
  /** Merged raw CSV rows per account — used to re-run /match for every account after a transfer leg claim. */
  const statementCsvRowsByAccountRef = useRef<Record<string, string[][]>>({});
  const [quickAdd, setQuickAdd] = useState<QuickAddState>({
    open: false,
    rowId: null,
    expenseType: "",
    amount: "",
    description: "",
    submitting: false,
    error: "",
  });
  const [splitModal, setSplitModal] = useState<SplitModalState>({
    open: false,
    rowId: null,
    selectedKeys: [],
    candidates: [],
    transferExpectedLegs: 2,
    submitting: false,
    error: "",
  });
  const [splitSearchQuery, setSplitSearchQuery] = useState("");
  const [homeSearchQuery, setHomeSearchQuery] = useState("");
  /** "From alerts": email rows with no statement line yet — possible duplicates or cancelled holds. */
  const [homeFromAlertsOnly, setHomeFromAlertsOnly] = useState(false);
  const [homeAccountFilter, setHomeAccountFilter] = useState<AccountOption | typeof ALL_ACCOUNTS_OPTION>(
    ALL_ACCOUNTS_OPTION,
  );
  /**
   * The home filters (search, account, From alerts) stay folded behind the
   * icon beside the list's title until asked for. Closing the row keeps what's
   * set — and the search also narrows the matched list — so the icon stays lit
   * while any filter is on, rather than filtering invisibly.
   */
  const [homeFiltersOpen, setHomeFiltersOpen] = useState(false);
  /** "Waiting for the bank" starts folded: nothing to do there until the bank posts. */
  const [waitingOpen, setWaitingOpen] = useState(false);
  const homeFiltersActive =
    homeSearchQuery.trim() !== "" || homeAccountFilter !== ALL_ACCOUNTS_OPTION || homeFromAlertsOnly;
  const [userStatementClaimModal, setUserStatementClaimModal] = useState<UserStatementClaimModalState>({
    open: false,
    entry: null,
    selectedBankRowId: null,
    searchQuery: "",
    accountFilter: ALL_ACCOUNTS_OPTION,
    transferExpectedLegs: 2,
    submitting: false,
    error: "",
    legStage: 1,
    firstLegLabel: null,
    legTransferRowId: null,
  });
  const [transferClaimModal, setTransferClaimModal] = useState<TransferClaimModalState>({
    open: false,
    rowId: null,
    expectedLegs: 2,
    submitting: false,
    error: "",
    pendingClaimSource: null,
  });
  const [anchorModal, setAnchorModal] = useState<AnchorModalState>({
    open: false,
    accountId: "",
    date: new Date().toISOString().slice(0, 10),
    balance: "",
    loading: false,
    saving: false,
    error: "",
  });
  const [dismissModal, setDismissModal] = useState<DismissModalState>({
    open: false,
    match: null,
    note: "",
    submitting: false,
    error: "",
  });
  /** Entry id whose keep / undo-keep request is in flight (drives its row spinner). */
  const [keepBusyEntryId, setKeepBusyEntryId] = useState<string | null>(null);
  const [editEntryModal, setEditEntryModal] = useState<EditEntryModalState>({
    open: false,
    entry: null,
    rowId: "",
    date: "",
    amount: "",
    expenseType: "",
    description: "",
    submitting: false,
    error: "",
  });
  const [deleteEntryModal, setDeleteEntryModal] = useState<DeleteEntryModalState>({
    open: false,
    entry: null,
    rowId: "",
    submitting: false,
    error: "",
  });
  const [resetReconcileModal, setResetReconcileModal] = useState<ResetReconcileModalState>({
    open: false,
    confirmText: "",
    submitting: false,
    error: "",
  });
  const [neonStateLoading, setNeonStateLoading] = useState(true);
  /**
   * Accounts a bank connection feeds. Their Plaid lines are statement rows:
   * /match reads them itself, so these accounts are matched with no upload
   * (app/reconcile/CLAUDE.md "Bank feed as a statement").
   */
  const [feedAccounts, setFeedAccounts] = useState<FeedAccountInfo[]>([]);
  const feedAccountsRef = useRef<FeedAccountInfo[]>([]);
  const [feedMatching, setFeedMatching] = useState(false);
  const feedMatchStartedRef = useRef(false);
  /** Bank connections (`plaid_items.id`) a sync button is running on. */
  const [syncingItemIds, setSyncingItemIds] = useState<Set<string>>(() => new Set());
  // Watermark: any completed match with updated_at >= this date has been loaded.
  // Suggested/unmatched/questionable matches are always loaded regardless of date.
  const [matchCacheSinceDate, setMatchCacheSinceDate] = useState<string>(() =>
    formatSinceDate(MATCH_CACHE_DEFAULT_DAYS),
  );
  const [loadingOlderMatches, setLoadingOlderMatches] = useState(false);
  /**
   * Matched rows the watermark left on the server: per account, the newest
   * one's date (`/match-cache`'s `olderByAccount`). Absent = nothing older.
   * "See more" uses it to fetch older rows once the loaded ones run out.
   */
  const [olderMatchesByAccount, setOlderMatchesByAccount] = useState<Record<string, string>>({});

  // How many rows each history list is currently drawing. Only the matched /
  // closed-on-statement lists are paged; the review queues are working lists and
  // bulk approve's "select all visible" has to see every one of them.
  const [homeMatchedVisible, setHomeMatchedVisible] = useState(MATCHED_PAGE_SIZE);
  const [homeClosedVisible, setHomeClosedVisible] = useState(MATCHED_PAGE_SIZE);
  const [accountMatchedVisible, setAccountMatchedVisible] = useState(MATCHED_PAGE_SIZE);
  const [accountClosedVisible, setAccountClosedVisible] = useState(MATCHED_PAGE_SIZE);

  // An expansion belongs to the list it was made against. Searching, filtering
  // or switching accounts rebuilds the list, so carrying the count over would
  // show an arbitrary number of rows against a different set.
  useEffect(() => {
    setHomeMatchedVisible(MATCHED_PAGE_SIZE);
    setHomeClosedVisible(MATCHED_PAGE_SIZE);
  }, [homeSearchQuery, homeAccountFilter]);

  useEffect(() => {
    setAccountMatchedVisible(MATCHED_PAGE_SIZE);
    setAccountClosedVisible(MATCHED_PAGE_SIZE);
  }, [activeTab]);

  // Bulk Approve state — Phase 6. Multi-select for the standing review queue.
  type BulkFilter = "all" | "needs_expense" | "high_confidence" | "transfers" | "suggested" | "income";
  const [bulkFilter, setBulkFilter] = useState<BulkFilter>("all");
  const [bulkSelected, setBulkSelected] = useState<Set<string>>(new Set());
  const [bulkApproving, setBulkApproving] = useState(false);
  const [bulkError, setBulkError] = useState("");

  // Merchant Memory state — Phase 4.
  type MemoryEntry = {
    fingerprint: string;
    bankAccountName: string;
    sheetCategory: string | null;
    sheetAccount: string | null;
    confirmedCount: number;
    lastConfirmedAt: string;
  };
  // `account` is the scope the modal was opened in: an account id from that
  // account's detail view, or null from All (every account).
  const [memoryModal, setMemoryModal] = useState<{
    open: boolean;
    account: string | null;
    loading: boolean;
    entries: MemoryEntry[];
    error: string;
    forgettingKey: string | null;
  }>({
    open: false,
    account: null,
    loading: false,
    entries: [],
    error: "",
    forgettingKey: null,
  });

  // Activity Log state — Phase 3.
  type ActivityEntry = {
    id: string;
    occurredAt: string;
    actionType: string;
    actor: string;
    csvUploadId: string | null;
    bulkActionId: string | null;
    parentActionId: string | null;
    payload: Record<string, unknown>;
    revertedAt: string | null;
    revertedByActionId: string | null;
  };
  const [activityModal, setActivityModal] = useState<{
    open: boolean;
    account: string | null;
    loading: boolean;
    entries: ActivityEntry[];
    since: string;
    error: string;
    undoingId: string | null;
  }>({
    open: false,
    account: null,
    loading: false,
    entries: [],
    since: formatSinceDate(MATCH_CACHE_DEFAULT_DAYS),
    error: "",
    undoingId: null,
  });

  /**
   * Widen the server window by a month, or further back if the next older
   * row (for `account`, or any account) is older than that, so a press
   * always brings something in. Returns whether it loaded.
   */
  const loadOlderMatches = useCallback(
    async (account: string | null): Promise<boolean> => {
      if (loadingOlderMatches) return false;
      const latest = account
        ? olderMatchesByAccount[account]
        : Object.values(olderMatchesByAccount).reduce<string | undefined>(
            (newest, d) => (newest === undefined || d > newest ? d : newest),
            undefined,
          );
      if (!latest) return false;
      setLoadingOlderMatches(true);
      try {
        const current = matchCacheSinceDate;
        const base = /^\d{4}-\d{2}-\d{2}$/.test(current)
          ? new Date(`${current}T00:00:00Z`)
          : new Date();
        base.setUTCDate(base.getUTCDate() - MATCH_CACHE_LOAD_MORE_DAYS);
        const monthBack = base.toISOString().slice(0, 10);
        const nextSince = latest < monthBack ? latest : monthBack;

        const res = await fetch(`/api/reconciliation/match-cache?since=${nextSince}`, {
          cache: "no-store",
        });
        if (!res.ok) return false;
        const data = (await res.json()) as {
          matchesByAccount?: Record<string, MatchResult[]>;
          olderByAccount?: Record<string, string>;
        };
        const fetched =
          data.matchesByAccount && typeof data.matchesByAccount === "object" && !Array.isArray(data.matchesByAccount)
            ? data.matchesByAccount
            : {};
        setMatchesByAccount(fetched);
        setOlderMatchesByAccount(data.olderByAccount ?? {});
        setMatchCacheSinceDate(nextSince);
        return true;
      } catch {
        // Non-fatal; the button stays and can be pressed again.
        return false;
      } finally {
        setLoadingOlderMatches(false);
      }
    },
    [loadingOlderMatches, matchCacheSinceDate, olderMatchesByAccount],
  );

  const loadMemoryEntries = useCallback(async (account: string | null) => {
    setMemoryModal((prev) => ({ ...prev, loading: true, error: "" }));
    try {
      const query = account ? `?account=${encodeURIComponent(account)}` : "";
      const res = await fetch(`/api/reconciliation/memory${query}`, { cache: "no-store" });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error ?? `Memory fetch failed (${res.status})`);
      }
      const data = (await res.json()) as { entries?: MemoryEntry[] };
      setMemoryModal((prev) => ({
        ...prev,
        loading: false,
        entries: Array.isArray(data.entries) ? data.entries : [],
        error: "",
      }));
    } catch (err) {
      setMemoryModal((prev) => ({
        ...prev,
        loading: false,
        error: err instanceof Error ? err.message : "Failed to load memory",
      }));
    }
  }, []);

  const openMemoryModal = useCallback(
    (account: string | null) => {
      setMemoryModal((prev) => ({
        ...prev,
        open: true,
        account,
        entries: [],
        error: "",
        forgettingKey: null,
      }));
      void loadMemoryEntries(account);
    },
    [loadMemoryEntries],
  );

  const closeMemoryModal = useCallback(() => {
    setMemoryModal((prev) => ({ ...prev, open: false }));
  }, []);

  const handleForgetMemoryEntry = useCallback(
    async (entry: MemoryEntry) => {
      const key = `${entry.fingerprint}|${entry.bankAccountName}`;
      setMemoryModal((prev) => ({ ...prev, forgettingKey: key, error: "" }));
      try {
        const res = await fetch("/api/reconciliation/memory", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            fingerprint: entry.fingerprint,
            bankAccountName: entry.bankAccountName,
          }),
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(data.error ?? `Forget failed (${res.status})`);
        }
        setMemoryModal((prev) => ({
          ...prev,
          forgettingKey: null,
          entries: prev.entries.filter(
            (e) => !(e.fingerprint === entry.fingerprint && e.bankAccountName === entry.bankAccountName),
          ),
        }));
      } catch (err) {
        setMemoryModal((prev) => ({
          ...prev,
          forgettingKey: null,
          error: err instanceof Error ? err.message : "Failed to forget pattern",
        }));
      }
    },
    [],
  );

  const loadActivityEntries = useCallback(async (since: string, account: string | null) => {
    setActivityModal((prev) => ({ ...prev, loading: true, error: "" }));
    try {
      const accountQuery = account ? `&account=${encodeURIComponent(account)}` : "";
      const res = await fetch(`/api/reconciliation/activity?since=${since}${accountQuery}`, {
        cache: "no-store",
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error ?? `Activity fetch failed (${res.status})`);
      }
      const data = (await res.json()) as { entries?: ActivityEntry[]; since?: string };
      setActivityModal((prev) => ({
        ...prev,
        loading: false,
        entries: Array.isArray(data.entries) ? data.entries : [],
        since: data.since ?? since,
        error: "",
      }));
    } catch (err) {
      setActivityModal((prev) => ({
        ...prev,
        loading: false,
        error: err instanceof Error ? err.message : "Failed to load activity",
      }));
    }
  }, []);

  const openActivityModal = useCallback(
    (account: string | null) => {
      const initialSince = formatSinceDate(MATCH_CACHE_DEFAULT_DAYS);
      setActivityModal((prev) => ({
        ...prev,
        open: true,
        account,
        since: initialSince,
        entries: [],
        error: "",
        undoingId: null,
      }));
      void loadActivityEntries(initialSince, account);
    },
    [loadActivityEntries],
  );

  const closeActivityModal = useCallback(() => {
    setActivityModal((prev) => ({ ...prev, open: false }));
  }, []);

  const loadOlderActivity = useCallback(() => {
    const current = activityModal.since;
    const base = /^\d{4}-\d{2}-\d{2}$/.test(current)
      ? new Date(`${current}T00:00:00Z`)
      : new Date();
    base.setUTCDate(base.getUTCDate() - MATCH_CACHE_LOAD_MORE_DAYS);
    const next = base.toISOString().slice(0, 10);
    void loadActivityEntries(next, activityModal.account);
  }, [activityModal.since, activityModal.account, loadActivityEntries]);

  const handleUndoActivity = useCallback(
    async (entry: ActivityEntry) => {
      if (entry.revertedAt) return;
      setActivityModal((prev) => ({ ...prev, undoingId: entry.id, error: "" }));
      try {
        const res = await fetch(`/api/reconciliation/activity/${entry.id}/undo`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(data.error ?? `Undo failed (${res.status})`);
        }
        // Refresh activity list so the UI reflects reverted state.
        await loadActivityEntries(activityModal.since, activityModal.account);
      } catch (err) {
        setActivityModal((prev) => ({
          ...prev,
          undoingId: null,
          error: err instanceof Error ? err.message : "Failed to undo",
        }));
        return;
      }
      setActivityModal((prev) => ({ ...prev, undoingId: null }));
    },
    [activityModal.since, activityModal.account, loadActivityEntries],
  );

  const isBulkApprovableMatch = useCallback((match: MatchResult): boolean => {
    // Only suggested_match rows with a confident sheet candidate are bulk-approvable.
    // Transfers and questionable matches still require user judgment.
    if (match.matchType !== "suggested_match") return false;
    if (match.matchedSheetTransfer) return false; // Transfers need leg-direction validation.
    if (!match.matchedSheetExpense) return false;
    if (!match.matchedSheetExpense.rowId) return false;
    if ((match.confidenceScore ?? 0) < 1.0) return false;
    return true;
  }, []);

  const handleBulkApprove = useCallback(
    async (matchesToApprove: MatchResult[]) => {
      if (matchesToApprove.length === 0) return;
      setBulkApproving(true);
      setBulkError("");
      const bulkActionId =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

      const results = await Promise.all(
        matchesToApprove.map(async (match) => {
          const tx = match.bankTransaction;
          const sheet = match.matchedSheetExpense;
          const rowId = sheet?.rowId?.trim();
          if (!rowId) return { id: idForTx(tx), ok: false, reason: "Missing row id" };
          try {
            const res = await fetch("/api/reconciliation/claims", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                bankTransaction: {
                  hash: tx.hash,
                  accountName: tx.accountName,
                  amount: tx.amount,
                  date: tx.date,
                  description: tx.description,
                },
                links: [
                  { sheetName: "Expenses", sheetRowId: rowId, amount: Math.abs(tx.amount) },
                ],
                actor: "user",
                bulkActionId,
              }),
            });
            if (!res.ok) {
              const data = (await res.json().catch(() => ({}))) as { error?: string };
              return { id: idForTx(tx), ok: false, reason: data.error ?? `HTTP ${res.status}` };
            }
            // Memory increment (inlined to avoid forward-ref of recordMerchantMemory).
            try {
              const fingerprint = generateMerchantFingerprint(tx.description, tx.amount);
              void fetch("/api/reconciliation/memory", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  fingerprint,
                  bankAccountName: tx.accountName,
                  sheetCategory: sheet?.expenseType ?? null,
                }),
              });
            } catch {
              // best-effort
            }
            return { id: idForTx(tx), ok: true, rowId, tx, sheet };
          } catch (err) {
            return {
              id: idForTx(tx),
              ok: false,
              reason: err instanceof Error ? err.message : "Network error",
            };
          }
        }),
      );

      const successful = results.filter((r) => r.ok);
      const failures = results.filter((r) => !r.ok);

      if (successful.length > 0) {
        setProcessedHashes((prev) => {
          const next = new Set(prev);
          for (const r of successful) {
            if (r.tx) next.add(r.tx.hash);
          }
          return next;
        });
        setClaimedRowKeys((prev) => {
          const next = new Set(prev);
          for (const r of successful) {
            if (r.rowId) next.add(claimKey("Expenses", r.rowId));
          }
          return next;
        });
        const successIds = new Set(successful.map((r) => r.id));
        setMatchesByAccount((prev) => {
          const next: Record<string, MatchResult[]> = {};
          for (const [account, rows] of Object.entries(prev)) {
            next[account] = rows.map((row) => {
              const id = idForTx(row.bankTransaction);
              if (!successIds.has(id)) return row;
              return {
                ...row,
                matchType: "exact_match",
                reason: "Bulk approved.",
              };
            });
          }
          return next;
        });
        void refreshBankHashesWithNeonClaim();
      }

      setBulkSelected(new Set());
      setBulkApproving(false);
      if (failures.length > 0) {
        setBulkError(
          `Approved ${successful.length} of ${matchesToApprove.length}. ${failures.length} failed: ${failures
            .slice(0, 3)
            .map((f) => f.reason)
            .join("; ")}${failures.length > 3 ? "…" : ""}`,
        );
      }
    },
    // refreshBankHashesWithNeonClaim is deliberately absent: it is declared
    // below, so naming it here is a TDZ error (the dep array is evaluated at
    // render time, unlike the call in the body). It is a []-dep useCallback, so
    // its identity never changes and there is nothing to go stale.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const refreshBankHashesWithNeonClaim = useCallback(async () => {
    try {
      const [claimsRes, transferRes] = await Promise.all([
        fetch("/api/reconciliation/claims", { cache: "no-store" }),
        fetch("/api/reconciliation/transfer-claims", { cache: "no-store" }),
      ]);
      const next = new Set<string>();
      if (claimsRes.ok) {
        const data = (await claimsRes.json()) as { claims?: Array<{ bankHash?: string }> };
        for (const c of data.claims ?? []) {
          if (c.bankHash) next.add(String(c.bankHash));
        }
      }
      if (transferRes.ok) {
        const data = (await transferRes.json()) as { claims?: Array<{ bankHash?: string }> };
        for (const c of data.claims ?? []) {
          if (c.bankHash) next.add(String(c.bankHash));
        }
      }
      setBankHashesWithNeonClaim(next);
    } catch {
      // Non-fatal; reopen-review logic may be conservative until next refresh.
    }
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function loadFromNeon() {
      try {
        const initialSince = formatSinceDate(MATCH_CACHE_DEFAULT_DAYS);
        const [matchCacheRes, csvRowsRes] = await Promise.all([
          fetch(`/api/reconciliation/match-cache?since=${initialSince}`, { cache: "no-store" }),
          fetch("/api/reconciliation/csv-rows", { cache: "no-store" }),
        ]);
        if (cancelled) return;

        let neonMatches: Record<string, MatchResult[]> = {};
        let neonCsvRows: Record<string, string[][]> = {};

        if (matchCacheRes.ok) {
          const data = (await matchCacheRes.json()) as {
            matchesByAccount?: Record<string, MatchResult[]>;
            olderByAccount?: Record<string, string>;
          };
          if (data.matchesByAccount && typeof data.matchesByAccount === "object" && !Array.isArray(data.matchesByAccount)) {
            neonMatches = data.matchesByAccount;
          }
          setOlderMatchesByAccount(data.olderByAccount ?? {});
        }
        if (csvRowsRes.ok) {
          const data = (await csvRowsRes.json()) as { rowsByAccount?: Record<string, string[][]> };
          if (data.rowsByAccount && typeof data.rowsByAccount === "object" && !Array.isArray(data.rowsByAccount)) {
            neonCsvRows = data.rowsByAccount;
          }
        }

        if (cancelled) return;

        // The old localStorage -> Neon migration is gone. It read an unscoped
        // key, so on a shared browser it would have pushed one user's cached
        // reconciliation state into another user's account. Neon is the only
        // source of truth now.

        setMatchesByAccount(neonMatches);
        statementCsvRowsByAccountRef.current = neonCsvRows;
      } catch {
        // Non-fatal; page works with empty state.
      } finally {
        if (!cancelled) setNeonStateLoading(false);
      }
    }

    void loadFromNeon();
    return () => { cancelled = true; };
  }, []);

  // localStorage persistence removed — Neon is the source of truth for matchesByAccount and CSV rows.

  useEffect(() => {
    let cancelled = false;

    async function loadProcessedAndDismissals() {
      try {
        const [processedRes, dismissalsRes, userDismissalsRes] = await Promise.all([
          fetch("/api/reconciliation/processed", { cache: "no-store" }),
          fetch("/api/reconciliation/dismissals", { cache: "no-store" }),
          fetch("/api/reconciliation/user-dismissals", { cache: "no-store" }),
        ]);
        if (cancelled) return;
        if (processedRes.ok) {
          const data = (await processedRes.json()) as { hashes?: string[] };
          setProcessedHashes(new Set((data.hashes ?? []).map((hash) => String(hash))));
        }
        if (dismissalsRes.ok) {
          const data = (await dismissalsRes.json()) as {
            dismissals?: Array<{ hash: string; accountName: string; note: string }>;
          };
          const map: Record<string, string> = {};
          for (const d of data.dismissals ?? []) {
            map[`${d.accountName}|${d.hash}`] = d.note;
          }
          setDismissalNotesById(map);
        }
        if (userDismissalsRes.ok) {
          const data = (await userDismissalsRes.json()) as {
            dismissedKeys?: string[];
            dismissals?: Array<{ sheetName: string; sheetRowId: string; note: string }>;
          };
          const keys = new Set<string>((data.dismissedKeys ?? []).map((k) => String(k)));
          setUserDismissedRowKeys(keys);
          const noteMap: Record<string, string> = {};
          for (const d of data.dismissals ?? []) {
            noteMap[claimKey(d.sheetName, d.sheetRowId)] = d.note;
          }
          setUserDismissalNotesByEntryId(noteMap);
        }
      } catch {
        // Keep in-memory defaults if fetch fails.
      }
    }

    void loadProcessedAndDismissals();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function loadUploadedFilesFromNeon() {
      try {
        const res = await fetch("/api/reconciliation/uploaded-files", { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as { filesByAccount?: Record<string, string[]> };
        if (cancelled) return;
        setUploadedFilesByAccount(data.filesByAccount ?? {});
      } catch {
        // Non-critical UI history can stay empty if unavailable.
      }
    }

    // The legacy localStorage upload-history migration was removed with the
    // rest of the unscoped-cache reads: it would have replayed one user's file
    // history into whoever happened to be signed in.

    void loadUploadedFilesFromNeon();
    return () => {
      cancelled = true;
    };
  }, []);

  /** Logged entries have had their first load (or failed it) — a balance input. */
  const [userInputtedLoaded, setUserInputtedLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;

    async function loadUserInputtedState() {
      try {
        const [rows, transfers, claimsRes, transferClaimsRes] = await Promise.all([
          getExpenses(),
          getTransfers(),
          fetch("/api/reconciliation/claims", { cache: "no-store" }),
          fetch("/api/reconciliation/transfer-claims", { cache: "no-store" }),
        ]);
        if (!claimsRes.ok || !transferClaimsRes.ok) return;

        const claimsData = (await claimsRes.json()) as {
          claimedRowIds?: string[];
          claims?: Array<{ bankHash?: string }>;
        };
        const claimedRows = new Set((claimsData.claimedRowIds ?? []).map((id) => String(id)));
        const transferClaimsData = (await transferClaimsRes.json()) as {
          statusByRowId?: TransferClaimStatusByRowId;
          claims?: Array<{ bankHash?: string }>;
        };
        const bankHashSet = new Set<string>();
        for (const c of claimsData.claims ?? []) {
          if (c.bankHash) bankHashSet.add(String(c.bankHash));
        }
        for (const c of transferClaimsData.claims ?? []) {
          if (c.bankHash) bankHashSet.add(String(c.bankHash));
        }
        if (cancelled) return;
        setSheetExpenses(rows);
        setSheetTransfers(transfers);
        setClaimedRowKeys(claimedRows);
        setBankHashesWithNeonClaim(bankHashSet);
        setTransferClaimStatusByRowId(transferClaimsData.statusByRowId ?? {});
      } catch {
        // Home view still works with partial/no user-inputted reconciliation data.
      } finally {
        if (!cancelled) setUserInputtedLoaded(true);
      }
    }

    void loadUserInputtedState();
    return () => {
      cancelled = true;
    };
  }, []);

  const allMatches = useMemo(() => Object.values(matchesByAccount).flat(), [matchesByAccount]);

  const tabAccounts = useMemo(() => {
    // The user's accounts, plus any account id that still has stored matches
    // (e.g. an archived account) so its rows stay reachable.
    const merged: AccountOption[] = activeAccounts.map((a) => a.id);
    for (const account of Object.keys(matchesByAccount)) {
      if (!merged.includes(account)) merged.push(account);
    }
    return merged;
    // activeAccounts is load-bearing here and was missing: without it the memo
    // only recomputed when matchesByAccount changed, so whichever of the two
    // fetches finished LAST decided the list. When /api/accounts lost that race
    // — common, since it waits on the session — this kept the empty snapshot and
    // the panel showed only accounts that happened to have cached matches.
  }, [activeAccounts, matchesByAccount]);


  /**
   * Confirmed statement balances, one per account.
   *
   * An anchor *replaces* the opening balance and everything dated on or before
   * it (`shouldApplyByAnchor`), so it is the mechanism for "my balance has
   * drifted, make it right" — it corrects the running total without editing a
   * single transaction.
   */
  const [accountAnchors, setAccountAnchors] = useState<AccountAnchor[]>([]);

  const refreshAnchors = useCallback(async () => {
    try {
      setAccountAnchors(await getAccountAnchors());
    } catch {
      // Balances simply fall back to opening balance + full history.
    }
  }, []);

  const [anchorsLoaded, setAnchorsLoaded] = useState(false);
  useEffect(() => {
    void refreshAnchors().finally(() => setAnchorsLoaded(true));
  }, [refreshAnchors]);

  /**
   * The balances this page last settled on for this user. Every balance input
   * — logged entries, anchors, the statement summary — arrives on its own
   * request, so computing from whatever has landed so far walked each balance
   * through several wrong figures in the first second. Until all of them are
   * in, the page shows these instead, so a visit opens on last time's numbers
   * and moves only by what actually changed since.
   *
   * Read in a layout effect (after hydration, before the first paint) rather
   * than during render, where it would differ from the server's render, which
   * can't see localStorage. See ExpensesDataContext.
   */
  const [cachedBalances, setCachedBalances] = useState<CachedReconcileBalances | null>(null);

  const anchorByAccount = useMemo(() => {
    const map = new Map<string, AccountAnchor>();
    for (const anchor of accountAnchors) map.set(anchor.accountName, anchor);
    return map;
  }, [accountAnchors]);

  /**
   * What each account's stored statements add up to. Accounts with statements
   * take their balance from these rows, so it has to follow every upload,
   * clear, claim and dismissal on this page. Rather than thread a refetch
   * through each handler, it follows the state those handlers all end by
   * setting, debounced so one bulk approve costs one request.
   */
  // Seeded from the cache so the account header's bank line ("From … via
  // Plaid") and reversed-direction check don't pop in after the fetch.
  const [statementInputs, setStatementInputs] = useState<StatementBalanceInputs | null>(null);
  const [statementInputsLoaded, setStatementInputsLoaded] = useState(false);

  useLayoutEffect(() => {
    const cached = readScopedCache<CachedReconcileBalances>(CACHE_KEYS.reconcileBalances, userId);
    setCachedBalances(cached);
    // Only seeds: a summary already fetched is never replaced by the cache's.
    setStatementInputs((current) => current ?? cached?.statementInputs ?? null);
  }, [userId]);

  const refreshStatementInputs = useCallback(async () => {
    try {
      setStatementInputs(await getStatementBalanceInputs());
    } catch {
      // Keep the last good summary; with none, balances use logged entries alone.
    }
  }, []);

  // The first read goes out at once rather than behind the debounce below,
  // which the initial load's own state changes would keep pushing back.
  useEffect(() => {
    void refreshStatementInputs().finally(() => setStatementInputsLoaded(true));
  }, [refreshStatementInputs]);

  useEffect(() => {
    const timer = window.setTimeout(() => void refreshStatementInputs(), 800);
    return () => window.clearTimeout(timer);
  }, [
    refreshStatementInputs,
    matchesByAccount,
    processedHashes,
    claimedRowKeys,
    bankHashesWithNeonClaim,
    transferClaimStatusByRowId,
    userDismissedRowKeys,
    accounts,
  ]);

  /**
   * Flip an account's `outflow_is_positive`. Only offered when its claimed bank
   * lines say the detected guess is backwards. Sent as its own field, not a
   * whole CSV profile, because the flag changes no hash and so must not clear
   * the match cache the way a remapping does.
   */
  const [flippingDirectionFor, setFlippingDirectionFor] = useState<string | null>(null);
  const flipStatementDirection = useCallback(
    async (accountId: string) => {
      const account = accountsById.get(accountId);
      if (!account?.csvProfile) return;
      setFlippingDirectionFor(accountId);
      try {
        const res = await fetch(`/api/accounts/${encodeURIComponent(accountId)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ outflowIsPositive: !account.csvProfile.outflowIsPositive }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `Update failed (${res.status})`);
        if (Array.isArray(body.accounts)) setAccounts(body.accounts);
        await refreshStatementInputs();
      } catch (err) {
        await stashAlert(err instanceof Error ? err.message : "Failed to update the account.");
      } finally {
        setFlippingDirectionFor(null);
      }
    },
    [accountsById, refreshStatementInputs, setAccounts],
  );

  /**
   * The same computation the dashboard and net-worth pages run, over state this
   * page already holds — so the number here can't disagree with those.
   */
  const liveAccountBalances = useMemo(
    () =>
      computeAccountBalances(
        sheetExpenses,
        sheetTransfers,
        accountAnchors,
        activeAccounts,
        statementInputs,
      ),
    [accountAnchors, activeAccounts, sheetExpenses, sheetTransfers, statementInputs],
  );

  /** Every balance input has had its first load, so the live figures are real. */
  const balancesSettled = userInputtedLoaded && anchorsLoaded && statementInputsLoaded;

  // What the page shows: last visit's figures until this visit's settle. An
  // account the cache doesn't know (new since) shows its live figure.
  const accountBalances = useMemo(
    () =>
      balancesSettled || !cachedBalances
        ? liveAccountBalances
        : { ...liveAccountBalances, ...cachedBalances.balances },
    [balancesSettled, cachedBalances, liveAccountBalances],
  );
  useEffect(() => {
    if (!balancesSettled) return;
    writeScopedCache(CACHE_KEYS.reconcileBalances, userId, {
      balances: liveAccountBalances,
      statementInputs,
    } satisfies CachedReconcileBalances);
  }, [balancesSettled, liveAccountBalances, statementInputs, userId]);

  const statementRowsByAccount = useMemo(() => {
    const byAccount: Record<string, MatchResult[]> = {};
    tabAccounts.forEach((account) => {
      byAccount[account] = sortByNewestDate(
        (matchesByAccount[account] ?? []).filter(
          (row) => row.bankTransaction.accountName === account,
        ),
        (row) => row.bankTransaction.date,
      );
    });
    return byAccount;
  }, [matchesByAccount, tabAccounts]);

  const statementReviewRowsByAccount = useMemo(() => {
    // A re-imported statement that overlaps a prior upload produces a second copy
    // of a transaction whenever a non-identifying column differs (e.g. the running
    // balance). The copies share a date/amount/description, so they collapse to the
    // same base hash but get distinct "-2"/"-3" disambiguation suffixes. The original
    // copy is claimed/processed (and shows in the matched section); the suffixed copy
    // is unclaimed and would otherwise reappear here as unmatched — the same bank
    // transaction showing up in both sections. Strip the suffix to compare identity.
    const baseHash = (hash: string) => hash.replace(/-\d+$/, "");
    const byAccount: Record<string, MatchResult[]> = {};
    tabAccounts.forEach((account) => {
      const rows = statementRowsByAccount[account];

      // Count how many times each transaction identity is already represented as a
      // matched or closed row for this account.
      const resolvedBaseCount = new Map<string, number>();
      for (const match of rows) {
        const id = idForTx(match.bankTransaction);
        const hash = match.bankTransaction.hash;
        if (disconnectedIds.has(id)) continue;
        if (
          isProcessedWithoutNeonClaim(
            match,
            processedHashes,
            dismissalNotesById,
            bankHashesWithNeonClaim,
          )
        ) {
          continue;
        }
        const isResolved =
          processedHashes.has(hash) ||
          (match.matchType === "exact_match" && hasLinkedUserInputtedEntry(match)) ||
          hasLinkedOrClaimedEntry(match, bankHashesWithNeonClaim);
        if (!isResolved) continue;
        const b = baseHash(hash);
        resolvedBaseCount.set(b, (resolvedBaseCount.get(b) ?? 0) + 1);
      }

      // Suppress pending rows that duplicate a resolved row, but only up to the
      // number of resolved copies — so genuine duplicate purchases that both still
      // need matching are preserved.
      const consumed = new Map<string, number>();
      byAccount[account] = rows.filter((match) => {
        const id = idForTx(match.bankTransaction);
        const hash = match.bankTransaction.hash;
        if (disconnectedIds.has(id)) return true;
        if (
          isProcessedWithoutNeonClaim(
            match,
            processedHashes,
            dismissalNotesById,
            bankHashesWithNeonClaim,
          )
        ) {
          return true;
        }
        if (processedHashes.has(hash)) return false;
        if (!isStatementManualReview(match)) return false;

        const b = baseHash(hash);
        const available = resolvedBaseCount.get(b) ?? 0;
        const used = consumed.get(b) ?? 0;
        if (used < available) {
          consumed.set(b, used + 1);
          return false;
        }
        return true;
      });
    });
    return byAccount;
  }, [
    bankHashesWithNeonClaim,
    disconnectedIds,
    dismissalNotesById,
    processedHashes,
    statementRowsByAccount,
    tabAccounts,
  ]);

  const statementCompletedRowsByAccount = useMemo(() => {
    const byAccount: Record<string, MatchResult[]> = {};
    tabAccounts.forEach((account) => {
      byAccount[account] = statementRowsByAccount[account].filter((match) => {
        const id = idForTx(match.bankTransaction);
        if (disconnectedIds.has(id)) return false;
        if (
          isProcessedWithoutNeonClaim(
            match,
            processedHashes,
            dismissalNotesById,
            bankHashesWithNeonClaim,
          )
        ) {
          return false;
        }
        if (!processedHashes.has(match.bankTransaction.hash)) return false;
        const dismissed = Boolean(dismissalNotesById[id]);
        const linkedOrClaimed = hasLinkedOrClaimedEntry(match, bankHashesWithNeonClaim);
        const completedWithoutExactSheet =
          match.matchType !== "exact_match" || !linkedOrClaimed;
        return completedWithoutExactSheet || dismissed;
      });
    });
    return byAccount;
  }, [
    bankHashesWithNeonClaim,
    dismissalNotesById,
    processedHashes,
    disconnectedIds,
    statementRowsByAccount,
    tabAccounts,
  ]);

  const statementAutoMatchedRowsByAccount = useMemo(() => {
    const byAccount: Record<string, MatchResult[]> = {};
    tabAccounts.forEach((account) => {
      byAccount[account] = statementRowsByAccount[account].filter((match) => {
        const id = idForTx(match.bankTransaction);
        if (disconnectedIds.has(id)) return false;
        if (dismissalNotesById[id]) return false;
        return match.matchType === "exact_match" && hasLinkedUserInputtedEntry(match);
      });
    });
    return byAccount;
  }, [dismissalNotesById, disconnectedIds, statementRowsByAccount, tabAccounts]);

  const autoCompletedExpenseSignatures = useMemo(() => {
    const signatures = new Set<string>();
    for (const match of allMatches) {
      const isCompleted =
        match.matchType === "exact_match" || processedHashes.has(match.bankTransaction.hash);
      if (!isCompleted || !match.matchedSheetExpense) continue;
      signatures.add(buildSheetExpenseSignatureFromRow(match.matchedSheetExpense));
    }
    return signatures;
  }, [allMatches, processedHashes]);

  const expenseRowIdsLinkedByExactMatch = useMemo(() => {
    const ids = new Set<string>();
    for (const match of allMatches) {
      if (match.matchType !== "exact_match" || !match.matchedSheetExpense) continue;
      const id = String(match.matchedSheetExpense.rowId ?? "").trim();
      if (id) ids.add(id);
    }
    return ids;
  }, [allMatches]);

  const autoCompletedTransferSignatures = useMemo(() => {
    const signatures = new Set<string>();
    for (const match of allMatches) {
      if (!match.matchedSheetTransfer) continue;
      const rowId = String(match.matchedSheetTransfer.transferRowId ?? "").trim();
      if (rowId) {
        const status = transferClaimStatusByRowId[rowId];
        if (!status?.isComplete) continue;
      } else {
        const isCompleted =
          match.matchType === "exact_match" || processedHashes.has(match.bankTransaction.hash);
        if (!isCompleted) continue;
      }
      signatures.add(
        buildTransferSignature(
          Number(match.matchedSheetTransfer.amount ?? 0),
          match.matchedSheetTransfer.timestamp ?? match.matchedSheetTransfer.date,
          match.matchedSheetTransfer.transferFrom,
          match.matchedSheetTransfer.transferTo,
        ),
      );
    }
    return signatures;
  }, [allMatches, processedHashes, transferClaimStatusByRowId]);

  /**
   * Transfer rows a bank-feed line was recorded as, and on which accounts.
   * Those legs are matched without a transfer claim (MatchResult.feedLinked),
   * so leg counting below has to see them too.
   */
  const feedTransferLegAccounts = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const m of allMatches) {
      if (!m.feedLinked) continue;
      const rowId = String(m.matchedSheetTransfer?.transferRowId ?? "").trim();
      if (!rowId) continue;
      const legs = map.get(rowId) ?? new Set<string>();
      legs.add(m.bankTransaction.accountName);
      map.set(rowId, legs);
    }
    return map;
  }, [allMatches]);

  const userInputtedEntries = useMemo(() => {
    /**
     * Join the parts that exist, skipping the ones that don't.
     *
     * `enteredByName` is only sent when this Stash is shared AND that person
     * set a name, so there is no household check to do here — an absent value
     * means the line reads exactly as it did before sharing existed.
     */
    const joinParts = (...parts: Array<string | undefined>) =>
      parts.map((p) => p?.trim()).filter(Boolean).join(" • ");
    const fedAccountIds = new Set(feedAccounts.map((a) => a.accountId));

    const expenseEntries: UserInputtedEntry[] = sheetExpenses.map((row, index) => {
      const rowId = (row.rowId ?? "").trim();
      const key = rowId ? claimKey("Expenses", rowId) : `Expenses:missing:${index}`;
      const claimed = rowId ? claimedRowKeys.has(claimKey("Expenses", rowId)) : false;
      const dateValue = sheetExpenseDateRaw(row);
      const tiedByExactMatch = Boolean(rowId && expenseRowIdsLinkedByExactMatch.has(rowId));
      const autoCompleted = autoCompletedExpenseSignatures.has(buildSheetExpenseSignatureFromRow(row));
      const userDismissed = userDismissedRowKeys.has(key);
      const accountId = row.account?.trim() || undefined;
      // Rows predating accounts, and rows whose account was hard-deleted before
      // deletion became soft, have nothing to name — omit the segment rather
      // than printing a placeholder. `labelFor` never yields a raw UUID.
      const accountLabel = accountId ? labelFor(accountId) : undefined;
      const amountDateLine = joinParts(fmtMoney(Number(row.amount ?? 0)), fmtDate(dateValue));
      const detailLine = joinParts(
        row.expenseType?.trim() || "Uncategorized",
        accountLabel,
        row.enteredByName,
      );
      return {
        id: key,
        source: "Expenses",
        dateValue,
        day: entryDay(row),
        title: row.description || row.expenseType || "Expense row",
        amountDateLine,
        detailLine,
        subtitle: joinParts(amountDateLine, detailLine),
        amount: Number(row.amount ?? 0),
        isCompleted: claimed || tiedByExactMatch || autoCompleted || userDismissed,
        expenseAccount: accountId,
        accountLabel,
        expenseType: row.expenseType || undefined,
        description: row.description || undefined,
        rowId: rowId || undefined,
        unconfirmed: isUnconfirmed(row),
        fromAlert: row.source === "email",
        pendingAtBank: Boolean(row.isPending && row.source === "email" && accountId && fedAccountIds.has(accountId)),
      };
    });

    const transferEntries: UserInputtedEntry[] = sheetTransfers.map((row, index) => {
      const rowId = (row.transferRowId ?? "").trim();
      const status = rowId ? transferClaimStatusByRowId[rowId] : undefined;
      const dateValue = sheetTransferDateRaw(row);
      const title = `${labelFor(row.transferFrom) || "—"} → ${labelFor(row.transferTo) || "—"}`;
      const autoCompleted = autoCompletedTransferSignatures.has(
        buildTransferSignature(
          Number(row.amount ?? 0),
          dateValue || undefined,
          row.transferFrom,
          row.transferTo,
        ),
      );
      // Matched through the bank feed: every side that is one of your
      // accounts has a feed line or a claimed leg. A side that isn't an
      // account (Other, Cash…) has no statement to appear on.
      const feedLegs = rowId ? feedTransferLegAccounts.get(rowId) : undefined;
      const feedComplete =
        feedLegs !== undefined &&
        [row.transferFrom, row.transferTo].every((side) => {
          const id = (side ?? "").trim();
          if (!id || !accountsById.has(id)) return true;
          return feedLegs.has(id) || (status?.claimedAccounts ?? []).includes(id);
        });
      const tid = rowId ? `Transfers:${rowId}` : `Transfers:missing:${index}`;
      const userDismissed = userDismissedRowKeys.has(tid);
      const amountDateLine = joinParts(fmtMoney(Number(row.amount ?? 0)), fmtDate(dateValue));
      // Half-done 2-leg transfers say so. Otherwise "still in the list" is the
      // only signal that one side is outstanding, which reads as a bug.
      const legNote =
        status && status.expectedLegs === 2 && status.claimedCount > 0 && !status.isComplete
          ? `${status.claimedCount} of ${status.expectedLegs} legs claimed`
          : undefined;
      // No account segment: `title` is already "From → To".
      const detailLine = joinParts("Transfer", legNote, row.enteredByName);
      return {
        id: tid,
        source: "Transfers",
        dateValue,
        day: entryDay(row),
        title,
        amountDateLine,
        detailLine,
        subtitle: joinParts(amountDateLine, detailLine),
        amount: Number(row.amount ?? 0),
        /**
         * Completion is the leg count and nothing else.
         *
         * `claimedRowKeys` is deliberately NOT consulted here. It is built from
         * `/claims`, whose `claimedRowIds` covers every sheet_name including
         * 'Transfers' — so one claimed leg made a 2-leg transfer look finished,
         * dropped it out of review, and left the second leg unreachable. Legs
         * live in `reconciliation_transfer_claim_links`; `status.isComplete`
         * (claimedCount >= expectedLegs) is the only honest answer. Do not add
         * `claimed ||` back.
         */
        isCompleted: Boolean(status?.isComplete) || feedComplete || autoCompleted || userDismissed,
        // Every feed line behind it is still pending, and it touches an account
        // a bank connection feeds. A transfer row has no is_pending of its own.
        pendingAtBank: Boolean(
          row.feedPending &&
            [row.transferFrom, row.transferTo].some((side) => fedAccountIds.has((side ?? "").trim())),
        ),
        transferFrom: row.transferFrom,
        transferTo: row.transferTo,
        transferLegsClaimed: status?.claimedCount,
        transferLegsExpected: status?.expectedLegs,
      };
    });

    return sortByNewestDate([...expenseEntries, ...transferEntries], (entry) => entry.dateValue);
  }, [
    accountsById,
    autoCompletedExpenseSignatures,
    autoCompletedTransferSignatures,
    claimedRowKeys,
    expenseRowIdsLinkedByExactMatch,
    feedAccounts,
    feedTransferLegAccounts,
    labelFor,
    sheetExpenses,
    sheetTransfers,
    transferClaimStatusByRowId,
    userDismissedRowKeys,
  ]);

  /** Unprocessed bank lines across accounts that nothing is linked to yet: the lines a
   *  recorded entry may be suggested or claimed against. Also includes "processed without
   *  claim" rows (hash in processedHashes but no claim link) because those show in the
   *  review queue and should be selectable for re-linking.
   *
   *  A line already linked to an entry is left out — a saved claim (expense or transfer
   *  leg), or an exact match the matcher or the bank feed made (`feedLinked` has no claim
   *  and no processed marker, so the processed check alone never caught it). Offering it
   *  would suggest one bank charge for two entries, and claiming it would link the one
   *  charge to both. Disconnect the existing link first to free a line. */
  const allUnprocessedStatementMatchesForClaim = useMemo(() => {
    const list: MatchResult[] = [];
    for (const account of tabAccounts) {
      for (const m of statementRowsByAccount[account] ?? []) {
        if (bankHashesWithNeonClaim.has(m.bankTransaction.hash)) continue;
        if (m.matchType === "exact_match" && hasLinkedUserInputtedEntry(m)) continue;
        if (processedHashes.has(m.bankTransaction.hash)) {
          if (!isProcessedWithoutNeonClaim(m, processedHashes, dismissalNotesById, bankHashesWithNeonClaim)) continue;
        }
        list.push(m);
      }
    }
    return sortByNewestDate(list, (match) => match.bankTransaction.date);
  }, [bankHashesWithNeonClaim, dismissalNotesById, processedHashes, statementRowsByAccount, tabAccounts]);

  const userInputtedReviewRows = useMemo(
    () => userInputtedEntries.filter((e) => !e.isCompleted),
    [userInputtedEntries],
  );

  const homeRowsWithSuggestedBank = useMemo(
    () =>
      userInputtedReviewRows.map((entry) => ({
        entry,
        suggestedBank: findBestStatementMatchForUserEntry(entry, allUnprocessedStatementMatchesForClaim),
      })),
    [allUnprocessedStatementMatchesForClaim, userInputtedReviewRows],
  );

  const homeFilteredIncompleteRows = useMemo(() => {
    let rows = homeRowsWithSuggestedBank;
    const q = normalizeText(homeSearchQuery);
    if (q) {
      rows = rows.filter(({ entry, suggestedBank }) => {
        const tx = suggestedBank?.bankTransaction;
        const hay = [
          entry.title,
          entry.subtitle,
          entry.source,
          entry.accountLabel,
          labelFor(entry.transferFrom),
          labelFor(entry.transferTo),
          amountSearchText(entry.amount),
          tx?.description,
          labelFor(tx?.accountName),
          tx?.date,
          amountSearchText(tx?.amount),
        ]
          .map((v) => normalizeText(v))
          .join(" ");
        return hay.includes(q);
      });
    }
    if (homeAccountFilter !== ALL_ACCOUNTS_OPTION) {
      rows = rows.filter(({ entry, suggestedBank }) => {
        if (suggestedBank?.bankTransaction.accountName === homeAccountFilter) return true;
        if (entry.source === "Expenses" && entry.expenseAccount === homeAccountFilter) return true;
        if (entry.source === "Transfers") {
          return (
            entry.transferFrom === homeAccountFilter || entry.transferTo === homeAccountFilter
          );
        }
        return false;
      });
    }
    if (homeFromAlertsOnly) rows = rows.filter(({ entry }) => entry.fromAlert === true);
    return rows;
  }, [homeAccountFilter, homeFromAlertsOnly, homeRowsWithSuggestedBank, homeSearchQuery, labelFor]);

  /**
   * Per account, the newest bank line Stash holds (uploaded or from the bank
   * feed): how far that account's statement reaches.
   */
  const lastBankLineByAccount = useMemo(() => {
    const out: Record<string, string> = {};
    for (const account of tabAccounts) {
      let last = statementInputs?.statements[account]?.lastDate ?? "";
      for (const m of statementRowsByAccount[account] ?? []) {
        if (m.bankTransaction.date > last) last = m.bankTransaction.date;
      }
      if (last) out[account] = last.slice(0, 10);
    }
    return out;
  }, [statementInputs, statementRowsByAccount, tabAccounts]);

  /**
   * The home list in two: entries that need a decision, and entries that are
   * only waiting for their bank line ("Waiting for the bank"). Display only:
   * nothing is matched, claimed or hidden differently.
   *
   * Waiting = no statement line suggested for it, and either it is pending
   * at the bank, or it is dated after (or within POSTING_GRACE_DAYS of) the
   * newest bank line on an account it touches — that statement simply
   * doesn't reach it yet. An entry on an account with no bank lines at all
   * has nothing coming, so it stays under Needs a match.
   */
  const { homeNeedsMatchRows, homeWaitingRows } = useMemo(() => {
    const needs: typeof homeFilteredIncompleteRows = [];
    const waiting: typeof homeFilteredIncompleteRows = [];
    for (const row of homeFilteredIncompleteRows) {
      const { entry, suggestedBank } = row;
      let isWaiting = false;
      if (!suggestedBank) {
        if (entry.pendingAtBank) isWaiting = true;
        else if (entry.day) {
          const accounts =
            entry.source === "Expenses" ? [entry.expenseAccount] : [entry.transferFrom, entry.transferTo];
          isWaiting = accounts.some((id) => {
            const last = id ? lastBankLineByAccount[id.trim()] : undefined;
            return Boolean(last) && entry.day > daysBefore(last as string, POSTING_GRACE_DAYS);
          });
        }
      }
      (isWaiting ? waiting : needs).push(row);
    }
    return { homeNeedsMatchRows: needs, homeWaitingRows: waiting };
  }, [homeFilteredIncompleteRows, lastBankLineByAccount]);

  // "See more" on the All lists fetches older matches for the filtered
  // account, or for any account when none is picked.
  const homeOlderScope = homeAccountFilter !== ALL_ACCOUNTS_OPTION ? homeAccountFilter : null;
  const homeHasOlderMatches = homeOlderScope
    ? Boolean(olderMatchesByAccount[homeOlderScope])
    : Object.keys(olderMatchesByAccount).length > 0;

  const allHomeMatchedMatches = useMemo(() => {
    const list: MatchResult[] = [];
    for (const account of tabAccounts) {
      list.push(...(statementAutoMatchedRowsByAccount[account] ?? []));
      list.push(...(statementCompletedRowsByAccount[account] ?? []));
    }
    return sortByNewestDate(list, (m) => m.bankTransaction.date);
  }, [statementAutoMatchedRowsByAccount, statementCompletedRowsByAccount, tabAccounts]);

  /** Real sheet ↔ bank pairs only (excludes “approve checkmark” / dismiss with no expense or transfer row). */
  const allHomeUserLinkedMatchedMatches = useMemo(
    () => allHomeMatchedMatches.filter((m) => hasLinkedOrClaimedEntry(m, bankHashesWithNeonClaim)),
    [allHomeMatchedMatches, bankHashesWithNeonClaim],
  );

  const allHomeStatementClosedOnlyMatches = useMemo(
    () => allHomeMatchedMatches.filter((m) => !hasLinkedOrClaimedEntry(m, bankHashesWithNeonClaim)),
    [allHomeMatchedMatches, bankHashesWithNeonClaim],
  );

  /**
   * The matched bank lines as tiles: a transfer's legs share one, keyed on its
   * row id. The input is newest-first, so each tile sits where its newest leg
   * did. Display only — every leg keeps its own claim and its own Disconnect.
   */
  const homeMatchedGroups = useMemo(() => {
    const groups: MatchedGroup[] = [];
    const byTransfer = new Map<string, MatchedGroup>();
    for (const match of allHomeUserLinkedMatchedMatches) {
      const transferRowId = match.matchedSheetTransfer?.transferRowId;
      if (!transferRowId) {
        groups.push({ key: idForTx(match.bankTransaction), matches: [match] });
        continue;
      }
      const existing = byTransfer.get(transferRowId);
      if (existing) {
        existing.matches.push(match);
        continue;
      }
      const group: MatchedGroup = { key: `transfer:${transferRowId}`, matches: [match] };
      byTransfer.set(transferRowId, group);
      groups.push(group);
    }
    return groups;
  }, [allHomeUserLinkedMatchedMatches]);

  /**
   * Tiles where any bank line (each carries the entry too) passes the search
   * and account filter — a search for one leg's wording shows the whole transfer.
   */
  const homeFilteredMatchedGroups = useMemo(() => {
    const q = normalizeText(homeSearchQuery);
    if (!q && homeAccountFilter === ALL_ACCOUNTS_OPTION) return homeMatchedGroups;
    const passes = (match: MatchResult): boolean => {
      if (q) {
        const tx = match.bankTransaction;
        const exp = match.matchedSheetExpense;
        const tr = match.matchedSheetTransfer;
        const hay = [
          tx.description,
          labelFor(tx.accountName),
          tx.date,
          amountSearchText(tx.amount),
          exp?.description,
          exp?.expenseType,
          labelFor(exp?.account),
          amountSearchText(exp?.amount),
          labelFor(tr?.transferFrom),
          labelFor(tr?.transferTo),
          amountSearchText(tr?.amount),
        ]
          .map((v) => normalizeText(v))
          .join(" ");
        if (!hay.includes(q)) return false;
      }
      if (homeAccountFilter !== ALL_ACCOUNTS_OPTION) {
        if (match.bankTransaction.accountName === homeAccountFilter) return true;
        if (match.matchedSheetExpense?.account === homeAccountFilter) return true;
        if (match.matchedSheetTransfer) {
          return (
            match.matchedSheetTransfer.transferFrom === homeAccountFilter ||
            match.matchedSheetTransfer.transferTo === homeAccountFilter
          );
        }
        return false;
      }
      return true;
    };
    return homeMatchedGroups.filter((group) => group.matches.some(passes));
  }, [homeAccountFilter, homeMatchedGroups, homeSearchQuery, labelFor]);

  /** Transfer tiles opened to show each bank line (closed: a "2 bank lines" chip). */
  const [expandedMatchedGroups, setExpandedMatchedGroups] = useState<Set<string>>(() => new Set());
  const toggleMatchedGroup = useCallback((key: string) => {
    setExpandedMatchedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const homeFilteredStatementClosedRows = useMemo(() => {
    let rows = allHomeStatementClosedOnlyMatches;
    const q = normalizeText(homeSearchQuery);
    if (q) {
      rows = rows.filter((match) => {
        const tx = match.bankTransaction;
        const tid = idForTx(tx);
        const note = dismissalNotesById[tid];
        const hay = [
          tx.description,
          labelFor(tx.accountName),
          tx.date,
          amountSearchText(tx.amount),
          note,
          match.matchType,
          match.reason,
        ]
          .map((v) => normalizeText(v))
          .join(" ");
        return hay.includes(q);
      });
    }
    if (homeAccountFilter !== ALL_ACCOUNTS_OPTION) {
      rows = rows.filter((match) => match.bankTransaction.accountName === homeAccountFilter);
    }
    return rows;
  }, [
    allHomeStatementClosedOnlyMatches,
    dismissalNotesById,
    homeAccountFilter,
    homeSearchQuery,
    labelFor,
  ]);

  const homeFilteredUserDismissedRows = useMemo(() => {
    let rows = userInputtedEntries.filter((e) => userDismissedRowKeys.has(e.id));
    const q = normalizeText(homeSearchQuery);
    if (q) {
      rows = rows.filter((entry) => {
        const hay = [
          entry.title,
          entry.subtitle,
          entry.source,
          entry.accountLabel,
          labelFor(entry.transferFrom),
          labelFor(entry.transferTo),
          amountSearchText(entry.amount),
          userDismissalNotesByEntryId[entry.id],
        ]
          .map((v) => normalizeText(v))
          .join(" ");
        return hay.includes(q);
      });
    }
    if (homeAccountFilter !== ALL_ACCOUNTS_OPTION) {
      rows = rows.filter((entry) => {
        if (entry.source === "Expenses" && entry.expenseAccount === homeAccountFilter) return true;
        if (entry.source === "Transfers") {
          return (
            entry.transferFrom === homeAccountFilter || entry.transferTo === homeAccountFilter
          );
        }
        return false;
      });
    }
    return sortByNewestDate(rows, (entry) => entry.dateValue);
  }, [
    homeAccountFilter,
    homeSearchQuery,
    labelFor,
    userDismissalNotesByEntryId,
    userDismissedRowKeys,
    userInputtedEntries,
  ]);

  const userClaimFilteredStatementLines = useMemo(() => {
    if (!userStatementClaimModal.open || !userStatementClaimModal.entry) return [];
    const entry = userStatementClaimModal.entry;
    const userCents = toCents(Math.abs(entry.amount));
    let list = allUnprocessedStatementMatchesForClaim.filter(
      (m) => toCents(Math.abs(m.bankTransaction.amount)) === userCents,
    );
    // Leg 2 is on the OTHER account: a transfer moves money between two
    // accounts, so its legs land in two different statements. Filtering by sign
    // instead looked equivalent but was not — whether an outflow parses positive
    // depends on each account's `outflow_is_positive`, a detection guess, and a
    // wrong one hid the genuine counterpart. The server enforces the same rule.
    const legRowId = userStatementClaimModal.legTransferRowId;
    if (userStatementClaimModal.legStage === 2 && legRowId) {
      const claimed = transferClaimStatusByRowId[legRowId]?.claimedAccounts ?? [];
      if (claimed.length > 0) {
        list = list.filter((m) => !claimed.includes(m.bankTransaction.accountName));
      }
    }
    if (userStatementClaimModal.accountFilter !== ALL_ACCOUNTS_OPTION) {
      list = list.filter(
        (m) => m.bankTransaction.accountName === userStatementClaimModal.accountFilter,
      );
    }
    const q = normalizeText(userStatementClaimModal.searchQuery);
    if (q) {
      list = list.filter((m) => {
        const tx = m.bankTransaction;
        return [tx.description, labelFor(tx.accountName), tx.date, amountSearchText(tx.amount)]
          .map((v) => normalizeText(v))
          .join(" ")
          .includes(q);
      });
    }
    return list;
  }, [
    allUnprocessedStatementMatchesForClaim,
    labelFor,
    transferClaimStatusByRowId,
    userStatementClaimModal,
  ]);

  const openQuickAdd = useCallback((match: MatchResult) => {
    const tx = match.bankTransaction;
    setQuickAdd({
      open: true,
      rowId: idForTx(tx),
      // Misc. when the household has one, else its first category.
      expenseType: tx.amount >= 0 ? "Income" : categoryNames.includes("Misc.") ? "Misc." : categoryNames[0] ?? "",
      amount: String(Math.abs(tx.amount).toFixed(2)),
      description: tx.description,
      submitting: false,
      error: "",
    });
  }, [categoryNames]);

  const closeQuickAdd = useCallback(() => {
    setQuickAdd((prev) => ({ ...prev, open: false, rowId: null, error: "", submitting: false }));
  }, []);

  const openSplitModal = useCallback(async (match: MatchResult) => {
    const tx = match.bankTransaction;
    setActionError("");
    try {
      const [freshSheetRows, freshTransfers, claimsRes, transferClaimsRes] = await Promise.all([
        getExpenses(),
        getTransfers(),
        fetch("/api/reconciliation/claims", { cache: "no-store" }),
        fetch("/api/reconciliation/transfer-claims", { cache: "no-store" }),
      ]);
      if (!claimsRes.ok) {
        const err = await claimsRes.json().catch(() => ({ error: claimsRes.statusText }));
        throw new Error(err.error || "Failed to load claimed sheet rows.");
      }
      const claimsData = (await claimsRes.json()) as {
        claimedRowIds?: string[];
        claims?: Array<{ bankHash?: string }>;
      };
      const claimedRows = new Set((claimsData.claimedRowIds ?? []).map((id) => String(id)));
      // Transfers are filtered by leg status, not by claimedRowIds — a transfer
      // with one of two legs claimed must stay selectable so the other leg can
      // be linked from here.
      const freshTransferStatus: TransferClaimStatusByRowId = transferClaimsRes.ok
        ? (((await transferClaimsRes.json()) as { statusByRowId?: TransferClaimStatusByRowId })
            .statusByRowId ?? {})
        : {};

      setSheetExpenses(freshSheetRows);
      setSheetTransfers(freshTransfers);
      setClaimedRowKeys(claimedRows);
      void refreshBankHashesWithNeonClaim();

      const expenseCandidates: SplitDraftLine[] = freshSheetRows
        .filter((row) => {
          const rowId = (row.rowId ?? "").trim();
          if (!rowId) return false;
          return !claimedRows.has(claimKey("Expenses", rowId));
        })
        .map((row) => {
          const rowId = (row.rowId ?? "").trim();
          return {
            key: claimKey("Expenses", rowId),
            sheetName: "Expenses" as const,
            rowId,
            amount: Math.abs(Number(row.amount)),
            expenseType: row.expenseType,
            description: row.description,
            timestamp: row.timestamp,
            date: row.date,
            account: row.account,
          };
        });

      const transferCandidates: SplitDraftLine[] = freshTransfers
        .filter((row) => {
          const rowId = (row.transferRowId ?? "").trim();
          if (!rowId) return false;
          return !freshTransferStatus[rowId]?.isComplete;
        })
        .map((row) => {
          const rowId = (row.transferRowId ?? "").trim();
          // The leg labels are resolved at render time by describeSplitCandidate,
          // not baked in here: labelFor depends on the loaded accounts, so a label
          // captured while they are still in flight freezes as "Unknown account"
          // for as long as the modal stays open.
          return {
            key: claimKey("Transfers", rowId),
            sheetName: "Transfers" as const,
            rowId,
            amount: Math.abs(Number(row.amount)),
            expenseType: "Transfer",
            description: row.description?.trim() ?? "",
            timestamp: row.timestamp,
            date: row.date,
            account: undefined,
            transferFrom: row.transferFrom,
            transferTo: row.transferTo,
          };
        });

      const availableCandidates = sortByNewestDate(
        [...expenseCandidates, ...transferCandidates],
        (r) => r.timestamp,
      );

      setSplitModal({
        open: true,
        rowId: idForTx(tx),
        selectedKeys: [],
        candidates: availableCandidates,
        transferExpectedLegs: 2,
        submitting: false,
        error: "",
      });
      setSplitSearchQuery("");
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to open claim modal.");
    }
  }, [refreshBankHashesWithNeonClaim]);

  const closeSplitModal = useCallback(() => {
    setSplitModal({
      open: false,
      rowId: null,
      selectedKeys: [],
      candidates: [],
      transferExpectedLegs: 2,
      submitting: false,
      error: "",
    });
    setSplitSearchQuery("");
  }, []);

  const openUserStatementClaimModal = useCallback((entry: UserInputtedEntry) => {
    // Reopening a transfer that already has a leg lands straight on leg 2 —
    // the first side is claimed, so there is nothing to re-pick.
    const resumingLegTwo =
      entry.source === "Transfers" &&
      entry.transferLegsExpected === 2 &&
      (entry.transferLegsClaimed ?? 0) === 1;
    setUserStatementClaimModal({
      open: true,
      entry,
      selectedBankRowId: null,
      searchQuery: "",
      accountFilter: ALL_ACCOUNTS_OPTION,
      transferExpectedLegs: 2,
      submitting: false,
      error: "",
      legStage: resumingLegTwo ? 2 : 1,
      firstLegLabel: null,
      legTransferRowId: null,
    });
  }, []);

  const closeUserStatementClaimModal = useCallback(() => {
    setUserStatementClaimModal({
      open: false,
      entry: null,
      selectedBankRowId: null,
      searchQuery: "",
      accountFilter: ALL_ACCOUNTS_OPTION,
      transferExpectedLegs: 2,
      submitting: false,
      error: "",
      legStage: 1,
      firstLegLabel: null,
      legTransferRowId: null,
    });
  }, []);

  const openTransferClaimModal = useCallback((match: MatchResult) => {
    const tx = match.bankTransaction;
    const rowId = String(match.matchedSheetTransfer?.transferRowId ?? "").trim();
    const status = rowId ? transferClaimStatusByRowId[rowId] : undefined;
    const expectedLegs = status?.expectedLegs === 1 ? 1 : 2;
    setTransferClaimModal({
      open: true,
      rowId: idForTx(tx),
      expectedLegs,
      submitting: false,
      error: "",
      pendingClaimSource: null,
    });
  }, [transferClaimStatusByRowId]);

  const closeTransferClaimModal = useCallback(() => {
    setTransferClaimModal({
      open: false,
      rowId: null,
      expectedLegs: 2,
      submitting: false,
      error: "",
      pendingClaimSource: null,
    });
  }, []);

  /**
   * Prefilled with what Stash currently thinks the balance is, so the field is
   * a diff against the bank rather than a blank box — you overtype it only if
   * the two disagree.
   *
   * The date defaults to today rather than the existing anchor's date: you are
   * confirming what the account holds *now*, and an older date would re-apply
   * every transaction since then on top of the figure you just typed.
   */
  const openAnchorModal = useCallback(
    (accountId: string) => {
      const balance = accountBalances[accountId];
      setAnchorModal({
        open: true,
        accountId,
        date: new Date().toISOString().slice(0, 10),
        balance: Number.isFinite(balance) ? Number(balance).toFixed(2) : "",
        loading: false,
        saving: false,
        error: "",
      });
    },
    [accountBalances],
  );

  const closeAnchorModal = useCallback(() => {
    setAnchorModal((prev) => ({
      ...prev,
      open: false,
      loading: false,
      saving: false,
      error: "",
    }));
  }, []);

  const handleSaveAnchor = useCallback(async () => {
    const confirmedBalance = Number(anchorModal.balance);
    if (!Number.isFinite(confirmedBalance)) {
      setAnchorModal((prev) => ({ ...prev, error: "Enter a valid balance." }));
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(anchorModal.date)) {
      setAnchorModal((prev) => ({ ...prev, error: "Select a valid statement date." }));
      return;
    }

    setAnchorModal((prev) => ({ ...prev, saving: true, error: "" }));
    try {
      const res = await fetch("/api/reconciliation/anchors", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accountName: anchorModal.accountId,
          confirmedBalance,
          asOfDate: anchorModal.date,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(err.error || `Failed to save statement balance (${res.status})`);
      }
      await refreshAnchors();
      closeAnchorModal();
    } catch (err) {
      setAnchorModal((prev) => ({
        ...prev,
        saving: false,
        error: err instanceof Error ? err.message : "Failed to save statement ending balance.",
      }));
    }
  }, [anchorModal.accountId, anchorModal.balance, anchorModal.date, closeAnchorModal, refreshAnchors]);

  const recordMerchantMemory = useCallback(async (tx: BankTransaction, sheetCategory?: string | null) => {
    try {
      const fingerprint = generateMerchantFingerprint(tx.description, tx.amount);
      await fetch("/api/reconciliation/memory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fingerprint,
          bankAccountName: tx.accountName,
          sheetCategory: sheetCategory ?? null,
        }),
      });
    } catch {
      // Memory recording is non-fatal — don't block the user's claim flow.
    }
  }, []);

  /**
   * Claim one leg of a transfer, and refresh the leg status afterwards.
   *
   * **Transfer legs go here and nowhere else.** They must never also be POSTed to
   * `/claims` as a `sheetName: "Transfers"` link, which four handlers used to do:
   *
   *  - `reconciliation_claim_links` is UNIQUE (user_id, sheet_name, sheet_row_id),
   *    so one transfer row id holds ONE link — leg 2 would 409.
   *  - `/claims` GET returns `claimedRowIds` for every sheet_name, so that row
   *    made `claimedRowKeys` report a half-claimed transfer as finished and the
   *    entry vanished from review before the second leg could be claimed.
   *
   * Nothing is lost by skipping it: the match route's `getClaimLinksByBankHashes`
   * already unions `reconciliation_transfer_claim_links` when restoring matches,
   * `bankHashesWithNeonClaim` merges both endpoints, and this route inserts the
   * `processed_transactions` row itself.
   */
  const claimTransferLeg = useCallback(
    async (args: {
      transferRowId: string;
      expectedLegs: 1 | 2;
      bankTransaction: BankTransaction;
      csvUploadId?: string | null;
    }): Promise<TransferLegResult> => {
      const res = await fetch("/api/reconciliation/transfer-claims", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          transferRowId: args.transferRowId,
          expectedLegs: args.expectedLegs,
          bankTransaction: {
            hash: args.bankTransaction.hash,
            accountName: args.bankTransaction.accountName,
            amount: args.bankTransaction.amount,
          },
          csvUploadId: args.csvUploadId ?? null,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(err.error || `Failed to claim transfer leg (${res.status})`);
      }
      const payload = (await res.json()) as {
        claimedCount?: number;
        expectedLegs?: number;
        isComplete?: boolean;
      };

      const claimedCount = Number(payload.claimedCount ?? 1);
      const expectedLegs = payload.expectedLegs === 1 ? 1 : 2;
      const isComplete = Boolean(payload.isComplete);

      const refreshed = await fetch("/api/reconciliation/transfer-claims", { cache: "no-store" });
      if (refreshed.ok) {
        const data = (await refreshed.json()) as { statusByRowId?: TransferClaimStatusByRowId };
        setTransferClaimStatusByRowId(data.statusByRowId ?? {});
      } else {
        // Optimistic patch when the refresh endpoint is unavailable.
        setTransferClaimStatusByRowId((prev) => ({
          ...prev,
          [args.transferRowId]: { claimedCount, expectedLegs, isComplete },
        }));
      }

      return { claimedCount, expectedLegs, isComplete };
    },
    [],
  );

  const persistProcessedHash = useCallback(
    async (
      tx: BankTransaction,
      meta?: { csvUploadId?: string | null; actor?: "user" | "auto_match" | "memory_match" },
    ) => {
      const res = await fetch("/api/reconciliation/processed", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hash: tx.hash,
          accountName: tx.accountName,
          csvUploadId: meta?.csvUploadId ?? null,
          actor: meta?.actor ?? "user",
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(err.error || `Failed to save hash (${res.status})`);
      }
      // Fire-and-forget memory increment. Runs after success only.
      void recordMerchantMemory(tx);
    },
    [recordMerchantMemory],
  );

  // Auto-approve an exact_match by persisting its claim link (not just the
  // processed hash). Without the claim link the transaction becomes "processed
  // but unclaimed" — on the next reload/re-match the matcher short-circuits it to
  // "processed" and stops suggesting the sheet row, so it resurfaces as
  // "No candidate match". Mirrors the claim creation in handleApprove.
  // Returns the claim key (`"Expenses:rowId"`) when a link was created, else null.
  const persistAutoClaim = useCallback(
    async (
      match: MatchResult,
      meta?: { csvUploadId?: string | null },
    ): Promise<string | null> => {
      const tx = match.bankTransaction;
      const expenseRowId = String(match.matchedSheetExpense?.rowId ?? "").trim();

      // Only expense matches carry a Row ID here. Transfer/restored matches keep
      // the prior behaviour (mark processed only — they already have claim links).
      if (!expenseRowId) {
        await persistProcessedHash(tx, { csvUploadId: meta?.csvUploadId, actor: "auto_match" });
        return null;
      }

      const res = await fetch("/api/reconciliation/claims", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bankTransaction: {
            hash: tx.hash,
            accountName: tx.accountName,
            amount: tx.amount,
            date: tx.date,
            description: tx.description,
          },
          links: [
            {
              sheetName: "Expenses",
              sheetRowId: expenseRowId,
              amount: Math.abs(tx.amount),
            },
          ],
          actor: "auto_match",
          csvUploadId: meta?.csvUploadId ?? null,
        }),
      });
      if (!res.ok) {
        // 409 = sheet row already claimed by another bank hash. Callers already
        // skip hashes with existing claims, so this is a genuine conflict worth
        // surfacing rather than silently marking the row resolved.
        const err = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(err.error || `Failed to auto-claim sheet link (${res.status})`);
      }
      // The /claims route inserts the processed hash in the same transaction, but
      // mirror handleApprove (also records merchant memory) for parity.
      await persistProcessedHash(tx, { csvUploadId: meta?.csvUploadId, actor: "auto_match" });
      return claimKey("Expenses", expenseRowId);
    },
    [persistProcessedHash],
  );

  const handleUserStatementClaimSubmit = useCallback(async (overrideLegs?: 1 | 2) => {
    const { entry, selectedBankRowId } = userStatementClaimModal;
    const transferExpectedLegs = overrideLegs ?? userStatementClaimModal.transferExpectedLegs;
    if (!entry || !selectedBankRowId) {
      setUserStatementClaimModal((prev) => ({ ...prev, error: "Select a statement line." }));
      return;
    }
    const selected = allMatches.find((m) => idForTx(m.bankTransaction) === selectedBankRowId);
    if (!selected) {
      setUserStatementClaimModal((prev) => ({
        ...prev,
        error: "Statement line no longer available.",
      }));
      return;
    }

    let sheetName: "Expenses" | "Transfers";
    let rowId: string;
    if (entry.source === "Expenses") {
      const id = parseExpenseRowIdFromEntryId(entry.id);
      if (!id) {
        setUserStatementClaimModal((prev) => ({
          ...prev,
          error: "Expense row is missing a Row ID.",
        }));
        return;
      }
      sheetName = "Expenses";
      rowId = id;
    } else {
      const id = parseTransferRowIdFromEntryId(entry.id);
      if (!id) {
        setUserStatementClaimModal((prev) => ({
          ...prev,
          error: "Transfer row is missing a Transfer Row ID.",
        }));
        return;
      }
      sheetName = "Transfers";
      rowId = id;
    }

    const targetCents = toCents(Math.abs(selected.bankTransaction.amount));
    const linkCents = toCents(Math.abs(entry.amount));
    if (targetCents !== linkCents) {
      setUserStatementClaimModal((prev) => ({
        ...prev,
        error: "Selected statement amount must match the recorded amount.",
      }));
      return;
    }

    setUserStatementClaimModal((prev) => ({ ...prev, submitting: true, error: "" }));
    try {
      // Transfers go to /transfer-claims ONLY — see claimTransferLeg.
      let legResult: TransferLegResult | null = null;
      if (sheetName === "Transfers") {
        legResult = await claimTransferLeg({
          transferRowId: rowId,
          expectedLegs: transferExpectedLegs,
          bankTransaction: selected.bankTransaction,
        });
      } else {
        const res = await fetch("/api/reconciliation/claims", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            bankTransaction: {
              hash: selected.bankTransaction.hash,
              accountName: selected.bankTransaction.accountName,
              amount: selected.bankTransaction.amount,
              date: selected.bankTransaction.date,
              description: selected.bankTransaction.description,
            },
            links: [
              {
                sheetName,
                sheetRowId: rowId,
                amount: Math.abs(entry.amount),
              },
            ],
          }),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({ error: res.statusText }));
          throw new Error(err.error || `Failed to claim (${res.status})`);
        }
      }

      await persistProcessedHash(selected.bankTransaction);
      setProcessedHashes((prev) => new Set(prev).add(selected.bankTransaction.hash));
      // Only expense claims belong in claimedRowKeys. A "Transfers:" key here
      // would mark a half-claimed transfer complete — the bug this flow had.
      if (sheetName === "Expenses") {
        setClaimedRowKeys((prev) => {
          const next = new Set(prev);
          next.add(claimKey(sheetName, rowId));
          return next;
        });
      }

      const bankRowId = idForTx(selected.bankTransaction);
      setMatchesByAccount((prev) => {
        const next: Record<string, MatchResult[]> = {};
        for (const [account, rows] of Object.entries(prev)) {
          next[account] = rows.map((row) => {
            if (idForTx(row.bankTransaction) !== bankRowId) return row;
            if (sheetName === "Transfers") {
              const tr = sheetTransfers.find((t) => (t.transferRowId ?? "").trim() === rowId);
              if (!tr) return row;
              const amountSignedForTransfer =
                selected.bankTransaction.amount < 0
                  ? -Math.abs(Number(tr.amount ?? 0))
                  : Math.abs(Number(tr.amount ?? 0));
              return {
                ...row,
                matchType: "exact_match",
                reason: "Claimed transfer sheet row and marked processed.",
                matchedSheetTransfer: {
                  amount: amountSignedForTransfer,
                  transferRowId: rowId,
                  transferFrom: tr.transferFrom,
                  transferTo: tr.transferTo,
                  timestamp: tr.timestamp,
                  date: tr.date,
                },
                matchedSheetTransferIndex: undefined,
                matchedSheetExpense: undefined,
                matchedSheetIndex: undefined,
              };
            }
            const exp = sheetExpenses.find((e) => (e.rowId ?? "").trim() === rowId);
            if (!exp) return row;
            return {
              ...row,
              matchType: "exact_match",
              reason: "Claimed existing sheet row and marked processed.",
              matchedSheetExpense: {
                amount: Math.abs(Number(exp.amount)),
                timestamp: exp.timestamp ?? selected.bankTransaction.date,
                description: exp.description ?? "",
                expenseType: exp.expenseType ?? "—",
                account: exp.account ?? selected.bankTransaction.accountName,
                rowId: exp.rowId,
                date: exp.date,
              },
              matchedSheetIndex: undefined,
              matchedSheetTransfer: undefined,
              matchedSheetTransferIndex: undefined,
            };
          });
        }
        return next;
      });
      setDisconnectedIds((prev) => {
        const next = new Set(prev);
        next.delete(bankRowId);
        return next;
      });
      // Record the claim locally as well as refreshing. The refresh is
      // fire-and-forget, and the leg-2 candidate list must not still be
      // offering the leg we just claimed on the very next render.
      setBankHashesWithNeonClaim((prev) => new Set(prev).add(selected.bankTransaction.hash));
      void refreshBankHashesWithNeonClaim();

      // A 2-leg transfer with one side still open stays in the modal and asks
      // for the other side, rather than closing and making the user find the
      // same entry again. Leg 1 is already saved, so closing here is also fine.
      if (legResult && legResult.expectedLegs === 2 && !legResult.isComplete) {
        const tx = selected.bankTransaction;
        setUserStatementClaimModal((prev) => ({
          ...prev,
          submitting: false,
          error: "",
          selectedBankRowId: null,
          searchQuery: "",
          accountFilter: ALL_ACCOUNTS_OPTION,
          legStage: 2,
          firstLegLabel: `${labelFor(tx.accountName)} • ${fmtDate(tx.date)} • ${fmtMoney(tx.amount)}`,
          legTransferRowId: rowId,
        }));
        return;
      }

      closeUserStatementClaimModal();
    } catch (err) {
      setUserStatementClaimModal((prev) => ({
        ...prev,
        submitting: false,
        error: err instanceof Error ? err.message : "Failed to claim statement line.",
      }));
    }
  }, [
    allMatches,
    claimTransferLeg,
    closeUserStatementClaimModal,
    labelFor,
    persistProcessedHash,
    refreshBankHashesWithNeonClaim,
    sheetExpenses,
    sheetTransfers,
    userStatementClaimModal,
  ]);

  const handleUserStatementClaimSaveClick = useCallback(() => {
    // On leg 2 the count is already settled — asking "1 or 2 legs?" again would
    // be asking a question we answered when the user picked 2 the first time.
    if (userStatementClaimModal.legStage === 2) {
      void handleUserStatementClaimSubmit(2);
      return;
    }
    if (userStatementClaimModal.entry?.source === "Transfers") {
      const existingLegs = userStatementClaimModal.transferExpectedLegs;
      setTransferClaimModal({
        open: true,
        rowId: null,
        expectedLegs: existingLegs,
        submitting: false,
        error: "",
        pendingClaimSource: "manual",
      });
    } else {
      void handleUserStatementClaimSubmit();
    }
  }, [handleUserStatementClaimSubmit, userStatementClaimModal]);

  const rematchAllStoredAccounts = useCallback(async (opts?: { only?: string[] }) => {
    // Accounts with uploaded statements, plus every account a bank connection
    // feeds: /match reads a fed account's Plaid lines itself, so it needs no
    // stored rows to be matched.
    const feedIds = new Set(feedAccountsRef.current.map((a) => a.accountId));
    let accounts = Array.from(new Set([...Object.keys(statementCsvRowsByAccountRef.current), ...feedIds]));
    if (opts?.only) {
      const only = new Set(opts.only);
      accounts = accounts.filter((a) => only.has(a));
    }
    if (accounts.length === 0) return;

    const [
      sheetRows,
      sheetTransfers,
      processedHashesRes,
      dismissalsRes,
      userDismissalsRes,
      claimsRes,
      transferClaimsRes,
    ] = await Promise.all([
      getExpenses(),
      getTransfers(),
      fetch("/api/reconciliation/processed", { cache: "no-store" }),
      fetch("/api/reconciliation/dismissals", { cache: "no-store" }),
      fetch("/api/reconciliation/user-dismissals", { cache: "no-store" }),
      fetch("/api/reconciliation/claims", { cache: "no-store" }),
      fetch("/api/reconciliation/transfer-claims", { cache: "no-store" }),
    ]);

    if (!processedHashesRes.ok) {
      const err = await processedHashesRes.json().catch(() => ({ error: processedHashesRes.statusText }));
      throw new Error(err.error || "Failed to load processed hashes.");
    }
    if (!dismissalsRes.ok) {
      const err = await dismissalsRes.json().catch(() => ({ error: dismissalsRes.statusText }));
      throw new Error(err.error || "Failed to load dismissals.");
    }
    if (!userDismissalsRes.ok) {
      const err = await userDismissalsRes.json().catch(() => ({ error: userDismissalsRes.statusText }));
      throw new Error(err.error || "Failed to load user dismissals.");
    }
    if (!claimsRes.ok) {
      const err = await claimsRes.json().catch(() => ({ error: claimsRes.statusText }));
      throw new Error(err.error || "Failed to load claimed sheet rows.");
    }
    if (!transferClaimsRes.ok) {
      const err = await transferClaimsRes.json().catch(() => ({ error: transferClaimsRes.statusText }));
      throw new Error(err.error || "Failed to load transfer claims.");
    }

    const processedHashesData = (await processedHashesRes.json()) as { hashes?: string[] };
    let processedList = [...(processedHashesData.hashes ?? [])];
    const dismissalsData = (await dismissalsRes.json()) as {
      dismissals?: Array<{ hash: string; accountName: string; note: string }>;
    };
    const dismissalMap: Record<string, string> = {};
    for (const d of dismissalsData.dismissals ?? []) {
      dismissalMap[`${d.accountName}|${d.hash}`] = d.note;
    }
    setDismissalNotesById(dismissalMap);
    const userDismissalsData = (await userDismissalsRes.json()) as {
      dismissedKeys?: string[];
      dismissals?: Array<{ sheetName: string; sheetRowId: string; note: string }>;
    };
    setUserDismissedRowKeys(
      new Set<string>((userDismissalsData.dismissedKeys ?? []).map((k) => String(k))),
    );
    const userNoteMap: Record<string, string> = {};
    for (const d of userDismissalsData.dismissals ?? []) {
      userNoteMap[claimKey(d.sheetName, d.sheetRowId)] = d.note;
    }
    setUserDismissalNotesByEntryId(userNoteMap);
    const claimsData = (await claimsRes.json()) as {
      claimedRowIds?: string[];
      claims?: Array<{ bankHash?: string }>;
    };
    const claimedRows = new Set((claimsData.claimedRowIds ?? []).map((id) => String(id)));
    const transferClaimsData = (await transferClaimsRes.json()) as {
      statusByRowId?: TransferClaimStatusByRowId;
      claims?: Array<{ bankHash?: string }>;
    };
    const bankHashSetRematch = new Set<string>();
    for (const c of claimsData.claims ?? []) {
      if (c.bankHash) bankHashSetRematch.add(String(c.bankHash));
    }
    for (const c of transferClaimsData.claims ?? []) {
      if (c.bankHash) bankHashSetRematch.add(String(c.bankHash));
    }
    setSheetExpenses(sheetRows);
    setSheetTransfers(sheetTransfers);
    setClaimedRowKeys(claimedRows);
    setBankHashesWithNeonClaim(bankHashSetRematch);
    setTransferClaimStatusByRowId(transferClaimsData.statusByRowId ?? {});

    const nextMatches: Record<string, MatchResult[]> = {};
    const autoApprovalErrors: string[] = [];
    const autoClaimedHashes: string[] = [];
    const autoClaimedRowKeys: string[] = [];

    for (const accountName of accounts) {
      const rows = statementCsvRowsByAccountRef.current[accountName] ?? [];
      if (!rows.length && !feedIds.has(accountName)) continue;

      const res = await fetch("/api/reconciliation/match", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accountName,
          rows,
          sheetExpenses: sheetRows,
          sheetTransfers,
          processedHashes: processedList,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(err.error || `Failed to match ${labelFor(accountName)} (${res.status})`);
      }
      const data = (await res.json()) as MatchResponse;
      nextMatches[accountName] = data.matches;

      const autoApprovable = data.matches.filter(
        (match) =>
          match.matchType === "exact_match" &&
          hasLinkedUserInputtedEntry(match) &&
          // A bank-feed line's own row is restored on every match, never
          // saved as a claim (MatchResult.feedLinked).
          !match.feedLinked &&
          // Skip rows restored from existing claim links — already claimed.
          !bankHashSetRematch.has(match.bankTransaction.hash),
      );
      const newAutoHashes: string[] = [];
      await Promise.all(
        autoApprovable.map(async (match) => {
          try {
            const claimedKey = await persistAutoClaim(match);
            newAutoHashes.push(match.bankTransaction.hash);
            if (claimedKey) {
              autoClaimedHashes.push(match.bankTransaction.hash);
              autoClaimedRowKeys.push(claimedKey);
            }
          } catch (err) {
            autoApprovalErrors.push(
              err instanceof Error
                ? err.message
                : `Failed to auto-approve ${match.bankTransaction.description || "transaction"}.`,
            );
          }
        }),
      );
      if (newAutoHashes.length > 0) {
        const merged = new Set(processedList);
        newAutoHashes.forEach((h) => merged.add(h));
        processedList = Array.from(merged);
      }
    }

    setProcessedHashes(new Set(processedList.map((h) => String(h))));
    if (autoClaimedHashes.length > 0) {
      setBankHashesWithNeonClaim((prev) => {
        const next = new Set(prev);
        autoClaimedHashes.forEach((hash) => next.add(hash));
        return next;
      });
    }
    if (autoClaimedRowKeys.length > 0) {
      setClaimedRowKeys((prev) => {
        const next = new Set(prev);
        autoClaimedRowKeys.forEach((key) => next.add(key));
        return next;
      });
    }
    setMatchesByAccount((prev) => ({ ...prev, ...nextMatches }));

    // Persist updated match results to Neon (replace mode per account).
    const rematchErrors: string[] = [];
    for (const [accountName, matches] of Object.entries(nextMatches)) {
      try {
        await saveMatchCacheToNeon(accountName, matches, true);
      } catch (e) {
        rematchErrors.push(`${labelFor(accountName)}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (rematchErrors.length > 0) {
      setActionError(`Re-match data failed to save to cloud: ${rematchErrors.join("; ")}`);
    }

    if (autoApprovalErrors.length > 0) {
      setActionError(autoApprovalErrors[0]);
    }
  }, [labelFor, persistAutoClaim]);

  // New bank-feed lines arrive all day, so a fed account's cached matches go
  // stale between visits. Once the page has loaded, re-match just those
  // accounts: what lines up is matched (and claimed, like an upload), the
  // rest waits in review.
  useEffect(() => {
    if (neonStateLoading || feedMatchStartedRef.current) return;
    feedMatchStartedRef.current = true;
    void (async () => {
      try {
        const res = await fetch("/api/reconciliation/feed-accounts", { cache: "no-store" });
        const data = res.ok ? ((await res.json()) as { accounts?: FeedAccountInfo[] }) : {};
        const list = data.accounts ?? [];
        feedAccountsRef.current = list;
        setFeedAccounts(list);
        if (list.length === 0) return;
        setFeedMatching(true);
        await rematchAllStoredAccounts({ only: list.map((a) => a.accountId) });
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Couldn't match the bank feed.");
      } finally {
        setFeedMatching(false);
      }
    })();
  }, [neonStateLoading, rematchAllStoredAccounts]);

  /**
   * The Statement Accounts sync buttons: Settings' "Sync now" for each bank
   * connection given (ask Plaid to check the bank, then pull what it has),
   * then re-match every account those connections feed and refetch balances.
   * A connection syncs all of its accounts, so syncing WF Checking also
   * syncs WF Savings on the same login. What Plaid finds after its check
   * arrives a few minutes later through the webhook.
   */
  const syncBankConnections = useCallback(
    async (itemIds: string[]) => {
      const ids = Array.from(new Set(itemIds)).filter((id) => !syncingItemIds.has(id));
      if (ids.length === 0) return;
      setSyncingItemIds((prev) => new Set([...prev, ...ids]));
      try {
        // No per-bank report here on purpose (it was noise). A bank that
        // needs signing in again says so in Settings → Bank connections.
        await Promise.all(
          ids.map((id) => fetch(`/api/plaid/items/${id}/sync`, { method: "POST" }).catch(() => undefined)),
        );

        const synced = new Set(ids);
        const accounts = feedAccountsRef.current
          .filter((a) => (a.itemIds ?? []).some((id) => synced.has(id)))
          .map((a) => a.accountId);
        if (accounts.length > 0) {
          setFeedMatching(true);
          try {
            await rematchAllStoredAccounts({ only: accounts });
          } finally {
            setFeedMatching(false);
          }
        }
        void refreshStatementInputs();
      } finally {
        setSyncingItemIds((prev) => {
          const next = new Set(prev);
          for (const id of ids) next.delete(id);
          return next;
        });
      }
    },
    [syncingItemIds, rematchAllStoredAccounts, refreshStatementInputs],
  );
  const allFeedItemIds = useMemo(
    () => Array.from(new Set(feedAccounts.flatMap((a) => a.itemIds ?? []))),
    [feedAccounts],
  );

  const handleApprove = useCallback(
    async (match: MatchResult, userEntry?: UserInputtedEntry) => {
      const tx = match.bankTransaction;
      const id = idForTx(tx);
      const bankAbs = Math.abs(tx.amount);
      const bankCents = toCents(bankAbs);

      if (userEntry) {
        if (userEntry.source === "Expenses") {
          const expenseRowIdFromEntry = parseExpenseRowIdFromEntryId(userEntry.id);
          if (!expenseRowIdFromEntry) {
            setActionError("This expense row is missing a Row ID. Use Claim to choose a sheet row.");
            return;
          }
          if (toCents(Math.abs(userEntry.amount)) !== bankCents) {
            setActionError("The recorded amount does not match this bank line; use Claim.");
            return;
          }
          setActionError("");
          setProcessingId(id);
          try {
            const res = await fetch("/api/reconciliation/claims", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                bankTransaction: {
                  hash: tx.hash,
                  accountName: tx.accountName,
                  amount: tx.amount,
                  date: tx.date,
                  description: tx.description,
                },
                links: [
                  {
                    sheetName: "Expenses",
                    sheetRowId: expenseRowIdFromEntry,
                    amount: bankAbs,
                  },
                ],
              }),
            });
            if (!res.ok) {
              const err = await res.json().catch(() => ({ error: res.statusText }));
              throw new Error(err.error || `Failed to save sheet link (${res.status})`);
            }
            await persistProcessedHash(tx);
            setProcessedHashes((prev) => new Set(prev).add(tx.hash));
            setClaimedRowKeys((prev) => {
              const next = new Set(prev);
              next.add(claimKey("Expenses", expenseRowIdFromEntry));
              return next;
            });
            setMatchesByAccount((prev) => {
              const next: Record<string, MatchResult[]> = {};
              for (const [account, rows] of Object.entries(prev)) {
                next[account] = rows.map((row) => {
                  if (idForTx(row.bankTransaction) !== id) return row;
                  const exp = sheetExpenses.find((e) => (e.rowId ?? "").trim() === expenseRowIdFromEntry);
                  return {
                    ...row,
                    matchType: "exact_match",
                    reason: "Linked user-inputted expense row and marked processed.",
                    matchedSheetExpense: exp
                      ? {
                          amount: Math.abs(Number(exp.amount)),
                          timestamp: exp.timestamp ?? tx.date,
                          description: exp.description ?? "",
                          expenseType: exp.expenseType ?? "—",
                          account: exp.account ?? tx.accountName,
                          rowId: exp.rowId,
                          date: exp.date,
                        }
                      : {
                          amount: Math.abs(userEntry.amount),
                          timestamp: userEntry.dateValue || tx.date,
                          description: userEntry.title,
                          expenseType: "—",
                          account: tx.accountName,
                          rowId: expenseRowIdFromEntry,
                          date: userEntry.dateValue || tx.date,
                        },
                    matchedSheetIndex: undefined,
                    matchedSheetTransfer: undefined,
                    matchedSheetTransferIndex: undefined,
                  };
                });
              }
              return next;
            });
            setDisconnectedIds((prev) => {
              const next = new Set(prev);
              next.delete(id);
              return next;
            });
            void refreshBankHashesWithNeonClaim();
          } catch (err) {
            setActionError(err instanceof Error ? err.message : "Failed to approve and link.");
          } finally {
            setProcessingId(null);
          }
          return;
        }

        const transferRowIdFromEntry = parseTransferRowIdFromEntryId(userEntry.id);
        if (!transferRowIdFromEntry) {
          setActionError("This transfer row is missing a Transfer Row ID. Use Claim to choose a sheet row.");
          return;
        }
        if (toCents(Math.abs(userEntry.amount)) !== bankCents) {
          setActionError("The recorded amount does not match this bank line; use Claim.");
          return;
        }
        setActionError("");
        setProcessingId(id);
        try {
          // Transfer legs go to /transfer-claims only — see claimTransferLeg.
          await claimTransferLeg({
            transferRowId: transferRowIdFromEntry,
            expectedLegs: 2,
            bankTransaction: tx,
          });
          await persistProcessedHash(tx);
          setProcessedHashes((prev) => new Set(prev).add(tx.hash));
          setMatchesByAccount((prev) => {
            const next: Record<string, MatchResult[]> = {};
            for (const [account, rows] of Object.entries(prev)) {
              next[account] = rows.map((row) => {
                if (idForTx(row.bankTransaction) !== id) return row;
                const tr = sheetTransfers.find(
                  (t) => (t.transferRowId ?? "").trim() === transferRowIdFromEntry,
                );
                const amountSignedForTransfer = tr
                  ? tx.amount < 0
                    ? -Math.abs(Number(tr.amount ?? 0))
                    : Math.abs(Number(tr.amount ?? 0))
                  : tx.amount;
                return {
                  ...row,
                  matchType: "exact_match",
                  reason: "Linked user-inputted transfer row and marked processed.",
                  matchedSheetTransfer: {
                    amount: amountSignedForTransfer,
                    transferRowId: transferRowIdFromEntry,
                    transferFrom: tr?.transferFrom ?? userEntry.transferFrom ?? "—",
                    transferTo: tr?.transferTo ?? userEntry.transferTo ?? "—",
                    timestamp: tr?.timestamp ?? userEntry.dateValue ?? tx.date,
                    date: tr?.date ?? userEntry.dateValue ?? tx.date,
                  },
                  matchedSheetTransferIndex: undefined,
                  matchedSheetExpense: undefined,
                  matchedSheetIndex: undefined,
                };
              });
            }
            return next;
          });
          setDisconnectedIds((prev) => {
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
          void refreshBankHashesWithNeonClaim();
        } catch (err) {
          setActionError(err instanceof Error ? err.message : "Failed to approve transfer.");
        } finally {
          setProcessingId(null);
        }
        return;
      }

      const transferRowId = String(match.matchedSheetTransfer?.transferRowId ?? "").trim();
      if (
        match.matchedSheetTransfer &&
        transferRowId &&
        (match.matchType === "transfer" || match.matchType === "questionable_match_fuzzy" || match.matchType === "suggested_match")
      ) {
        openTransferClaimModal(match);
        return;
      }
      const expenseRowId = String(match.matchedSheetExpense?.rowId ?? "").trim();

      if (match.matchedSheetExpense && expenseRowId) {
        const expCents = toCents(Math.abs(Number(match.matchedSheetExpense.amount ?? 0)));
        if (expCents !== bankCents) {
          setActionError("Sheet amount does not match this bank line; use Claim to pick a different row.");
          return;
        }
        setActionError("");
        setProcessingId(id);
        try {
          const res = await fetch("/api/reconciliation/claims", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              bankTransaction: {
                hash: tx.hash,
                accountName: tx.accountName,
                amount: tx.amount,
                date: tx.date,
                description: tx.description,
              },
              links: [
                {
                  sheetName: "Expenses",
                  sheetRowId: expenseRowId,
                  amount: bankAbs,
                },
              ],
            }),
          });
          if (!res.ok) {
            const err = await res.json().catch(() => ({ error: res.statusText }));
            throw new Error(err.error || `Failed to save sheet link (${res.status})`);
          }
          setProcessedHashes((prev) => new Set(prev).add(tx.hash));
          setClaimedRowKeys((prev) => {
            const next = new Set(prev);
            next.add(claimKey("Expenses", expenseRowId));
            return next;
          });
          setMatchesByAccount((prev) => {
            const next: Record<string, MatchResult[]> = {};
            for (const [account, rows] of Object.entries(prev)) {
              next[account] = rows.map((row) => {
                if (idForTx(row.bankTransaction) !== id) return row;
                const exp = sheetExpenses.find((e) => (e.rowId ?? "").trim() === expenseRowId);
                if (!exp) return row;
                return {
                  ...row,
                  matchType: "exact_match",
                  reason: "Linked sheet row and marked processed.",
                  matchedSheetExpense: {
                    amount: Math.abs(Number(exp.amount)),
                    timestamp: exp.timestamp ?? tx.date,
                    description: exp.description ?? "",
                    expenseType: exp.expenseType ?? "—",
                    account: exp.account ?? tx.accountName,
                    rowId: exp.rowId,
                    date: exp.date,
                  },
                  matchedSheetIndex: undefined,
                  matchedSheetTransfer: undefined,
                  matchedSheetTransferIndex: undefined,
                };
              });
            }
            return next;
          });
          setDisconnectedIds((prev) => {
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
          void refreshBankHashesWithNeonClaim();
        } catch (err) {
          setActionError(err instanceof Error ? err.message : "Failed to approve and link.");
        } finally {
          setProcessingId(null);
        }
        return;
      }

      if (match.matchedSheetTransfer && transferRowId && match.matchType === "exact_match") {
        setActionError("");
        setProcessingId(id);
        try {
          // Transfer legs go to /transfer-claims only — see claimTransferLeg.
          // That route inserts the processed_transactions row itself, which is
          // why this mirrors the hash into local state without a POST.
          await claimTransferLeg({
            transferRowId,
            expectedLegs: 2,
            bankTransaction: tx,
          });
          setProcessedHashes((prev) => new Set(prev).add(tx.hash));
          setMatchesByAccount((prev) => {
            const next: Record<string, MatchResult[]> = {};
            for (const [account, rows] of Object.entries(prev)) {
              next[account] = rows.map((row) => {
                if (idForTx(row.bankTransaction) !== id) return row;
                const tr = sheetTransfers.find((t) => (t.transferRowId ?? "").trim() === transferRowId);
                if (!tr) return row;
                const amountSignedForTransfer =
                  tx.amount < 0 ? -Math.abs(Number(tr.amount ?? 0)) : Math.abs(Number(tr.amount ?? 0));
                return {
                  ...row,
                  matchType: "exact_match",
                  reason: "Linked transfer row and marked processed.",
                  matchedSheetTransfer: {
                    amount: amountSignedForTransfer,
                    transferRowId,
                    transferFrom: tr.transferFrom,
                    transferTo: tr.transferTo,
                    timestamp: tr.timestamp,
                    date: tr.date,
                  },
                  matchedSheetTransferIndex: undefined,
                  matchedSheetExpense: undefined,
                  matchedSheetIndex: undefined,
                };
              });
            }
            return next;
          });
          setDisconnectedIds((prev) => {
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
          void refreshBankHashesWithNeonClaim();
        } catch (err) {
          setActionError(err instanceof Error ? err.message : "Failed to approve transfer.");
        } finally {
          setProcessingId(null);
        }
        return;
      }

      setActionError("");
      setProcessingId(id);
      try {
        await persistProcessedHash(tx);
        setProcessedHashes((prev) => new Set(prev).add(tx.hash));
        setDisconnectedIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Failed to approve transaction.");
      } finally {
        setProcessingId(null);
      }
    },
    [
      claimTransferLeg,
      openTransferClaimModal,
      persistProcessedHash,
      refreshBankHashesWithNeonClaim,
      sheetExpenses,
      sheetTransfers,
    ],
  );

  const handleClearFile = useCallback(
    async (accountName: string, fileName: string) => {
      if (!await stashConfirm(`Remove "${fileName}"? This deletes its statement rows along with their claim links and processed markers, so the transactions leave this account entirely and you can re-upload a corrected file. Transactions that another uploaded file also covers are kept.`)) return;
      try {
        const res = await fetch("/api/reconciliation/uploaded-files", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ accountName, fileName }),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({ error: res.statusText }));
          setActionError(err.error || `Failed to clear file (${res.status})`);
          return;
        }
        const { clearedHashes, rows } = (await res.json()) as {
          clearedHashes: string[];
          rows?: string[][];
        };
        const clearedSet = new Set(clearedHashes ?? []);

        // The server also removed this file's raw CSV rows and returned what is
        // left, so keep the in-memory copy in step with it — a stale ref would
        // feed the cleared rows straight back into the next re-match.
        if (Array.isArray(rows)) {
          statementCsvRowsByAccountRef.current = {
            ...statementCsvRowsByAccountRef.current,
            [accountName]: rows,
          };
        }

        // Remove cleared hashes from processed state.
        if (clearedSet.size > 0) {
          setProcessedHashes((prev) => {
            const next = new Set(prev);
            for (const h of clearedSet) next.delete(h);
            return next;
          });
          // Remove cleared transactions from match state so they drop out of the UI.
          setMatchesByAccount((prev) => {
            const next: Record<string, MatchResult[]> = {};
            for (const [acct, rows] of Object.entries(prev)) {
              next[acct] = rows.filter((m) => !clearedSet.has(m.bankTransaction.hash));
            }
            return next;
          });
          setBankHashesWithNeonClaim((prev) => {
            const next = new Set(prev);
            for (const h of clearedSet) next.delete(h);
            return next;
          });
        }

        // Remove the file from the list.
        setUploadedFilesByAccount((prev) => ({
          ...prev,
          [accountName]: (prev[accountName] ?? []).filter((f) => f !== fileName),
        }));
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Failed to clear file.");
      }
    },
    [],
  );

  const handleRemoveDuplicateRows = useCallback(
    async (accountName: string) => {
      if (typeof window !== "undefined") {
        const ok = await stashConfirm(
          `Remove already-reconciled duplicate statement rows for "${labelFor(accountName)}"?\n\nThis deletes redundant copies of transactions that are already matched or processed — the leftovers from re-importing overlapping statements. Your matches, claims, and genuinely-unmatched transactions are not affected.`,
        );
        if (!ok) return;
      }
      setRemovingDuplicates(true);
      setActionError("");
      try {
        const res = await fetch("/api/reconciliation/dedupe", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ accountName }),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({ error: res.statusText }));
          setActionError(err.error || `Failed to remove duplicates (${res.status})`);
          return;
        }
        const data = (await res.json()) as {
          removedHashes?: string[];
          removedCount?: number;
          rows?: string[][];
        };
        const removedSet = new Set(data.removedHashes ?? []);
        statementCsvRowsByAccountRef.current = {
          ...statementCsvRowsByAccountRef.current,
          [accountName]: Array.isArray(data.rows)
            ? data.rows
            : statementCsvRowsByAccountRef.current[accountName] ?? [],
        };
        if (removedSet.size > 0) {
          setMatchesByAccount((prev) => {
            const next: Record<string, MatchResult[]> = {};
            for (const [acct, rows] of Object.entries(prev)) {
              next[acct] = rows.filter((m) => !removedSet.has(m.bankTransaction.hash));
            }
            return next;
          });
        }
        if (typeof window !== "undefined") {
          const count = data.removedCount ?? 0;
          await stashAlert(
            count > 0
              ? `Removed ${count} duplicate row${count === 1 ? "" : "s"} from ${labelFor(accountName)}.`
              : `No already-reconciled duplicate rows were found for ${labelFor(accountName)}.`,
          );
        }
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Failed to remove duplicates.");
      } finally {
        setRemovingDuplicates(false);
      }
    },
    [labelFor],
  );

  const handleRematchFromSheet = useCallback(async () => {
    if (typeof window !== "undefined") {
      const ok = await stashConfirm(
        "Re-match all uploaded statements against what's recorded?\n\nThis links bank transactions to entries recorded since the last upload. Exact matches move to \"Matched\"; the rest become suggested matches you can bulk-approve. Nothing is removed.",
      );
      if (!ok) return;
    }
    setRematching(true);
    setActionError("");
    try {
      await rematchAllStoredAccounts();
      if (typeof window !== "undefined") {
        await stashAlert(
          "Re-match complete. Exact matches moved to \"Matched\". Review the remaining suggested matches and use Bulk Approve to confirm them.",
        );
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Re-match failed.");
    } finally {
      setRematching(false);
    }
  }, [rematchAllStoredAccounts]);

  /**
   * Open the CSV format editor from Manage Accounts. The preview needs real
   * rows, so it uses the statements already stored for the account; with none
   * stored, the user picks a sample file, which is only previewed — nothing is
   * uploaded or saved until they press Save, and then only the mapping.
   */
  const openCsvFormatEditor = useCallback((account: { id: string }) => {
    const stored = statementCsvRowsByAccountRef.current[account.id];
    if (stored?.length) {
      setCsvMapping({ accountId: account.id, rows: stored, pendingFile: null });
      return;
    }
    csvFormatFileAccountRef.current = account.id;
    csvFormatFileInputRef.current?.click();
  }, []);

  const handleCsvFormatSampleChosen = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      const accountId = csvFormatFileAccountRef.current;
      event.target.value = ""; // so choosing the same file again still fires
      csvFormatFileAccountRef.current = null;
      if (!file || !accountId) return;
      const rows = await parseCsvFile(file).catch(() => [] as string[][]);
      if (rows.length === 0) {
        await stashAlert("That CSV file has no data rows.");
        return;
      }
      setCsvMapping({ accountId, rows, pendingFile: null });
    },
    [],
  );

  /**
   * A saved remap clears the account's match cache server-side, because every
   * hash may have changed. Re-match straight away so the account isn't left
   * empty until the next upload.
   */
  const handleCsvFormatEdited = useCallback(
    async (accountId: string, remapped: boolean) => {
      if (!remapped || !statementCsvRowsByAccountRef.current[accountId]?.length) return;
      setRematching(true);
      setActionError("");
      try {
        await rematchAllStoredAccounts();
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Re-match failed.");
      } finally {
        setRematching(false);
      }
    },
    [rematchAllStoredAccounts],
  );

  const handleDisconnectSheetLink = useCallback(
    async (match: MatchResult) => {
      if (typeof window !== "undefined") {
        const ok = await stashConfirm(
          "Remove the link between this bank line and the entry it matched, unmark it processed, and put it back in review?\n\nThis pair will stop auto-matching to each other, so the line is free to match something else. Claiming them together again re-enables it.",
        );
        if (!ok) return;
      }
      const tx = match.bankTransaction;
      const bid = idForTx(tx);
      setActionError("");
      setProcessingId(bid);
      try {
        const bankBody = JSON.stringify({
          bankTransaction: { hash: tx.hash, accountName: tx.accountName },
        });
        const procBody = JSON.stringify({ hash: tx.hash, accountName: tx.accountName });
        const [claimsDel, transferDel, procDel] = await Promise.all([
          fetch("/api/reconciliation/claims", {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: bankBody,
          }),
          fetch("/api/reconciliation/transfer-claims", {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: bankBody,
          }),
          fetch("/api/reconciliation/processed", {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: procBody,
          }),
        ]);
        if (!procDel.ok) {
          const err = await procDel.json().catch(() => ({ error: procDel.statusText }));
          throw new Error(err.error || `Could not unmark processed (${procDel.status})`);
        }
        if (!claimsDel.ok) {
          const err = await claimsDel.json().catch(() => ({ error: claimsDel.statusText }));
          throw new Error(err.error || `Could not remove claim (${claimsDel.status})`);
        }
        if (!transferDel.ok) {
          const err = await transferDel.json().catch(() => ({ error: transferDel.statusText }));
          throw new Error(err.error || `Could not remove transfer claim (${transferDel.status})`);
        }

        // Record the pairs just unlinked so they stop matching each other.
        //
        // This has to land BEFORE rematchAllStoredAccounts() below. That rematch
        // re-runs findMatches and auto-claims whatever comes back, and the
        // amount+date branch would otherwise re-pick the row we just detached —
        // which is exactly why Disconnect used to appear to do nothing.
        //
        // The pairs come from the DELETE responses rather than from `match`: the
        // server reports what it actually removed, including links this render
        // never knew about.
        type DeletedLink = { sheetName?: string; sheetRowId?: string; accountName?: string | null };
        const rejectPairs: Array<{
          bankHash: string;
          sheetName: string;
          sheetRowId: string;
          accountName: string;
        }> = [];
        for (const res of [claimsDel, transferDel]) {
          const data = (await res.json().catch(() => ({}))) as { deletedLinks?: DeletedLink[] };
          for (const link of data.deletedLinks ?? []) {
            const sheetRowId = String(link.sheetRowId ?? "").trim();
            if (!sheetRowId) continue;
            rejectPairs.push({
              bankHash: tx.hash,
              sheetName: String(link.sheetName ?? "Expenses").trim() || "Expenses",
              sheetRowId,
              accountName: String(link.accountName ?? tx.accountName ?? ""),
            });
          }
        }
        // A bank-feed line matched to the row the pipeline recorded it as has
        // no claim to delete (MatchResult.feedLinked) — the pair is the match.
        if (match.feedLinked) {
          const expenseRowId = String(match.matchedSheetExpense?.rowId ?? "").trim();
          const transferRowId = String(match.matchedSheetTransfer?.transferRowId ?? "").trim();
          const [sheetName, sheetRowId] = expenseRowId
            ? ["Expenses", expenseRowId]
            : ["Transfers", transferRowId];
          if (sheetRowId && !rejectPairs.some((p) => p.sheetName === sheetName && p.sheetRowId === sheetRowId)) {
            rejectPairs.push({ bankHash: tx.hash, sheetName, sheetRowId, accountName: tx.accountName });
          }
        }
        if (rejectPairs.length > 0) {
          const rejectRes = await fetch("/api/reconciliation/rejected-matches", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ pairs: rejectPairs }),
          });
          if (!rejectRes.ok) {
            // Surface it: without the rejection the rematch below simply undoes
            // this disconnect, and silently doing nothing is the original bug.
            const err = await rejectRes.json().catch(() => ({ error: rejectRes.statusText }));
            throw new Error(
              err.error ||
                `Unlinked, but could not record it (${rejectRes.status}) — it may re-match.`,
            );
          }
        }

        setProcessedHashes((prev) => {
          const next = new Set(prev);
          next.delete(tx.hash);
          return next;
        });

        const claimsGet = await fetch("/api/reconciliation/claims", { cache: "no-store" });
        if (claimsGet.ok) {
          const data = (await claimsGet.json()) as { claimedRowIds?: string[] };
          setClaimedRowKeys(new Set((data.claimedRowIds ?? []).map((x) => String(x))));
        }

        const tGet = await fetch("/api/reconciliation/transfer-claims", { cache: "no-store" });
        if (tGet.ok) {
          const data = (await tGet.json()) as { statusByRowId?: TransferClaimStatusByRowId };
          setTransferClaimStatusByRowId(data.statusByRowId ?? {});
        }

        void refreshBankHashesWithNeonClaim();

        const hadStoredCsv =
          Object.keys(statementCsvRowsByAccountRef.current).length > 0 || feedAccountsRef.current.length > 0;
        const patchDisconnectedRow = () => {
          setMatchesByAccount((prev) => {
            const next: Record<string, MatchResult[]> = {};
            for (const [acct, rows] of Object.entries(prev)) {
              next[acct] = rows.map((row) => {
                if (idForTx(row.bankTransaction) !== bid) return row;
                return {
                  ...row,
                  matchType: "unmatched",
                  reason: "Disconnected from sheet link.",
                  matchedSheetExpense: undefined,
                  matchedSheetTransfer: undefined,
                  matchedSheetIndex: undefined,
                  matchedSheetTransferIndex: undefined,
                };
              });
            }
            return next;
          });
        };
        try {
          if (hadStoredCsv) {
            await rematchAllStoredAccounts();
          } else {
            patchDisconnectedRow();
          }
        } catch (rematchErr) {
          setActionError(
            rematchErr instanceof Error ? rematchErr.message : "Rematch failed after disconnect.",
          );
          patchDisconnectedRow();
        }
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Failed to disconnect link.");
      } finally {
        setProcessingId(null);
      }
    },
    [refreshBankHashesWithNeonClaim, rematchAllStoredAccounts],
  );

  /**
   * Expense row ids already claimed by a bank line. The pending-amount
   * suggestion must never offer one: its claim's amount is fixed.
   */
  const claimedExpenseRowIds = useMemo(() => {
    const ids = new Set<string>();
    claimedRowKeys.forEach((key) => {
      if (key.startsWith("Expenses:")) ids.add(key.slice("Expenses:".length));
    });
    return ids;
  }, [claimedRowKeys]);

  /**
   * "Correct to $X & link" (email sync, plan §5.8). Lives OUTSIDE findMatches
   * and is only ever offered on a "no candidate" line, never applied
   * automatically and never part of bulk approve — auto-matching is unchanged.
   * It is a PATCH (logged in the amount history with reason 'csv') followed by
   * the ordinary claim through handleApprove.
   */
  const [correctingId, setCorrectingId] = useState<string | null>(null);
  const applyPendingCorrection = useCallback(
    async (match: MatchResult, suggestion: PendingSuggestion) => {
      setActionError("");
      setCorrectingId(suggestion.rowId);
      try {
        const updated = await updateExpense(suggestion.rowId, {
          amount: suggestion.bankAmount,
          amountReason: "csv",
        });
        setSheetExpenses((prev) =>
          prev.map((row) => ((row.rowId ?? "").trim() === suggestion.rowId ? updated : row)),
        );
        const entry = userInputtedEntries.find((e) => e.id === claimKey("Expenses", suggestion.rowId));
        await handleApprove(
          match,
          entry
            ? { ...entry, amount: suggestion.bankAmount }
            : ({
                id: claimKey("Expenses", suggestion.rowId),
                source: "Expenses",
                dateValue: match.bankTransaction.date,
                day: match.bankTransaction.date,
                title: suggestion.description,
                amountDateLine: "",
                detailLine: "",
                subtitle: "",
                amount: suggestion.bankAmount,
                isCompleted: false,
              } as UserInputtedEntry),
        );
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Couldn't correct and link this entry.");
      } finally {
        setCorrectingId(null);
      }
    },
    [handleApprove, userInputtedEntries],
  );

  const renderNoCandidate = (match: MatchResult) => {
    const tx = match.bankTransaction;
    const [suggestion] = pendingAmountSuggestions(
      { amount: tx.amount, date: tx.date, accountName: tx.accountName, description: tx.description },
      sheetExpenses,
      claimedExpenseRowIds,
      { ...EMAIL_SYNC_CONFIG, ...emailCategories },
    );
    if (!suggestion) return <p className="text-xs text-gray-500">No candidate match</p>;
    return (
      <div className="text-xs space-y-1">
        <p className="text-gray-400">
          Pending card alert {fmtMoney(suggestion.loggedAmount)} · {suggestion.description || "—"}
          {suggestion.merchantMatches ? "" : " (different name)"}
        </p>
        <button
          type="button"
          disabled={correctingId === suggestion.rowId}
          onClick={() => void applyPendingCorrection(match, suggestion)}
          className="px-2 py-0.5 rounded-md border border-[#50C878]/40 text-[#50C878] hover:bg-[#50C878]/10 transition-colors disabled:opacity-50"
          title="Set the logged amount to the statement's (tip or final gas amount) and link them"
        >
          {correctingId === suggestion.rowId ? "Correcting…" : `Correct to ${fmtMoney(suggestion.bankAmount)} & link`}
        </button>
      </div>
    );
  };

  const openDismissModal = useCallback((match: MatchResult) => {
    setDismissModal({
      open: true,
      match,
      note: "",
      submitting: false,
      error: "",
    });
  }, []);

  const closeDismissModal = useCallback(() => {
    setDismissModal({ open: false, match: null, note: "", submitting: false, error: "" });
  }, []);

  const handleDismissSubmit = useCallback(async () => {
    const match = dismissModal.match;
    if (!match) return;
    const tx = match.bankTransaction;
    const id = idForTx(tx);
    const note = dismissModal.note.trim();
    if (!note) {
      setDismissModal((prev) => ({ ...prev, error: "Enter a note." }));
      return;
    }
    setDismissModal((prev) => ({ ...prev, submitting: true, error: "" }));
    try {
      const res = await fetch("/api/reconciliation/dismissals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hash: tx.hash, accountName: tx.accountName, note }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(err.error || `Failed to save dismissal (${res.status})`);
      }
      setProcessedHashes((prev) => new Set(prev).add(tx.hash));
      setDismissalNotesById((prev) => ({ ...prev, [id]: note }));
      setDisconnectedIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      setDismissModal({ open: false, match: null, note: "", submitting: false, error: "" });
    } catch (err) {
      setDismissModal((prev) => ({
        ...prev,
        submitting: false,
        error: err instanceof Error ? err.message : "Failed to dismiss.",
      }));
    }
  }, [dismissModal.match, dismissModal.note]);

  /**
   * "Keep entry without a match": for an entry no single statement line lines
   * up with (one charge split across entries, a rounded or partial amount). It
   * is a user dismissal, which is exactly the right record: it leaves the review
   * list, the budget never reads dismissals so it still counts there, and a
   * statement-backed balance treats it as already on the statement rather than
   * counting it twice. One click — Undo in the kept list reverses it.
   */
  const handleKeepWithoutMatch = useCallback(async (entry: UserInputtedEntry) => {
    const parsed = parseSheetDismissKeyFromEntryId(entry.id);
    if (!parsed) {
      setActionError("This entry can't be kept without a match (missing row id).");
      return;
    }
    setKeepBusyEntryId(entry.id);
    setActionError("");
    try {
      const res = await fetch("/api/reconciliation/user-dismissals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sheetName: parsed.sheetName,
          sheetRowId: parsed.sheetRowId,
          note: KEPT_WITHOUT_MATCH_NOTE,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(err.error || `Failed to keep the entry (${res.status})`);
      }
      setUserDismissedRowKeys((prev) => new Set(prev).add(entry.id));
      setUserDismissalNotesByEntryId((prev) => ({ ...prev, [entry.id]: KEPT_WITHOUT_MATCH_NOTE }));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to keep the entry.");
    } finally {
      setKeepBusyEntryId(null);
    }
  }, []);

  /** Undo a keep (or an older dismissal): the entry goes back to the review list. */
  const handleUndoKeep = useCallback(async (entry: UserInputtedEntry) => {
    const parsed = parseSheetDismissKeyFromEntryId(entry.id);
    if (!parsed) return;
    setKeepBusyEntryId(entry.id);
    setActionError("");
    try {
      const res = await fetch("/api/reconciliation/user-dismissals", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sheetName: parsed.sheetName, sheetRowId: parsed.sheetRowId }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(err.error || `Failed to undo (${res.status})`);
      }
      setUserDismissedRowKeys((prev) => {
        const next = new Set(prev);
        next.delete(entry.id);
        return next;
      });
      setUserDismissalNotesByEntryId((prev) => {
        const next = { ...prev };
        delete next[entry.id];
        return next;
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to undo.");
    } finally {
      setKeepBusyEntryId(null);
    }
  }, []);

  const openEditEntryModal = useCallback((entry: UserInputtedEntry) => {
    const rowId = rowIdFromEntryId(entry.id);
    const raw = entry.dateValue;
    const asDate = raw ? new Date(raw) : null;
    const dateStr = asDate && !isNaN(asDate.getTime()) ? asDate.toISOString().slice(0, 10) : "";
    setEditEntryModal({
      open: true,
      entry,
      rowId,
      date: dateStr,
      amount: entry.amount ? String(entry.amount) : "",
      expenseType: entry.source === "Expenses" ? entry.expenseType ?? "" : "",
      description: entry.description ?? "",
      submitting: false,
      error: "",
    });
  }, []);

  const closeEditEntryModal = useCallback(() => {
    setEditEntryModal((prev) => ({ ...prev, open: false, entry: null, error: "" }));
  }, []);

  const handleEditEntrySubmit = useCallback(async () => {
    const { entry, rowId, date, amount, expenseType, description } = editEntryModal;
    if (!entry || !rowId) return;
    if (!date) {
      setEditEntryModal((prev) => ({ ...prev, error: "Select a date." }));
      return;
    }
    const amountNum = Number(amount);
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      setEditEntryModal((prev) => ({ ...prev, error: "Enter an amount greater than zero." }));
      return;
    }
    if (entry.source === "Expenses" && !expenseType.trim()) {
      setEditEntryModal((prev) => ({ ...prev, error: "Select a category." }));
      return;
    }

    setEditEntryModal((prev) => ({ ...prev, submitting: true, error: "" }));
    try {
      // Send only what changed: PATCH applies each key independently, and a
      // no-op write would still bump updated_at.
      const patch: TransactionPatch = {};
      const originalDate = entry.dateValue ? new Date(entry.dateValue) : null;
      const originalDateStr =
        originalDate && !isNaN(originalDate.getTime()) ? originalDate.toISOString().slice(0, 10) : "";
      if (date !== originalDateStr) patch.date = date;
      if (amountNum !== entry.amount) patch.amount = amountNum;
      if (description.trim() !== (entry.description ?? "")) patch.description = description.trim();
      if (entry.source === "Expenses" && expenseType.trim() !== (entry.expenseType ?? "")) {
        patch.expenseType = expenseType.trim();
      }

      if (Object.keys(patch).length === 0) {
        closeEditEntryModal();
        return;
      }

      if (entry.source === "Expenses") {
        const updated = await updateExpense(rowId, patch);
        setSheetExpenses((prev) =>
          prev.map((row) => ((row.rowId ?? "").trim() === rowId ? updated : row)),
        );
      } else {
        const { expenseType: _ignored, ...transferPatch } = patch;
        const updated = await updateTransfer(rowId, transferPatch);
        setSheetTransfers((prev) =>
          prev.map((row) => ((row.transferRowId ?? "").trim() === rowId ? updated : row)),
        );
      }
      closeEditEntryModal();
      // Date and amount both feed the matcher, so cached matches are now stale.
      rematchAllStoredAccounts();
    } catch (err) {
      setEditEntryModal((prev) => ({
        ...prev,
        submitting: false,
        error: err instanceof Error ? err.message : "Failed to save changes.",
      }));
    }
  }, [closeEditEntryModal, editEntryModal, rematchAllStoredAccounts, setSheetExpenses, setSheetTransfers]);

  const openDeleteEntryModal = useCallback((entry: UserInputtedEntry) => {
    setDeleteEntryModal({
      open: true,
      entry,
      rowId: rowIdFromEntryId(entry.id),
      submitting: false,
      error: "",
    });
  }, []);

  const closeDeleteEntryModal = useCallback(() => {
    setDeleteEntryModal((prev) => ({ ...prev, open: false, entry: null, error: "" }));
  }, []);

  const handleDeleteEntrySubmit = useCallback(async () => {
    const { entry, rowId } = deleteEntryModal;
    if (!entry || !rowId) return;
    setDeleteEntryModal((prev) => ({ ...prev, submitting: true, error: "" }));
    try {
      await deleteTransaction(rowId);
      if (entry.source === "Expenses") {
        setSheetExpenses((prev) => prev.filter((row) => (row.rowId ?? "").trim() !== rowId));
      } else {
        setSheetTransfers((prev) =>
          prev.filter((row) => (row.transferRowId ?? "").trim() !== rowId),
        );
      }
      setDeleteEntryModal({ open: false, entry: null, rowId: "", submitting: false, error: "" });
      // The row is gone from the matching pool; anything it was suggested
      // against should fall back to its next-best candidate.
      rematchAllStoredAccounts();
    } catch (err) {
      setDeleteEntryModal((prev) => ({
        ...prev,
        submitting: false,
        error: err instanceof Error ? err.message : "Failed to delete entry.",
      }));
    }
  }, [deleteEntryModal, rematchAllStoredAccounts, setSheetExpenses, setSheetTransfers]);

  const openResetReconcileModal = useCallback(() => {
    setResetReconcileModal({ open: true, confirmText: "", submitting: false, error: "" });
  }, []);

  const closeResetReconcileModal = useCallback(() => {
    setResetReconcileModal({ open: false, confirmText: "", submitting: false, error: "" });
  }, []);

  const handleFullReconcileReset = useCallback(async () => {
    if (resetReconcileModal.confirmText.trim() !== RECONCILIATION_RESET_CONFIRM) {
      setResetReconcileModal((prev) => ({
        ...prev,
        error: `Type ${RECONCILIATION_RESET_CONFIRM} exactly to confirm.`,
      }));
      return;
    }
    setResetReconcileModal((prev) => ({ ...prev, submitting: true, error: "" }));
    try {
      const res = await fetch("/api/reconciliation/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirm: RECONCILIATION_RESET_CONFIRM }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(err.error || `Reset failed (${res.status})`);
      }
      setMatchesByAccount({});
      statementCsvRowsByAccountRef.current = {};
      setProcessedHashes(new Set());
      setDismissalNotesById({});
      setUserDismissedRowKeys(new Set());
      setUserDismissalNotesByEntryId({});
      setDisconnectedIds(new Set());
      setClaimedRowKeys(new Set());
      setBankHashesWithNeonClaim(new Set());
      setTransferClaimStatusByRowId({});
      setUploadedFilesByAccount({});
      setActionError("");
      setUploadError("");
      setResetReconcileModal({ open: false, confirmText: "", submitting: false, error: "" });
    } catch (err) {
      setResetReconcileModal((prev) => ({
        ...prev,
        submitting: false,
        error: err instanceof Error ? err.message : "Reset failed.",
      }));
    }
  }, [resetReconcileModal.confirmText]);

  const handleQuickAddSubmit = useCallback(async () => {
    if (!quickAdd.rowId) return;
    const selected = allMatches.find((m) => idForTx(m.bankTransaction) === quickAdd.rowId);
    if (!selected) {
      setQuickAdd((prev) => ({ ...prev, error: "Transaction no longer available." }));
      return;
    }

    const amountNum = Number(quickAdd.amount);
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      setQuickAdd((prev) => ({ ...prev, error: "Enter a valid amount." }));
      return;
    }
    if (!quickAdd.description.trim()) {
      setQuickAdd((prev) => ({ ...prev, error: "Description is required." }));
      return;
    }

    setQuickAdd((prev) => ({ ...prev, submitting: true, error: "" }));
    try {
      const description = quickAdd.description.trim();
      const expenseType = quickAdd.expenseType;
      const tx = selected.bankTransaction;
      const quickAddRowId = quickAdd.rowId;

      // POST returns the created row, id included. (This used to be a
      // poll-and-diff loop: Apps Script's response carried no row id, so the
      // page re-fetched every expense up to 3x and took a set-difference.)
      const createdRow = await submitExpense({
        expenseType,
        amount: amountNum,
        description,
        date: tx.date,
        // The bank line's own account, not `selectedAccount`. Quick Add is
        // reachable from the All view, where `selectedAccount` is the literal
        // "All" — and insertTransaction stores whatever it is given without
        // checking it against financial_accounts, so the expense landed on an
        // account that does not exist, moved no balance, and rendered as "All"
        // (labelFor passes non-UUIDs through untouched). Quick Add always starts
        // from a bank line, so tx.accountName is both always present and
        // definitionally the account the money moved in.
        account: tx.accountName || undefined,
        // Always a new row (never absorbed into a card-alert row): the claim
        // below links exactly this row to exactly this bank line.
        source: "csv",
      });
      setSheetExpenses((prev) => [...prev, createdRow]);

      const linkedRowId = (createdRow?.rowId ?? "").trim();
      let linked = false;
      if (linkedRowId) {
        // Create the claim link, marking processed atomically server-side.
        const claimRes = await fetch("/api/reconciliation/claims", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            bankTransaction: {
              hash: tx.hash,
              accountName: tx.accountName,
              amount: tx.amount,
              date: tx.date,
              description: tx.description,
            },
            links: [
              { sheetName: "Expenses", sheetRowId: linkedRowId, amount: Math.abs(tx.amount) },
            ],
            actor: "user",
          }),
        });
        if (claimRes.ok) {
          const updatedMatch: MatchResult = {
            ...selected,
            matchType: "exact_match",
            reason: "Quick logged: created sheet row and linked to bank transaction.",
            matchedSheetExpense: {
              amount: amountNum,
              timestamp: createdRow?.timestamp ?? tx.date,
              description,
              expenseType,
              account: createdRow?.account ?? tx.accountName,
              rowId: linkedRowId,
              date: createdRow?.date ?? tx.date,
            },
            matchedSheetIndex: undefined,
            matchedSheetTransfer: undefined,
            matchedSheetTransferIndex: undefined,
          };
          setProcessedHashes((prev) => new Set(prev).add(tx.hash));
          setClaimedRowKeys((prev) => {
            const next = new Set(prev);
            next.add(claimKey("Expenses", linkedRowId));
            return next;
          });
          setMatchesByAccount((prev) => {
            const next: Record<string, MatchResult[]> = {};
            for (const [account, rows] of Object.entries(prev)) {
              next[account] = rows.map((row) =>
                idForTx(row.bankTransaction) === quickAddRowId ? updatedMatch : row,
              );
            }
            return next;
          });
          // Persist the linked match so a reload restores the connected pair — the
          // match cache is the only source hydrated on reload (no re-match runs),
          // so an unmatched-origin row without this write degrades to bare "Processed".
          try {
            await saveMatchCacheToNeon(tx.accountName, [updatedMatch]);
          } catch {
            // Non-fatal: in-memory state + claim link are already set; the row will
            // be recovered on the next re-match if this cache write failed.
          }
          // Memory increment: this user-confirmed pattern should auto-claim next time.
          void recordMerchantMemory(tx, expenseType);
          void refreshBankHashesWithNeonClaim();
          linked = true;
        }
      }

      if (!linked) {
        // We created the sheet expense but couldn't capture its row id / link it.
        // Recover by re-matching from the sheet: the new expense shares this bank
        // line's amount and date, so it auto-claims as an exact match (creating the
        // claim link and persisting the cache). Do NOT mark the hash processed here —
        // a processed hash short-circuits the matcher and would orphan the row.
        await rematchAllStoredAccounts();
        void refreshBankHashesWithNeonClaim();
      }

      setDisconnectedIds((prev) => {
        const next = new Set(prev);
        next.delete(quickAddRowId);
        return next;
      });
      closeQuickAdd();
    } catch (err) {
      setQuickAdd((prev) => ({
        ...prev,
        submitting: false,
        error: err instanceof Error ? err.message : "Failed to quick add.",
      }));
    }
  }, [
    allMatches,
    closeQuickAdd,
    quickAdd,
    recordMerchantMemory,
    refreshBankHashesWithNeonClaim,
    rematchAllStoredAccounts,
    sheetExpenses,
  ]);

  const splitTargetAmount = useMemo(() => {
    if (!splitModal.rowId) return 0;
    const selected = allMatches.find((m) => idForTx(m.bankTransaction) === splitModal.rowId);
    if (!selected) return 0;
    return Math.abs(selected.bankTransaction.amount);
  }, [allMatches, splitModal.rowId]);

  const splitTargetTransaction = useMemo(() => {
    if (!splitModal.rowId) return null;
    const selected = allMatches.find((m) => idForTx(m.bankTransaction) === splitModal.rowId);
    return selected?.bankTransaction ?? null;
  }, [allMatches, splitModal.rowId]);

  const sortedSplitCandidates = useMemo(
    () => sortByNewestDate(splitModal.candidates, (row) => row.timestamp),
    [splitModal.candidates],
  );

  /** A transfer candidate reads as "From → To", named from the live accounts. */
  const describeSplitCandidate = useCallback(
    (row: SplitDraftLine) => {
      if (row.sheetName !== "Transfers") return row.description;
      const from = labelFor(row.transferFrom) || "—";
      // Legacy transfers carried the destination in the description column.
      const to = labelFor(row.transferTo) || row.description?.trim() || "—";
      return `${from} → ${to}`;
    },
    [labelFor],
  );

  const filteredSplitCandidates = useMemo(() => {
    const q = normalizeText(splitSearchQuery);
    if (!q) return sortedSplitCandidates;
    return sortedSplitCandidates.filter((row) =>
      [
        row.sheetName,
        row.expenseType,
        describeSplitCandidate(row),
        labelFor(row.account),
        row.rowId,
        row.timestamp,
        amountSearchText(row.amount),
      ].some((value) => normalizeText(value).includes(q)),
    );
  }, [describeSplitCandidate, labelFor, sortedSplitCandidates, splitSearchQuery]);

  const selectedClaimRows = useMemo(
    () => splitModal.candidates.filter((row) => splitModal.selectedKeys.includes(row.key)),
    [splitModal.candidates, splitModal.selectedKeys],
  );

  const splitSelectionIncludesTransfer = useMemo(
    () => selectedClaimRows.some((row) => row.sheetName === "Transfers"),
    [selectedClaimRows],
  );

  const splitEnteredAmount = useMemo(
    () => selectedClaimRows.reduce((sum, row) => sum + row.amount, 0),
    [selectedClaimRows],
  );

  const splitRemainingAmount = useMemo(
    () => splitTargetAmount - splitEnteredAmount,
    [splitEnteredAmount, splitTargetAmount],
  );

  const handleToggleSplitClaim = useCallback((key: string) => {
    setSplitModal((prev) => {
      const selected = new Set(prev.selectedKeys);
      if (selected.has(key)) selected.delete(key);
      else selected.add(key);
      return {
        ...prev,
        error: "",
        selectedKeys: Array.from(selected),
      };
    });
  }, []);

  const handleSplitSubmit = useCallback(async (overrideLegs?: 1 | 2) => {
    if (!splitModal.rowId) return;
    const selected = allMatches.find((m) => idForTx(m.bankTransaction) === splitModal.rowId);
    if (!selected) {
      setSplitModal((prev) => ({ ...prev, error: "Transaction no longer available." }));
      return;
    }

    const selectedRows = splitModal.candidates.filter((row) => splitModal.selectedKeys.includes(row.key));
    if (selectedRows.length === 0) {
      setSplitModal((prev) => ({ ...prev, error: "Select at least one existing sheet row." }));
      return;
    }

    const transferSelected = selectedRows.filter((row) => row.sheetName === "Transfers");
    const expenseSelected = selectedRows.filter((row) => row.sheetName === "Expenses");
    if (transferSelected.length > 0 && expenseSelected.length > 0) {
      setSplitModal((prev) => ({
        ...prev,
        error:
          "Claim transfer rows separately from expense rows (one claim for transfers only, another for expenses).",
      }));
      return;
    }
    if (transferSelected.length > 1) {
      setSplitModal((prev) => ({
        ...prev,
        error: "Select only one transfer sheet row per claim.",
      }));
      return;
    }

    const targetCents = toCents(Math.abs(selected.bankTransaction.amount));
    const enteredCents = selectedRows.reduce((sum, row) => sum + toCents(row.amount), 0);
    if (enteredCents !== targetCents) {
      setSplitModal((prev) => ({
        ...prev,
        error: `Selected rows must total ${fmtMoney(Math.abs(selected.bankTransaction.amount))}.`,
      }));
      return;
    }

    setSplitModal((prev) => ({ ...prev, submitting: true, error: "" }));
    try {
      // The selection is already all-transfers or all-expenses (guarded above),
      // so a transfer claim skips /claims entirely — legs live only in
      // reconciliation_transfer_claim_links. See claimTransferLeg.
      if (transferSelected.length === 0) {
        const res = await fetch("/api/reconciliation/claims", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            bankTransaction: {
              hash: selected.bankTransaction.hash,
              accountName: selected.bankTransaction.accountName,
              amount: selected.bankTransaction.amount,
              date: selected.bankTransaction.date,
              description: selected.bankTransaction.description,
            },
            links: selectedRows.map((row) => ({
              sheetName: row.sheetName,
              sheetRowId: row.rowId,
              amount: row.amount,
            })),
          }),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({ error: res.statusText }));
          throw new Error(err.error || `Failed to claim existing rows (${res.status})`);
        }
      }

      if (transferSelected.length === 1) {
        const tr = transferSelected[0];
        await claimTransferLeg({
          transferRowId: tr.rowId,
          expectedLegs: overrideLegs ?? splitModal.transferExpectedLegs,
          bankTransaction: selected.bankTransaction,
        });
      }

      // Expense rows only — a "Transfers:" key here would report a half-claimed
      // transfer as finished. See the note on the transfer entry's isCompleted.
      setClaimedRowKeys((prev) => {
        const next = new Set(prev);
        selectedRows
          .filter((row) => row.sheetName === "Expenses")
          .forEach((row) => next.add(row.key));
        return next;
      });
      setProcessedHashes((prev) => new Set(prev).add(selected.bankTransaction.hash));
      const totalClaimedAmount = selectedRows.reduce((sum, row) => sum + row.amount, 0);
      const claimedDescription =
        selectedRows.length === 1
          ? selectedRows[0].description || selected.bankTransaction.description
          : `Split claim (${selectedRows.length} rows): ${selectedRows
              .map((row) => row.description)
              .filter((value) => Boolean(value && value.trim()))
              .slice(0, 2)
              .join(" + ") || selected.bankTransaction.description}`;
      const linkedExpense = {
        amount: totalClaimedAmount,
        timestamp:
          selectedRows.length === 1
            ? selectedRows[0].timestamp ?? selected.bankTransaction.date
            : selected.bankTransaction.date,
        description: claimedDescription,
        expenseType: selectedRows.length === 1 ? selectedRows[0].expenseType : "Split Claim",
        account:
          selectedRows.length === 1
            ? selectedRows[0].account ?? selected.bankTransaction.accountName
            : selected.bankTransaction.accountName,
        rowId:
          selectedRows.length === 1
            ? selectedRows[0].rowId
            : selectedRows.map((row) => row.rowId).join(", "),
      };

      const singleTransfer = transferSelected.length === 1 ? transferSelected[0] : null;
      const amountSignedForTransfer = singleTransfer
        ? selected.bankTransaction.amount < 0
          ? -Math.abs(singleTransfer.amount)
          : Math.abs(singleTransfer.amount)
        : 0;

      setMatchesByAccount((prev) => {
        const next: Record<string, MatchResult[]> = {};
        for (const [account, rows] of Object.entries(prev)) {
          next[account] = rows.map((row) => {
            if (idForTx(row.bankTransaction) !== splitModal.rowId) return row;
            if (singleTransfer) {
              return {
                ...row,
                matchType: "exact_match",
                reason: "Claimed transfer sheet row and marked processed.",
                matchedSheetTransfer: {
                  amount: amountSignedForTransfer,
                  transferRowId: singleTransfer.rowId,
                  transferFrom: singleTransfer.transferFrom,
                  transferTo: singleTransfer.transferTo,
                  timestamp: singleTransfer.timestamp,
                  date: singleTransfer.date,
                },
                matchedSheetTransferIndex: undefined,
                matchedSheetExpense: undefined,
                matchedSheetIndex: undefined,
              };
            }
            return {
              ...row,
              reason:
                selectedRows.length === 1
                  ? "Claimed existing sheet row and marked processed."
                  : `Claimed ${selectedRows.length} existing sheet rows and marked processed.`,
              matchedSheetExpense: linkedExpense,
              matchedSheetIndex: undefined,
              matchedSheetTransfer: undefined,
              matchedSheetTransferIndex: undefined,
            };
          });
        }
        return next;
      });
      setDisconnectedIds((prev) => {
        const next = new Set(prev);
        next.delete(splitModal.rowId as string);
        return next;
      });
      void refreshBankHashesWithNeonClaim();
      closeSplitModal();
    } catch (err) {
      setSplitModal((prev) => ({
        ...prev,
        submitting: false,
        error: err instanceof Error ? err.message : "Failed to claim selected rows.",
      }));
    }
  }, [
    allMatches,
    claimTransferLeg,
    closeSplitModal,
    refreshBankHashesWithNeonClaim,
    splitModal.rowId,
    splitModal.transferExpectedLegs,
    splitModal.selectedKeys,
    splitModal.candidates,
  ]);

  const handleSplitSaveClick = useCallback(() => {
    if (splitSelectionIncludesTransfer) {
      setTransferClaimModal({
        open: true,
        rowId: null,
        expectedLegs: splitModal.transferExpectedLegs,
        submitting: false,
        error: "",
        pendingClaimSource: "split",
      });
    } else {
      void handleSplitSubmit();
    }
  }, [handleSplitSubmit, splitModal.transferExpectedLegs, splitSelectionIncludesTransfer]);

  const handleTransferClaimSubmit = useCallback(async () => {
    if (transferClaimModal.pendingClaimSource === "manual") {
      const legs = transferClaimModal.expectedLegs;
      closeTransferClaimModal();
      void handleUserStatementClaimSubmit(legs);
      return;
    }
    if (transferClaimModal.pendingClaimSource === "split") {
      const legs = transferClaimModal.expectedLegs;
      closeTransferClaimModal();
      void handleSplitSubmit(legs);
      return;
    }
    if (!transferClaimModal.rowId) return;
    const selected = allMatches.find((m) => idForTx(m.bankTransaction) === transferClaimModal.rowId);
    if (!selected) {
      setTransferClaimModal((prev) => ({ ...prev, error: "Transaction no longer available." }));
      return;
    }
    const transferRowId = String(selected.matchedSheetTransfer?.transferRowId ?? "").trim();
    if (!transferRowId) {
      setTransferClaimModal((prev) => ({
        ...prev,
        error: "Matched transfer row is missing Transfer Row ID.",
      }));
      return;
    }

    setTransferClaimModal((prev) => ({ ...prev, submitting: true, error: "" }));
    try {
      const res = await fetch("/api/reconciliation/transfer-claims", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          transferRowId,
          expectedLegs: transferClaimModal.expectedLegs,
          bankTransaction: {
            hash: selected.bankTransaction.hash,
            accountName: selected.bankTransaction.accountName,
            amount: selected.bankTransaction.amount,
          },
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(err.error || `Failed to claim transfer leg (${res.status})`);
      }
      const payload = (await res.json()) as {
        expectedLegs?: number;
        claimedCount?: number;
        isComplete?: boolean;
      };
      const refreshedTransferClaimsRes = await fetch("/api/reconciliation/transfer-claims", {
        cache: "no-store",
      });
      if (refreshedTransferClaimsRes.ok) {
        const transferClaimsData = (await refreshedTransferClaimsRes.json()) as {
          statusByRowId?: TransferClaimStatusByRowId;
        };
        setTransferClaimStatusByRowId(transferClaimsData.statusByRowId ?? {});
      } else {
        // Fallback to optimistic local patch when refresh endpoint is unavailable.
        setTransferClaimStatusByRowId((prev) => ({
          ...prev,
          [transferRowId]: {
            expectedLegs: payload.expectedLegs === 1 ? 1 : 2,
            claimedCount: Number(payload.claimedCount ?? 1),
            isComplete: Boolean(payload.isComplete),
          },
        }));
      }
      try {
        await rematchAllStoredAccounts();
      } catch (rematchErr) {
        setActionError(
          rematchErr instanceof Error ? rematchErr.message : "Rematch after transfer claim failed.",
        );
        setProcessedHashes((prev) => new Set(prev).add(selected.bankTransaction.hash));
      }
      setDisconnectedIds((prev) => {
        const next = new Set(prev);
        next.delete(transferClaimModal.rowId as string);
        return next;
      });
      closeTransferClaimModal();
    } catch (err) {
      setTransferClaimModal((prev) => ({
        ...prev,
        submitting: false,
        error: err instanceof Error ? err.message : "Failed to claim transfer.",
      }));
    }
  }, [allMatches, closeTransferClaimModal, handleSplitSubmit, handleUserStatementClaimSubmit, rematchAllStoredAccounts, transferClaimModal]);

  const onDrop = useCallback(
    async (files: File[]) => {
      const file = files[0];
      if (!file) return;
      setUploadError("");
      setActionError("");

      if (!selectedAccount) {
        setUploadError("Pick an account before uploading a statement.");
        return;
      }

      const parsedRows = await parseCsvFile(file).catch(() => [] as string[][]);
      if (parsedRows.length === 0) {
        setUploadError("CSV file has no data rows.");
        return;
      }

      // First statement for this account: confirm the column mapping before
      // anything is stored. Parsing with a wrong mapping would produce
      // plausible-but-wrong hashes, and claims key off those.
      if (!accountHasConfiguredParser(selectedAccount)) {
        setCsvMapping({ accountId: selectedAccount, rows: parsedRows, pendingFile: file });
        return;
      }

      setIsUploading(true);

      try {

        // Tag every audit-log entry from this upload with a single UUID so future
        // CSV-cascade-delete (Phase 3 follow-up) can group them.
        const csvUploadId =
          typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
            ? crypto.randomUUID()
            : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

        // Identity-merge incoming rows with stored rows on the server (which can
        // hash). The server collapses re-imported transactions onto their existing
        // copy, persists the merged set, and returns it for matching + the ref.
        const mergeRes = await fetch("/api/reconciliation/csv-rows", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ accountName: selectedAccount, rows: parsedRows, merge: true }),
        });
        if (!mergeRes.ok) {
          const err = await mergeRes.json().catch(() => ({ error: mergeRes.statusText }));
          throw new Error(err.error || `Failed to merge CSV rows (${mergeRes.status})`);
        }
        const mergeData = (await mergeRes.json()) as { rows?: string[][]; incomingKeys?: string[] };
        const mergedCsv = Array.isArray(mergeData.rows) ? mergeData.rows : [];
        // The hashes of the rows in THIS file only. Recording the merged set's
        // hashes instead would make the file record claim every statement ever
        // uploaded to the account, so clearing it would wipe all of them.
        const uploadedFileHashes = (mergeData.incomingKeys ?? [])
          .filter((key) => key.startsWith("id:"))
          .map((key) => key.slice(3));
        statementCsvRowsByAccountRef.current = {
          ...statementCsvRowsByAccountRef.current,
          [selectedAccount]: mergedCsv,
        };

        const [
          sheetRows,
          sheetTransfers,
          processedHashesRes,
          dismissalsRes,
          userDismissalsRes,
          claimsRes,
          transferClaimsRes,
        ] = await Promise.all([
          getExpenses(),
          getTransfers(),
          fetch("/api/reconciliation/processed", { cache: "no-store" }),
          fetch("/api/reconciliation/dismissals", { cache: "no-store" }),
          fetch("/api/reconciliation/user-dismissals", { cache: "no-store" }),
          fetch("/api/reconciliation/claims", { cache: "no-store" }),
          fetch("/api/reconciliation/transfer-claims", { cache: "no-store" }),
        ]);
        if (!processedHashesRes.ok) {
          const err = await processedHashesRes.json().catch(() => ({ error: processedHashesRes.statusText }));
          throw new Error(err.error || "Failed to load processed hashes.");
        }
        if (!dismissalsRes.ok) {
          const err = await dismissalsRes.json().catch(() => ({ error: dismissalsRes.statusText }));
          throw new Error(err.error || "Failed to load dismissals.");
        }
        if (!userDismissalsRes.ok) {
          const err = await userDismissalsRes.json().catch(() => ({ error: userDismissalsRes.statusText }));
          throw new Error(err.error || "Failed to load user dismissals.");
        }
        if (!claimsRes.ok) {
          const err = await claimsRes.json().catch(() => ({ error: claimsRes.statusText }));
          throw new Error(err.error || "Failed to load claimed sheet rows.");
        }
        if (!transferClaimsRes.ok) {
          const err = await transferClaimsRes.json().catch(() => ({ error: transferClaimsRes.statusText }));
          throw new Error(err.error || "Failed to load transfer claims.");
        }
        const processedHashesData = (await processedHashesRes.json()) as { hashes?: string[] };
        const processedHashes = processedHashesData.hashes ?? [];
        const dismissalsData = (await dismissalsRes.json()) as {
          dismissals?: Array<{ hash: string; accountName: string; note: string }>;
        };
        const dismissalMap: Record<string, string> = {};
        for (const d of dismissalsData.dismissals ?? []) {
          dismissalMap[`${d.accountName}|${d.hash}`] = d.note;
        }
        setDismissalNotesById(dismissalMap);
        const userDismissalsData = (await userDismissalsRes.json()) as {
          dismissedKeys?: string[];
          dismissals?: Array<{ sheetName: string; sheetRowId: string; note: string }>;
        };
        setUserDismissedRowKeys(
          new Set<string>((userDismissalsData.dismissedKeys ?? []).map((k) => String(k))),
        );
        const userNoteMap: Record<string, string> = {};
        for (const d of userDismissalsData.dismissals ?? []) {
          userNoteMap[claimKey(d.sheetName, d.sheetRowId)] = d.note;
        }
        setUserDismissalNotesByEntryId(userNoteMap);
        const claimsData = (await claimsRes.json()) as {
          claimedRowIds?: string[];
          claims?: Array<{ bankHash?: string }>;
        };
        const claimedRows = new Set((claimsData.claimedRowIds ?? []).map((id) => String(id)));
        const transferClaimsData = (await transferClaimsRes.json()) as {
          statusByRowId?: TransferClaimStatusByRowId;
          claims?: Array<{ bankHash?: string }>;
        };
        const bankHashSetUpload = new Set<string>();
        for (const c of claimsData.claims ?? []) {
          if (c.bankHash) bankHashSetUpload.add(String(c.bankHash));
        }
        for (const c of transferClaimsData.claims ?? []) {
          if (c.bankHash) bankHashSetUpload.add(String(c.bankHash));
        }
        setSheetExpenses(sheetRows);
        setSheetTransfers(sheetTransfers);
        setClaimedRowKeys(claimedRows);
        setBankHashesWithNeonClaim(bankHashSetUpload);
        setTransferClaimStatusByRowId(transferClaimsData.statusByRowId ?? {});

        const res = await fetch("/api/reconciliation/match", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            accountName: selectedAccount,
            rows: mergedCsv,
            sheetExpenses: sheetRows,
            sheetTransfers,
            processedHashes,
          }),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({ error: res.statusText }));
          throw new Error(err.error || `Failed to match CSV (${res.status})`);
        }
        const data = (await res.json()) as MatchResponse;
        // Debug: log match summary to console so issues can be diagnosed.
        const matchSummary = data.matches.reduce(
          (acc, m) => { acc[m.matchType] = (acc[m.matchType] ?? 0) + 1; return acc; },
          {} as Record<string, number>,
        );
        console.debug(
          `[reconcile] CSV upload for ${selectedAccount}: ${data.bankTransactions.length} bank txns,`,
          `${data.matches.length} matches:`, matchSummary,
        );
        if (data.bankTransactions.filter((tx) => tx.feed !== "plaid").length === 0) {
          setUploadError(
            `No transactions were parsed from this file. ` +
            `Make sure you selected the correct account (currently "${selectedAccount}") ` +
            `or that the CSV is in the correct format.`,
          );
        }
        const autoApprovable = data.matches.filter(
          (match) =>
            match.matchType === "exact_match" &&
            hasLinkedUserInputtedEntry(match) &&
            // A bank-feed line's own row is restored on every match, never
            // saved as a claim (MatchResult.feedLinked).
            !match.feedLinked &&
            // Skip rows restored from existing claim links — already claimed.
            !bankHashSetUpload.has(match.bankTransaction.hash),
        );
        const autoApprovedHashes: string[] = [];
        const autoClaimedHashes: string[] = [];
        const autoClaimedRowKeys: string[] = [];
        const autoApprovalErrors: string[] = [];
        await Promise.all(
          autoApprovable.map(async (match) => {
            try {
              const claimedKey = await persistAutoClaim(match, { csvUploadId });
              autoApprovedHashes.push(match.bankTransaction.hash);
              if (claimedKey) {
                autoClaimedHashes.push(match.bankTransaction.hash);
                autoClaimedRowKeys.push(claimedKey);
              }
            } catch (err) {
              autoApprovalErrors.push(
                err instanceof Error
                  ? err.message
                  : `Failed to auto-approve ${match.bankTransaction.description || "transaction"}.`,
              );
            }
          }),
        );

        setMatchesByAccount((prev) => ({
          ...prev,
          [selectedAccount]: mergeMatchArrays(prev[selectedAccount], data.matches),
        }),
        );
        // Persist match results to Neon. CSV rows were already stored by the
        // server-side merge above.
        const neonErrors: string[] = [];
        try {
          await saveMatchCacheToNeon(selectedAccount, data.matches, true);
        } catch (e) {
          neonErrors.push(`match-cache: ${e instanceof Error ? e.message : String(e)}`);
        }
        if (neonErrors.length > 0) {
          setUploadError(`Data is shown but failed to save to cloud: ${neonErrors.join("; ")}`);
        }

        if (autoApprovedHashes.length > 0) {
          setProcessedHashes((prev) => {
            const next = new Set(prev);
            autoApprovedHashes.forEach((hash) => next.add(hash));
            return next;
          });
        }
        if (autoClaimedHashes.length > 0) {
          setBankHashesWithNeonClaim((prev) => {
            const next = new Set(prev);
            autoClaimedHashes.forEach((hash) => next.add(hash));
            return next;
          });
        }
        if (autoClaimedRowKeys.length > 0) {
          setClaimedRowKeys((prev) => {
            const next = new Set(prev);
            autoClaimedRowKeys.forEach((key) => next.add(key));
            return next;
          });
        }
        if (autoApprovalErrors.length > 0) {
          setActionError(autoApprovalErrors[0]);
        }
        const uploadedFileName = file.name.trim();
        if (uploadedFileName) {
          await fetch("/api/reconciliation/uploaded-files", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              accountName: selectedAccount,
              fileName: uploadedFileName,
              bankHashes: uploadedFileHashes,
            }),
          });
          setUploadedFilesByAccount((prev) => {
            const existing = prev[selectedAccount] ?? [];
            if (existing.includes(uploadedFileName)) return prev;
            return {
              ...prev,
              [selectedAccount]: [...existing, uploadedFileName],
            };
          });
        }
        setActiveTab(selectedAccount);
      } catch (err) {
        setUploadError(err instanceof Error ? err.message : "Upload failed.");
      } finally {
        setIsUploading(false);
      }
    },
    [persistAutoClaim, selectedAccount, accountHasConfiguredParser],
  );

  const { getRootProps, getInputProps, isDragActive, open: openFilePicker } = useDropzone({
    onDrop,
    multiple: false,
    // The statements bar takes drops; its Upload CSV button opens the picker
    // (a click anywhere else on the bar, its file chips included, does not).
    noClick: true,
    noKeyboard: true,
    // Accept CSV regardless of MIME type — Windows often reports text/plain or
    // application/vnd.ms-excel for .csv files, which would silently reject them.
    accept: {
      "text/csv": [".csv"],
      "text/plain": [".csv"],
      "application/vnd.ms-excel": [".csv"],
      "application/csv": [".csv"],
    },
    onDropRejected: (rejections) => {
      const firstName = rejections[0]?.file?.name ?? "file";
      setUploadError(`"${firstName}" was rejected — make sure it is a .csv file.`);
    },
  });

  const activeReviewRows = (statementReviewRowsByAccount[activeTab] ?? []).filter(
    (row) => row.bankTransaction.accountName === activeTab,
  );
  const activeAutoMatchedRows = (statementAutoMatchedRowsByAccount[activeTab] ?? []).filter(
    (row) => row.bankTransaction.accountName === activeTab,
  );
  const activeCompletedRows = (statementCompletedRowsByAccount[activeTab] ?? []).filter(
    (row) => row.bankTransaction.accountName === activeTab,
  );
  const activeMatchedRowsAll = sortByNewestDate(
    [...activeAutoMatchedRows, ...activeCompletedRows],
    (row) => row.bankTransaction.date,
  );
  const activeUserLinkedMatchedRows = activeMatchedRowsAll.filter((m) =>
    hasLinkedOrClaimedEntry(m, bankHashesWithNeonClaim),
  );
  const activeStatementClosedOnlyRows = activeMatchedRowsAll.filter(
    (m) => !hasLinkedOrClaimedEntry(m, bankHashesWithNeonClaim),
  );
  const selectedAccountUploadedFiles = uploadedFilesByAccount[selectedAccount] ?? [];
  /** Older matches for this account wait on the server ("See more" fetches them). */
  const accountHasOlderMatches = Boolean(olderMatchesByAccount[activeTab]);

  if (neonStateLoading || accountsLoading) {
    return (
      <DashboardLayout>
        <SectionHeader tabs={<ReviewTabs />} />
        <div className="flex items-center justify-center py-32">
          <Loader2 className="h-8 w-8 animate-spin text-accent" />
          <span className="ml-3 text-gray-400 text-lg">Loading reconciliation data…</span>
        </div>
      </DashboardLayout>
    );
  }

  // Reconciliation is meaningless without somewhere to put a statement, so send
  // a brand-new user to set up their first account rather than showing them an
  // empty dropdown and a dead upload zone.
  if (activeAccounts.length === 0) {
    return (
      <DashboardLayout>
        <SectionHeader tabs={<ReviewTabs />} />
        <div className="max-w-md mx-auto mt-16 rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden">
          <div className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark">
            <h1 className="text-white font-semibold">Add an account first</h1>
          </div>
          <div className="p-4 space-y-3">
            <p className="text-sm text-gray-300">
              Reconciling matches your bank statements against the expenses you&apos;ve logged.
              Create an account — checking, credit card, whatever you use — and you&apos;ll be able
              to upload its statement here.
            </p>
            <p className="text-sm text-gray-400">
              Connecting your banks through Plaid? Skip this:{" "}
              <Link href="/settings/bank-connections" className="text-[#50C878] hover:brightness-110">
                Settings → Bank connections
              </Link>{" "}
              adds your accounts for you.
            </p>
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => setManageAccountsOpen(true)}
                className="inline-block rounded-md bg-[#50C878] px-4 py-2 font-semibold text-charcoal hover:brightness-110 transition"
              >
                Set up accounts
              </button>
              <Link
                href="/guide/reconcile"
                className="text-sm text-gray-300 hover:text-white transition"
              >
                How this works
              </Link>
            </div>
          </div>
        </div>
        {manageAccountsOpen && <ManageAccountsModal onClose={() => setManageAccountsOpen(false)} />}
      </DashboardLayout>
    );
  }

  /** What card alerts did on one account (plan §5.8): only the parts that aren't zero. */
  const cardAlertSummary = (account: string): string | null => {
    const alertRows = sheetExpenses.filter((r) => r.account === account && r.source === "email");
    if (alertRows.length === 0) return null;
    const matched = alertRows.filter((r) => claimedExpenseRowIds.has((r.rowId ?? "").trim())).length;
    const corrected = alertRows.filter((r) => r.originalAmount !== null && r.originalAmount !== undefined).length;
    const guesses = sheetExpenses.filter((r) => r.account === account && r.categorizedBy === "guess").length;
    const notYet = alertRows.length - matched;
    const parts = [
      matched > 0 ? `${matched} matched` : "",
      corrected > 0 ? `${corrected} amount${corrected === 1 ? "" : "s"} corrected` : "",
      notYet > 0 ? `${notYet} not on a statement yet` : "",
      guesses > 0 ? `${guesses} unchecked guess${guesses === 1 ? "" : "es"}` : "",
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(" · ") : null;
  };

  /** The title row's ⋮ menu, after How this works and Sync banks. */
  const reconcileMenuActions: RowAction[] = [
                {
                  key: "accounts",
                  label: "Manage accounts",
                  icon: <Wallet className="w-4 h-4" />,
                  title: "Add, rename, or remove accounts",
                  onSelect: () => setManageAccountsOpen(true),
                },
                {
                  key: "memory",
                  label: "Memory",
                  icon: <Brain className="w-4 h-4" />,
                  title:
                    viewMode === "accountDetail"
                      ? `Merchant patterns learned for ${labelFor(selectedAccount)}`
                      : "Merchant patterns learned for auto-claiming, all accounts",
                  onSelect: () =>
                    openMemoryModal(viewMode === "accountDetail" ? selectedAccount : null),
                },
                {
                  key: "activity",
                  label: "Activity",
                  icon: <History className="w-4 h-4" />,
                  title:
                    viewMode === "accountDetail"
                      ? `Reconciliation actions on ${labelFor(selectedAccount)}, with undo`
                      : "Log of every reconciliation action, with undo",
                  onSelect: () =>
                    openActivityModal(viewMode === "accountDetail" ? selectedAccount : null),
                },
                {
                  key: "anchor",
                  label: "Ending balance",
                  icon: <DollarSign className="w-4 h-4" />,
                  title: "Set statement ending balance for the selected account",
                  onSelect: () => openAnchorModal(selectedAccount),
                },
                {
                  key: "reset",
                  label: "Clear all data",
                  icon: <Trash2 className="w-4 h-4" />,
                  tone: "danger",
                  title: "Clear all reconciliation data",
                  onSelect: openResetReconcileModal,
                },
  ];

  /**
   * Statement Accounts: one row per account with its balance and what's left
   * to reconcile. The home view's right column on a computer; on a phone the
   * same list opens as a sheet from the Accounts button in the title row.
   * `onOpened` closes that sheet when a row opens an account; `onClose`
   * puts the sheet's ✕ in the header; `first` comes before the rows (the
   * sheet's All accounts, inside an account).
   */
  const renderStatementAccounts = (onOpened?: () => void, onClose?: () => void, first?: React.ReactNode) => (
            <>
              <div className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between gap-3">
                <span className="flex items-center gap-2 min-w-0">
                  <h2 className="text-white font-semibold">Statement Accounts</h2>
                </span>
                <span className="text-xs text-gray-300 shrink-0">
                  {tabAccounts.reduce(
                    (sum, account) => sum + (statementReviewRowsByAccount[account]?.length ?? 0),
                    0,
                  )}{" "}
                  to reconcile
                  {onClose && (
                    <button
                      type="button"
                      onClick={onClose}
                      aria-label="Close"
                      className="ml-2 p-1 -my-1 rounded-md text-gray-400 hover:text-white hover:bg-[#444] align-middle"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  )}
                </span>
              </div>
              {/* One row per account, whole row clickable.
                  These used to be three-row cards carrying a "See all
                  transactions" link, the balance's confirmation date and a Set
                  balance button. With one card per account that is a lot of
                  chrome to scroll past to answer the only question this list
                  exists for: which account still needs work. The balance detail
                  and its controls moved to the account's own header, where
                  there is room for them and only one account to describe. */}
              <div className="p-2 text-sm space-y-1.5">
                {first}
                {tabAccounts.map((account) => {
                  const reviewRows = statementReviewRowsByAccount[account] ?? [];
                  // Undefined for an archived account that still has stored
                  // matches: it is in `tabAccounts` but not in `activeAccounts`,
                  // so there is no opening balance to run from.
                  const balance = accountBalances[account];
                  const pending = reviewRows.length;
                  return (
                    <div
                      key={account}
                      role="button"
                      tabIndex={0}
                      onClick={() => {
                        onOpened?.();
                        openAccountDetail(account);
                      }}
                      onKeyDown={(e) => {
                        if (e.target !== e.currentTarget) return;
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onOpened?.();
                          openAccountDetail(account);
                        }
                      }}
                      className="w-full cursor-pointer text-left rounded-lg border border-charcoal-dark bg-[#2c2c2c] px-3 py-2 flex items-center justify-between gap-3 hover:bg-[#333] hover:border-gray-600 transition-colors"
                    >
                      <span className="min-w-0">
                        <span className="flex items-center gap-1.5 min-w-0">
                          <span className="text-gray-100 font-medium truncate">{labelFor(account)}</span>
                        </span>
                        <span
                          className={`block text-[11px] ${
                            pending > 0 ? "text-amber-300/80" : "text-gray-500"
                          }`}
                        >
                          {pending > 0 ? `${pending} to reconcile` : "All reconciled"}
                        </span>
                      </span>
                      {/* Sized to stand as tall as the two lines beside it — the
                          balance is what the eye is looking for in this list, so
                          it reads as the row's subject rather than a footnote to
                          the name. Parenthesised negatives, not red: a card's
                          balance is what's owed, not a warning (as on Budget). */}
                      <span className="shrink-0 text-2xl font-semibold tabular-nums tracking-tight leading-tight text-gray-100">
                        {!Number.isFinite(balance)
                          ? "—"
                          : balance < 0
                            ? `(${fmtMoney(Math.abs(balance))})`
                            : fmtMoney(balance)}
                      </span>
                    </div>
                  );
                })}
              </div>
            </>
  );

  return (
    <DashboardLayout>
      <div className="space-y-4">
        {/* Review is Categorize and Reconcile; the switch between them is
            centred in this title row (SectionHeader). */}
        <SectionHeader
          tabs={<ReviewTabs />}
          wrap
          left={<h1 className="text-2xl font-semibold text-white">Reconcile</h1>}
          right={
          /* One line everywhere: Reconcile, ← (in an account), Accounts, ⋮.
             Accounts is the Statement Accounts sheet, the way to move between
             accounts (there is no dropdown); on a computer's All view the list
             is already the right column, so the button only shows in an
             account. ⋮ holds How this works and Sync banks before the rest. */
          <div className="flex items-center gap-2">
            {viewMode === "accountDetail" && (
              <button
                type="button"
                onClick={goToAllAccounts}
                title="Back to all accounts"
                aria-label="Back to all accounts"
                className="inline-flex items-center p-2 rounded-lg bg-[#252525] border border-charcoal-dark text-gray-200 hover:text-white hover:bg-[#2d2d2d] transition-colors"
              >
                <ArrowLeft className="w-4 h-4" aria-hidden />
              </button>
            )}
            <button
              type="button"
              onClick={() => setAccountsSheetOpen(true)}
              className={`${viewMode === "home" ? "lg:hidden " : ""}inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#252525] border border-charcoal-dark text-gray-200 text-sm hover:text-white hover:bg-[#2d2d2d] transition-colors`}
            >
              <Wallet className="w-3.5 h-3.5" aria-hidden />
              Accounts
            </button>
            {/* Labels are shortened to fit RowActionMenu's fixed 232px panel
                (items `truncate`); the full wording lives in each `title`. */}
            <RowActionMenu
              aria-label="Reconcile options"
              actions={[
                {
                  key: "guide",
                  label: "How this works",
                  icon: <BookOpen className="w-4 h-4" />,
                  onSelect: () => router.push("/guide/reconcile"),
                },
                ...(allFeedItemIds.length > 0
                  ? [
                      {
                        key: "sync",
                        label: syncingItemIds.size > 0 ? "Syncing…" : "Sync banks",
                        icon: <RefreshCw className={`w-4 h-4 ${syncingItemIds.size > 0 ? "animate-spin" : ""}`} />,
                        title: "Get every connected bank's new lines now",
                        disabled: allFeedItemIds.every((id) => syncingItemIds.has(id)),
                        onSelect: () => void syncBankConnections(allFeedItemIds),
                      },
                    ]
                  : []),
                ...reconcileMenuActions,
              ]}
            />
          </div>
          }
        />

        {/* The account's own card: name, balance and where the balance comes
            from, with everything about its statements in ⋮ (Upload CSV,
            Statements, Re-match, Remove duplicate rows). It used to be this
            card plus a statements bar of file chips, the feed note, Re-match
            and the card-alert line — two big cards above every list. The whole
            card still takes a dropped CSV. */}
        {viewMode === "accountDetail" && (() => {
          const balance = accountBalances[activeTab];
          const anchor = anchorByAccount.get(activeTab);
          const statement = statementInputs?.statements[activeTab];
          const looksReversed = statementDirectionLooksReversed(statement);
          // A bank connection feeds this account: its balance is the bank's.
          const bank = bankBalanceFor(statementInputs, activeTab);
          const fromBank = bank !== null;
          const fed = feedAccounts.some((a) => a.accountId === selectedAccount);
          const fileCount = selectedAccountUploadedFiles.length;
          const asOf = (iso: string) =>
            new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
          const busyNote = isUploading
            ? "Processing the CSV…"
            : rematching
              ? "Re-matching…"
              : feedMatching
                ? "Matching new bank lines…"
                : null;
          return (
            <div
              {...getRootProps()}
              className={`rounded-xl border px-4 py-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 transition-colors ${
                isDragActive ? "border-dashed border-accent bg-accent/10" : "border-charcoal-dark bg-[#252525]"
              }`}
            >
              <input {...getInputProps()} />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 min-w-0">
                  <h2 className="text-xl font-semibold text-white truncate min-w-0">{labelFor(activeTab)}</h2>
                  <span className="text-xl font-semibold tabular-nums shrink-0 text-gray-100">
                    {!Number.isFinite(balance)
                      ? "—"
                      : balance < 0
                        ? `(${fmtMoney(Math.abs(balance))})`
                        : fmtMoney(balance)}
                  </span>
                </div>
                <p className="text-xs text-gray-500 min-w-0">
                  {isDragActive ? (
                    <span className="text-accent">Drop the CSV to add it to {labelFor(selectedAccount)}</span>
                  ) : fromBank ? (
                    `${bank.institution ?? "The bank"} via Plaid · ${asOf(bank.asOf)}`
                  ) : (
                    <>
                      {anchor ? `Confirmed ${fmtDate(anchor.asOfDate)}` : "From opening balance"}
                      {statement && ` · statements through ${fmtDate(statement.lastDate)}`}
                    </>
                  )}
                </p>
                {busyNote && (
                  <p className="mt-0.5 text-xs text-gray-400 inline-flex items-center gap-1.5">
                    <Loader2 className="w-3 h-3 animate-spin" aria-hidden />
                    {busyNote}
                  </p>
                )}
              </div>
              <div className="shrink-0 flex items-center gap-1">
                {/* The bank's figure is the balance, so there is nothing to set. */}
                {!fromBank && (
                  <button
                    type="button"
                    onClick={() => openAnchorModal(activeTab)}
                    className="shrink-0 px-2.5 py-1 rounded-md border border-charcoal-dark text-xs text-gray-300 hover:text-white hover:bg-charcoal transition-colors"
                    title="Correct this balance to what the bank actually says"
                  >
                    Set balance
                  </button>
                )}
                {/* Nothing to work from yet: the one moment Upload CSV earns a
                    button on the card. */}
                {!fed && fileCount === 0 && (
                  <button
                    type="button"
                    onClick={openFilePicker}
                    disabled={isUploading}
                    title={`Upload a bank statement CSV (or drop one on this card)${
                      accountHasConfiguredParser(selectedAccount) ? "" : "; you'll map its columns once"
                    }`}
                    className="shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-charcoal-dark text-xs text-gray-300 hover:text-white hover:bg-charcoal transition-colors disabled:opacity-50"
                  >
                    <Upload className="w-3.5 h-3.5" aria-hidden />
                    Upload CSV
                  </button>
                )}
                <RowActionMenu
                  aria-label="Statement options"
                  busy={removingDuplicates || rematching || isUploading}
                  actions={[
                    {
                      key: "upload",
                      label: "Upload CSV",
                      icon: <Upload className="w-4 h-4" />,
                      title: "Upload a bank statement CSV for this account (or drop one on this card)",
                      disabled: isUploading,
                      onSelect: openFilePicker,
                    },
                    {
                      key: "statements",
                      label: fileCount > 0 ? `Statements (${fileCount})` : "Statements",
                      icon: <FileText className="w-4 h-4" />,
                      title: "The uploaded statement files, where this account's lines come from, and card alerts",
                      onSelect: () => setStatementsOpen(true),
                    },
                    {
                      key: "rematch",
                      label: "Re-match",
                      icon: <RefreshCw className="w-4 h-4" />,
                      title:
                        "Re-match all uploaded statements against what's recorded. Links bank lines to entries recorded since uploading; exact matches move to Matched, the rest become suggested matches you can bulk-approve.",
                      disabled: rematching,
                      onSelect: () => void handleRematchFromSheet(),
                    },
                    {
                      key: "dedupe",
                      label: "Remove duplicate rows",
                      icon: <Trash2 className="w-4 h-4" />,
                      title:
                        "Remove redundant copies of transactions that are already matched or processed (left behind by re-importing overlapping statements). Your matches are not affected.",
                      onSelect: () => void handleRemoveDuplicateRows(selectedAccount),
                    },
                  ]}
                />
              </div>
              {bank !== null && bank.stale && (
                <p className="basis-full text-xs text-amber-200/90">
                  {bank.institution ?? "The bank"} hasn&apos;t updated through Plaid since {asOf(bank.asOf)}. If the
                  connection needs you to sign in again, do that under Settings → Bank connections.
                </p>
              )}
              {/* A wrong outflow_is_positive inverts every statement row in
                  this balance. The claims are the evidence: lines matched to
                  logged expenses should read as money out. */}
              {looksReversed && statement && (
                <div className="basis-full flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-xs text-amber-200">
                  <span>
                    This balance may be running backwards. {statement.directionCheck.disagree} of{" "}
                    {statement.directionCheck.agree + statement.directionCheck.disagree} statement
                    lines matched to your expenses read as money coming <em>in</em>.
                  </span>
                  <button
                    type="button"
                    disabled={flippingDirectionFor === activeTab}
                    onClick={() => void flipStatementDirection(activeTab)}
                    className="shrink-0 px-2.5 py-1 rounded-md border border-amber-400/40 text-amber-100 hover:bg-amber-400/20 transition-colors disabled:opacity-50"
                  >
                    {flippingDirectionFor === activeTab ? "Fixing…" : "Flip purchase sign"}
                  </button>
                </div>
              )}
            </div>
          );
        })()}

        {(uploadError || actionError) && (
          <div className="rounded-lg bg-red-500/10 border border-red-500/30 text-red-400 px-4 py-2 text-sm">
            {uploadError || actionError}
          </div>
        )}

        {viewMode === "home" ? (
          <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
            <div className="space-y-4 min-w-0">
            <section className="rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden min-w-0">
              <div className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex flex-col gap-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2 min-w-0">
                    <h2 className="text-white font-semibold">Needs a match</h2>
                    <button
                      type="button"
                      onClick={() => setHomeFiltersOpen((v) => !v)}
                      aria-expanded={homeFiltersOpen}
                      aria-controls="home-reconcile-filters"
                      aria-label={homeFiltersOpen ? "Hide filters" : "Show filters"}
                      title={
                        homeFiltersActive && !homeFiltersOpen
                          ? "Filters are on — show them"
                          : homeFiltersOpen
                            ? "Hide filters"
                            : "Search and filter"
                      }
                      className={`relative shrink-0 rounded-md p-1 transition-colors hover:bg-white/5 ${
                        homeFiltersOpen || homeFiltersActive ? "text-[#50C878]" : "text-gray-400 hover:text-white"
                      }`}
                    >
                      <ListFilter className="w-4 h-4" aria-hidden />
                      {homeFiltersActive && !homeFiltersOpen && (
                        <span className="absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-[#50C878]" aria-hidden />
                      )}
                    </button>
                  </div>
                  <span className="text-xs text-gray-300">{homeNeedsMatchRows.length}</span>
                </div>
                {homeFiltersOpen && (
                <div id="home-reconcile-filters" className="flex flex-col sm:flex-row flex-wrap gap-3 sm:items-end">
                  <div className="flex flex-1 min-w-[200px] items-center gap-2">
                    <Search className="w-4 h-4 text-gray-500 shrink-0" aria-hidden />
                    <label htmlFor="home-reconcile-search" className="sr-only">
                      Search transactions
                    </label>
                    <input
                      id="home-reconcile-search"
                      type="search"
                      value={homeSearchQuery}
                      onChange={(e) => setHomeSearchQuery(e.target.value)}
                      placeholder="Search incomplete & matched lists (user text, bank description, amount, account…)"
                      className="w-full px-3 py-1.5 rounded-lg bg-charcoal border border-charcoal-dark text-gray-200 text-sm focus:border-accent focus:ring-1 focus:ring-accent outline-none"
                    />
                  </div>
                  <div className="flex items-center gap-2">
                    <Filter className="w-4 h-4 text-gray-500 shrink-0" aria-hidden />
                    <label htmlFor="home-account-filter" className="text-xs text-gray-400 whitespace-nowrap">
                      Account
                    </label>
                    <GlassDropdown
                      id="home-account-filter"
                      value={homeAccountFilter}
                      onChange={(v) =>
                        setHomeAccountFilter(v as AccountOption | typeof ALL_ACCOUNTS_OPTION)
                      }
                      options={accountDropdownOptions}
                      className="min-w-[10rem]"
                      aria-label="Filter by account"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => setHomeFromAlertsOnly((v) => !v)}
                    aria-pressed={homeFromAlertsOnly}
                    title="Entries created from card alerts that no statement line has matched yet — possible duplicates or cancelled holds"
                    className={`px-3 py-1.5 rounded-full text-xs border transition-colors ${
                      homeFromAlertsOnly
                        ? "bg-[#50C878]/15 border-[#50C878]/50 text-[#50C878]"
                        : "border-charcoal-dark text-gray-300 hover:text-white"
                    }`}
                  >
                    From alerts
                  </button>
                </div>
                )}
              </div>
              <div className="p-3 text-sm">
                {homeNeedsMatchRows.length === 0 ? (
                  <p className="text-gray-400">
                    {userInputtedReviewRows.length === 0
                      ? "Everything recorded has its bank line."
                      : homeFilteredIncompleteRows.length === 0
                        ? "No rows match your search or account filter."
                        : "Nothing needs a match. The rest are waiting for the bank."}
                  </p>
                ) : (
                  <div className="space-y-2">
                    {/*
                      A fixed 5.5rem action column (Link or Claim, then ⋮), as
                      wide as Matched's amount column below.
                    */}
                    <ColumnLabels left="Recorded" right="Bank transaction" trailing="w-[5.5rem]" />
                    {homeNeedsMatchRows.map(({ entry, suggestedBank }, index) => {
                      const match = suggestedBank;
                      const tx = match?.bankTransaction;
                      const id = tx ? idForTx(tx) : `no-bank:${entry.id}`;
                      const isTransferCandidate = Boolean(
                        match &&
                          (match.matchType === "transfer" ||
                            match.matchType === "questionable_match_fuzzy" ||
                            match.matchType === "suggested_match") &&
                          Boolean(match.matchedSheetTransfer?.transferRowId),
                      );
                      const busy = (Boolean(match) && processingId === id) || keepBusyEntryId === entry.id;
                      return (
                        <div
                          key={`${entry.id}-${index}`}
                          className="rounded-lg border border-charcoal-dark bg-[#2c2c2c] px-3 py-2"
                        >
                          <div className="grid gap-2 md:gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_5.5rem] items-start">
                            <div className="min-w-0">
                              <p
                                className={`text-sm truncate ${
                                  entry.source === "Expenses" ? "text-green-300" : "text-blue-300"
                                }`}
                              >
                                {entry.title}
                              </p>
                              <p className="text-xs text-gray-400 mt-0.5">{entry.amountDateLine}</p>
                              <p className="text-xs text-gray-400 mt-0.5">
                                {entry.detailLine}
                                {entry.unconfirmed && <UnconfirmedChip transactionId={entry.rowId} className="ml-1.5" />}
                              </p>
                            </div>
                            {/* On a phone the bank side sits under the entry,
                                set in by a rule instead of a label. */}
                            <div className="min-w-0 border-l-2 border-charcoal-dark pl-2 md:border-0 md:pl-0">
                              {tx ? (
                                <>
                                  <BankLineDescription tx={tx} className="text-gray-200 font-medium truncate" />
                                  <p className="text-xs text-gray-400 mt-0.5">
                                    {labelFor(tx.accountName)} • {fmtDate(tx.date)} • {fmtMoney(tx.amount)}
                                  </p>
                                </>
                              ) : entry.pendingAtBank ? (
                                <>
                                  <p className="text-sm text-gray-300 font-medium">Pending at the bank</p>
                                  <p className="text-xs text-gray-500 mt-0.5">
                                    Links itself once it posts — nothing to claim yet.
                                  </p>
                                </>
                              ) : (
                                <p className="text-xs text-gray-500">No bank line found. Use Claim to pick one.</p>
                              )}
                            </div>
                            <div className="shrink-0 flex items-center gap-1 md:justify-self-end">
                              {/* A suggested line is one tap to link; Claim (any
                                  other line) moves into the menu. */}
                              {match ? (
                                <button
                                  type="button"
                                  onClick={() => void handleApprove(match, entry)}
                                  disabled={busy}
                                  className="px-2.5 py-1 rounded-md border border-[#50C878]/40 bg-[#50C878]/10 text-[11px] text-[#50C878] hover:bg-[#50C878]/20 disabled:opacity-50 transition-colors"
                                  aria-label="Link this bank line"
                                  title={
                                    isTransferCandidate
                                      ? "Link this bank line as a leg of the transfer"
                                      : "Link this bank line to the entry"
                                  }
                                >
                                  Link
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => openUserStatementClaimModal(entry)}
                                  className="px-2.5 py-1 rounded-md border border-purple-400/30 text-[11px] text-purple-300 hover:text-purple-200 hover:bg-purple-500/10 hover:border-purple-400/50 transition-colors"
                                  aria-label="Claim statement line"
                                  title="Pick a statement line to link"
                                >
                                  Claim
                                </button>
                              )}
                              <RowActionMenu
                                aria-label="More actions for this entry"
                                busy={busy}
                                actions={[
                                  ...(match
                                    ? [
                                        {
                                          key: "claim",
                                          label: "Pick a different line",
                                          icon: <Search className="w-4 h-4" />,
                                          title: "Choose another statement line to link",
                                          onSelect: () => openUserStatementClaimModal(entry),
                                        },
                                      ]
                                    : []),
                                  {
                                    key: "quick-add",
                                    label: "Quick add to sheet",
                                    icon: <PlusCircle className="w-4 h-4" />,
                                    disabled: !match || Boolean(match.matchedSheetTransfer),
                                    onSelect: () => match && openQuickAdd(match),
                                  },
                                  {
                                    key: "edit",
                                    label: "Edit entry",
                                    icon: <Pencil className="w-4 h-4" />,
                                    disabled: !rowIdFromEntryId(entry.id),
                                    title: "Edit date, amount and category",
                                    onSelect: () => openEditEntryModal(entry),
                                  },
                                  {
                                    key: "dismiss-statement",
                                    label: "Dismiss statement line",
                                    icon: <Ban className="w-4 h-4" />,
                                    disabled: !match,
                                    title: "Dismiss the bank line with a note",
                                    onSelect: () => match && openDismissModal(match),
                                  },
                                  {
                                    key: "keep-entry",
                                    label: "Keep entry without a match",
                                    icon: <BookmarkCheck className="w-4 h-4" />,
                                    disabled: !parseSheetDismissKeyFromEntryId(entry.id),
                                    title:
                                      "Leave this list but stay in the budget — for an entry no single statement line lines up with",
                                    onSelect: () => void handleKeepWithoutMatch(entry),
                                  },
                                  {
                                    key: "delete",
                                    label: "Delete entry",
                                    icon: <Trash2 className="w-4 h-4" />,
                                    tone: "danger" as const,
                                    disabled: !rowIdFromEntryId(entry.id),
                                    title: "Permanently delete this transaction",
                                    onSelect: () => openDeleteEntryModal(entry),
                                  },
                                ]}
                              />
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </section>

            {/* Entries the bank hasn't reported yet: too new for their
                account's latest bank line, or still pending. Folded away by
                default — nothing to do until the bank posts them. */}
            {homeWaitingRows.length > 0 && (
              <section className="rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden min-w-0">
                <button
                  type="button"
                  onClick={() => setWaitingOpen((v) => !v)}
                  aria-expanded={waitingOpen}
                  className="w-full px-4 py-3 bg-[#353535] flex items-center justify-between gap-3 text-left hover:bg-[#3a3a3a] transition-colors"
                >
                  <span className="min-w-0">
                    <span className="block text-white font-semibold">Waiting for the bank</span>
                    <span className="block text-xs text-gray-400 mt-0.5">
                      Newer than the latest bank line on their account, or still pending. They match once the
                      bank posts them.
                    </span>
                  </span>
                  <span className="flex items-center gap-2 shrink-0 text-xs text-gray-300">
                    {homeWaitingRows.length}
                    <ChevronDown
                      className={`w-4 h-4 text-gray-400 transition-transform ${waitingOpen ? "rotate-180" : ""}`}
                      aria-hidden
                    />
                  </span>
                </button>
                {waitingOpen && (
                  <div className="p-3 space-y-1.5 border-t border-charcoal-dark text-sm">
                    {homeWaitingRows.map(({ entry }, index) => (
                      <div
                        key={`${entry.id}-${index}`}
                        className="rounded-lg border border-charcoal-dark bg-[#2c2c2c] px-3 py-1.5 flex items-center gap-2"
                      >
                        <span className="shrink-0 w-[5.5rem] pr-1 text-right text-gray-200 tabular-nums">
                          {fmtMoney(entry.amount)}
                        </span>
                        <div className="min-w-0 flex-1 md:grid md:grid-cols-[minmax(0,1.2fr)_minmax(0,1.1fr)_4.75rem] md:gap-3 md:items-center">
                          <div className="min-w-0 truncate">
                            <span className={entry.source === "Expenses" ? "text-green-300" : "text-blue-300"}>
                              {entry.title}
                            </span>
                            {entry.unconfirmed && <UnconfirmedChip transactionId={entry.rowId} className="ml-1.5" />}
                          </div>
                          <div className="min-w-0 truncate text-xs text-gray-400">
                            <span className="md:hidden">{fmtDate(entry.day)} · </span>
                            {entry.detailLine}
                            {entry.pendingAtBank ? " • pending at the bank" : ""}
                          </div>
                          <div className="hidden md:block text-xs text-gray-400 tabular-nums">{fmtDate(entry.day)}</div>
                        </div>
                        <RowActionMenu
                          aria-label="More actions for this entry"
                          busy={keepBusyEntryId === entry.id}
                          actions={[
                            {
                              key: "claim",
                              label: "Claim a statement line",
                              icon: <Search className="w-4 h-4" />,
                              title: "Pick a statement line to link",
                              onSelect: () => openUserStatementClaimModal(entry),
                            },
                            {
                              key: "edit",
                              label: "Edit entry",
                              icon: <Pencil className="w-4 h-4" />,
                              disabled: !rowIdFromEntryId(entry.id),
                              title: "Edit date, amount and category",
                              onSelect: () => openEditEntryModal(entry),
                            },
                            {
                              key: "keep-entry",
                              label: "Keep entry without a match",
                              icon: <BookmarkCheck className="w-4 h-4" />,
                              disabled: !parseSheetDismissKeyFromEntryId(entry.id),
                              title:
                                "Leave this list but stay in the budget — for an entry no single statement line lines up with",
                              onSelect: () => void handleKeepWithoutMatch(entry),
                            },
                            {
                              key: "delete",
                              label: "Delete entry",
                              icon: <Trash2 className="w-4 h-4" />,
                              tone: "danger" as const,
                              disabled: !rowIdFromEntryId(entry.id),
                              title: "Permanently delete this transaction",
                              onSelect: () => openDeleteEntryModal(entry),
                            },
                          ]}
                        />
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}

            <section className="rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden min-w-0">
              <div className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between gap-3">
                <h2 className="text-white font-semibold">Matched</h2>
                <span className="text-xs text-gray-300">
                  {pagedCountLabel(homeFilteredMatchedGroups.length, homeMatchedVisible)}
                </span>
              </div>
              <div className="p-3 text-sm">
                {allHomeUserLinkedMatchedMatches.length === 0 && !homeHasOlderMatches ? (
                  <p className="text-gray-400">No matches yet.</p>
                ) : homeFilteredMatchedGroups.length === 0 && !homeHasOlderMatches ? (
                  <p className="text-gray-400">No rows match your search or account filter.</p>
                ) : (
                  <div className="space-y-1.5">
                    {homeFilteredMatchedGroups.slice(0, homeMatchedVisible).map((group) => {
                      const match = group.matches[0];
                      const transfer = match.matchedSheetTransfer;
                      const expense = match.matchedSheetExpense;
                      // Money out first: the leg on the account the transfer left.
                      const legs = transfer
                        ? [...group.matches].sort(
                            (a, b) =>
                              Number(a.bankTransaction.accountName !== transfer.transferFrom) -
                              Number(b.bankTransaction.accountName !== transfer.transferFrom),
                          )
                        : group.matches;
                      const multi = legs.length > 1;
                      const expanded = multi && expandedMatchedGroups.has(group.key);
                      const transferStatus = transfer?.transferRowId
                        ? transferClaimStatusByRowId[transfer.transferRowId]
                        : undefined;
                      // A two-legged transfer with only one side linked so far. A
                      // complete one whose other leg is older than the loaded
                      // window just shows the leg it has.
                      const awaitingOtherLeg =
                        legs.length === 1 && transferStatus?.expectedLegs === 2 && !transferStatus.isComplete;
                      const dismissalNote = dismissalNotesById[idForTx(match.bankTransaction)];
                      const tx = legs[0].bankTransaction;
                      // The logged row's account, when it isn't the statement's.
                      const loggedElsewhere =
                        expense?.account && expense.account !== tx.accountName ? labelFor(expense.account) : null;
                      const recorded = dismissalNote ? (
                        <span className="text-amber-200/90">Dismissed: {dismissalNote}</span>
                      ) : expense ? (
                        <>
                          <span className="text-green-300">{expense.description || "—"}</span>
                          <span className="text-xs text-gray-500">
                            {" "}
                            · {expense.expenseType ?? "—"}
                            {loggedElsewhere ? ` · logged to ${loggedElsewhere}` : ""}
                          </span>
                        </>
                      ) : transfer ? (
                        <span className="text-blue-300">
                          {labelFor(transfer.transferFrom) || "—"} → {labelFor(transfer.transferTo) || "—"}
                        </span>
                      ) : (
                        <span className="text-gray-500">Processed</span>
                      );
                      const bank = multi ? (
                        <button
                          type="button"
                          onClick={() => toggleMatchedGroup(group.key)}
                          aria-expanded={expanded}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-charcoal-dark bg-[#252525] text-[11px] text-gray-300 hover:text-white hover:border-gray-500 transition-colors"
                        >
                          {legs.length} bank lines
                          <ChevronDown
                            className={`w-3 h-3 transition-transform ${expanded ? "rotate-180" : ""}`}
                            aria-hidden
                          />
                        </button>
                      ) : (
                        <BankLineDescription tx={tx} className="truncate" />
                      );
                      const amount = expense?.amount ?? transfer?.amount ?? Math.abs(tx.amount);
                      const accounts = [...new Set(legs.map((leg) => labelFor(leg.bankTransaction.accountName)))];
                      return (
                        <HistoryRow
                          key={group.key}
                          first="recorded"
                          recorded={recorded}
                          bank={bank}
                          meta={accounts.join(" · ")}
                          date={fmtDate(tx.date)}
                          amount={fmtMoney(Number(amount))}
                          menu={
                            <RowActionMenu
                              aria-label="More actions for this match"
                              busy={legs.some((leg) => processingId === idForTx(leg.bankTransaction))}
                              actions={legs.map((leg) => ({
                                key: idForTx(leg.bankTransaction),
                                label: multi ? `Disconnect ${labelFor(leg.bankTransaction.accountName)} line` : "Disconnect",
                                icon: <Link2Off className="w-4 h-4" />,
                                title: "Remove this link and reopen this bank line",
                                onSelect: () => void handleDisconnectSheetLink(leg),
                              }))}
                            />
                          }
                          below={
                            expanded || awaitingOtherLeg ? (
                              <div className="mt-1.5 mb-0.5 space-y-1">
                                {expanded &&
                                  legs.map((leg) => (
                                    <div
                                      key={idForTx(leg.bankTransaction)}
                                      className="flex items-center gap-3 border-l-2 border-charcoal-dark pl-2 text-xs text-gray-400"
                                    >
                                      <span className="shrink-0 w-[4.625rem] text-right tabular-nums">
                                        {fmtMoney(leg.bankTransaction.amount)}
                                      </span>
                                      <div className="min-w-0 flex-1 truncate">
                                        <BankLineDescription tx={leg.bankTransaction} className="truncate text-gray-300" />
                                      </div>
                                      <span className="shrink-0">{labelFor(leg.bankTransaction.accountName)}</span>
                                      <span className="shrink-0 tabular-nums">{fmtDate(leg.bankTransaction.date)}</span>
                                      <span className="shrink-0 w-7" aria-hidden />
                                    </div>
                                  ))}
                                {awaitingOtherLeg && (
                                  <p className="text-xs text-gray-500">Other side not matched yet</p>
                                )}
                              </div>
                            ) : undefined
                          }
                        />
                      );
                    })}
                    <SeeMoreButton
                      total={homeFilteredMatchedGroups.length}
                      visible={homeMatchedVisible}
                      onMore={() => setHomeMatchedVisible((v) => v + MATCHED_PAGE_SIZE)}
                      onLoadOlder={
                        homeHasOlderMatches
                          ? () =>
                              void loadOlderMatches(homeOlderScope).then(
                                (ok) => ok && setHomeMatchedVisible((v) => Math.min(v, homeFilteredMatchedGroups.length) + MATCHED_PAGE_SIZE),
                              )
                          : undefined
                      }
                      loadingOlder={loadingOlderMatches}
                    />
                  </div>
                )}
              </div>
            </section>

            {allHomeStatementClosedOnlyMatches.length > 0 && (
              <section className="rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden min-w-0">
                <div className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between gap-3">
                  <h2 className="text-white font-semibold">Closed without a match</h2>
                  <span className="text-xs text-gray-300">
                    {pagedCountLabel(homeFilteredStatementClosedRows.length, homeClosedVisible)}
                  </span>
                </div>
                <div className="p-3 text-sm">
                  {homeFilteredStatementClosedRows.length === 0 ? (
                    <p className="text-gray-400">No rows match your search or account filter.</p>
                  ) : (
                    <div className="space-y-1.5">
                      {homeFilteredStatementClosedRows.slice(0, homeClosedVisible).map((match, index) => {
                        const tx = match.bankTransaction;
                        const rowId = idForTx(tx);
                        const dismissalNote = dismissalNotesById[rowId];
                        return (
                          <HistoryRow
                            key={`closed-${rowId}-${index}`}
                            first="recorded"
                            recorded={
                              dismissalNote ? (
                                <span className="text-amber-200/90">Dismissed: {dismissalNote}</span>
                              ) : (
                                <span className="text-gray-500">Closed on the statement</span>
                              )
                            }
                            bank={<BankLineDescription tx={tx} className="truncate" />}
                            meta={labelFor(tx.accountName)}
                            date={fmtDate(tx.date)}
                            amount={fmtMoney(tx.amount)}
                            menu={
                              <RowActionMenu
                                aria-label="More actions for this bank line"
                                busy={processingId === rowId}
                                actions={[
                                  {
                                    key: "reopen",
                                    label: "Reopen",
                                    icon: <Link2Off className="w-4 h-4" />,
                                    title: "Unmark processed, remove any claim link, reopen for matching",
                                    onSelect: () => void handleDisconnectSheetLink(match),
                                  },
                                ]}
                              />
                            }
                          />
                        );
                      })}
                      <SeeMoreButton
                        total={homeFilteredStatementClosedRows.length}
                        visible={homeClosedVisible}
                        onMore={() => setHomeClosedVisible((v) => v + MATCHED_PAGE_SIZE)}
                        onLoadOlder={
                          homeHasOlderMatches
                            ? () =>
                                void loadOlderMatches(homeOlderScope).then(
                                  (ok) => ok && setHomeClosedVisible((v) => Math.min(v, homeFilteredStatementClosedRows.length) + MATCHED_PAGE_SIZE),
                                )
                            : undefined
                        }
                        loadingOlder={loadingOlderMatches}
                      />
                    </div>
                  )}
                </div>
              </section>
            )}

            <section className="rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden min-w-0">
              <div className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between gap-3">
                <h2 className="text-white font-semibold">Kept without a match</h2>
                <span className="text-xs text-gray-300">{homeFilteredUserDismissedRows.length}</span>
              </div>
              <div className="p-3 text-sm">
                {userDismissedRowKeys.size === 0 ? (
                  <p className="text-gray-400">
                    Nothing kept without a match. Entries kept here still count in the budget.
                  </p>
                ) : homeFilteredUserDismissedRows.length === 0 ? (
                  <p className="text-gray-400">No rows match your search or account filter.</p>
                ) : (
                  <div className="space-y-2">
                    {homeFilteredUserDismissedRows.map((entry, index) => {
                      const note = userDismissalNotesByEntryId[entry.id];
                      // Notes typed into the old "Dismiss this entry" modal still say
                      // something; the keep action's fixed note would only repeat
                      // the section title on every row.
                      const customNote = note && note !== KEPT_WITHOUT_MATCH_NOTE ? note : null;
                      return (
                        <div
                          key={`${entry.id}-${index}`}
                          className="rounded-lg border border-charcoal-dark bg-[#2c2c2c] px-3 py-2 flex items-start justify-between gap-3"
                        >
                          <div className="min-w-0">
                            <p
                              className={`text-sm truncate ${
                                entry.source === "Expenses" ? "text-green-300" : "text-blue-300"
                              }`}
                            >
                              {entry.title}
                            </p>
                            <p className="text-xs text-gray-400 mt-0.5">{entry.amountDateLine}</p>
                            <p className="text-xs text-gray-400 mt-0.5">
                              {entry.detailLine}
                              {entry.unconfirmed && <UnconfirmedChip transactionId={entry.rowId} className="ml-1.5" />}
                            </p>
                            {customNote && (
                              <p className="text-xs text-amber-200/90 mt-0.5 whitespace-pre-wrap break-words">
                                Note: {customNote}
                              </p>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={() => void handleUndoKeep(entry)}
                            disabled={keepBusyEntryId === entry.id}
                            title="Put this entry back in Needs a match"
                            className="shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-charcoal-dark text-[11px] text-gray-300 hover:text-white hover:bg-charcoal transition-colors disabled:opacity-50"
                          >
                            {keepBusyEntryId === entry.id && <Loader2 className="w-3 h-3 animate-spin" />}
                            Undo
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </section>
            </div>

            {/* The right column on a computer. On a phone it is the Balances
                button's sheet instead (it used to sit first, above every list). */}
            <section className="hidden lg:block rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden min-w-0">
              {renderStatementAccounts()}
            </section>
          </div>
        ) : (
          <>
            {/* Nothing to review: one line, and Matched follows right under it
                (it used to be a full card with a "View matched ↓" box). */}
            {activeReviewRows.length === 0 ? (
              <div className="rounded-xl bg-[#252525] border border-charcoal-dark px-4 py-2.5 text-sm flex flex-wrap items-center gap-x-2 gap-y-1">
                <Check className="w-4 h-4 text-accent shrink-0" aria-hidden />
                <span className="text-gray-200">Nothing to review</span>
                {activeUserLinkedMatchedRows.length + activeStatementClosedOnlyRows.length > 0 && (
                  <span className="text-gray-500">
                    · {activeUserLinkedMatchedRows.length + activeStatementClosedOnlyRows.length} reconciled
                  </span>
                )}
                {bulkError && <span className="basis-full text-amber-300 text-xs">{bulkError}</span>}
              </div>
            ) : (
            <section className="rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden">
              <div className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between gap-3">
                <h2 className="text-white font-semibold">To review</h2>
                <span className="text-xs text-gray-300">{activeReviewRows.length}</span>
              </div>
              <div className="p-3 text-sm">
                {activeReviewRows.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2 pb-2 mb-2 border-b border-charcoal-dark">
                    {(() => {
                      // Each chip says how many rows it holds; an empty one is
                      // hidden (All, and whichever is selected, always show).
                      const countFor = (f: BulkFilter) =>
                        activeReviewRows.filter((m) => filterMatchForBulk(m, f)).length;
                      return (["all", "needs_expense", "high_confidence", "suggested", "transfers", "income"] as BulkFilter[])
                        .filter((f) => f === "all" || f === bulkFilter || countFor(f) > 0)
                        .map((f) => (
                      <button
                        key={f}
                        type="button"
                        onClick={() => setBulkFilter(f)}
                        className={`px-2.5 py-1 rounded-full text-[11px] uppercase tracking-wide transition-colors ${
                          bulkFilter === f
                            ? "bg-accent text-white"
                            : "bg-[#252525] border border-charcoal-dark text-gray-400 hover:text-white hover:bg-[#2d2d2d]"
                        }`}
                      >
                        {f === "all"
                          ? "All"
                          : f === "needs_expense"
                            ? "Needs expense"
                            : f === "high_confidence"
                              ? "High confidence"
                              : f === "suggested"
                                ? "Suggested"
                                : f === "transfers"
                                  ? "Transfers"
                                  : "Income / transfers"}{" "}
                        <span className="opacity-70">{countFor(f)}</span>
                      </button>
                        ));
                    })()}
                    <div className="flex-1" />
                    {(() => {
                      const visibleApprovable = activeReviewRows
                        .filter((m) => filterMatchForBulk(m, bulkFilter))
                        .filter((m) => isBulkApprovableMatch(m));
                      if (visibleApprovable.length === 0) return null;
                      const allSelected = visibleApprovable.every((m) =>
                        bulkSelected.has(idForTx(m.bankTransaction)),
                      );
                      const someSelected = visibleApprovable.some((m) =>
                        bulkSelected.has(idForTx(m.bankTransaction)),
                      );
                      return (
                        <label className="inline-flex items-center gap-1.5 text-xs text-gray-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={allSelected}
                            ref={(el) => {
                              if (el) el.indeterminate = !allSelected && someSelected;
                            }}
                            onChange={() => {
                              setBulkSelected((prev) => {
                                const next = new Set(prev);
                                if (allSelected) {
                                  for (const m of visibleApprovable) next.delete(idForTx(m.bankTransaction));
                                } else {
                                  for (const m of visibleApprovable) next.add(idForTx(m.bankTransaction));
                                }
                                return next;
                              });
                            }}
                            className="accent-accent"
                          />
                          Select all visible ({visibleApprovable.length})
                        </label>
                      );
                    })()}
                    {bulkSelected.size > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          const selectedMatches = activeReviewRows.filter(
                            (m) => bulkSelected.has(idForTx(m.bankTransaction)) && isBulkApprovableMatch(m),
                          );
                          void handleBulkApprove(selectedMatches);
                        }}
                        disabled={bulkApproving}
                        className="px-3 py-1.5 rounded-lg bg-accent text-white text-xs font-medium hover:bg-accent-dark disabled:opacity-50 inline-flex items-center gap-2"
                      >
                        {bulkApproving ? (
                          <>
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            Approving {bulkSelected.size}…
                          </>
                        ) : (
                          <>Approve {bulkSelected.size} selected</>
                        )}
                      </button>
                    )}
                  </div>
                )}
                {bulkError && <p className="text-amber-300 text-xs mb-2">{bulkError}</p>}
                  <div className="space-y-2">
                    {/* md:pl-10 clears each tile's bulk-approve checkbox column. */}
                    <ColumnLabels
                      left="Bank transaction"
                      right="Possible match"
                      trailing="w-[5.25rem]"
                      className="md:pl-10"
                    />
                    {activeReviewRows.filter((m) => filterMatchForBulk(m, bulkFilter)).map((match, index) => {
                      const tx = match.bankTransaction;
                      const id = idForTx(tx);
                      const isTransferCandidate =
                        (match.matchType === "transfer" || match.matchType === "questionable_match_fuzzy" || match.matchType === "suggested_match") &&
                        Boolean(match.matchedSheetTransfer?.transferRowId);
                      const canBulk = isBulkApprovableMatch(match);
                      const isChecked = bulkSelected.has(id);
                      // A recorded entry is shown beside it: Link takes it.
                      // (The same tests that pick what the right column shows.)
                      const hasSuggestion =
                        ((match.matchType === "questionable_match_fuzzy" || match.matchType === "suggested_match") &&
                          Boolean(match.matchedSheetExpense)) ||
                        ((match.matchType === "questionable_match_fuzzy" ||
                          match.matchType === "suggested_match" ||
                          match.matchType === "transfer") &&
                          Boolean(match.matchedSheetTransfer));
                      return (
                        <div
                          key={`${id}-${index}`}
                          className="rounded-lg border border-charcoal-dark bg-[#2c2c2c] px-3 py-2"
                        >
                          <div className="flex items-start gap-2">
                            <div className="pt-1.5 shrink-0 w-5 flex justify-center">
                              {canBulk ? (
                                <input
                                  type="checkbox"
                                  checked={isChecked}
                                  onChange={() => {
                                    setBulkSelected((prev) => {
                                      const next = new Set(prev);
                                      if (next.has(id)) next.delete(id);
                                      else next.add(id);
                                      return next;
                                    });
                                  }}
                                  className="accent-accent"
                                  aria-label="Select for bulk approve"
                                />
                              ) : null}
                            </div>
                            <div className="flex-1 min-w-0">
                          <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-start">
                            <div className="min-w-0">
                              <BankLineDescription tx={tx} className="text-gray-200 font-medium truncate" />
                              <p className="text-xs text-gray-400 mt-0.5">
                                {labelFor(tx.accountName)} • {fmtDate(tx.date)} • {fmtMoney(tx.amount)}
                              </p>
                            </div>
                            <div className="min-w-0 border-l-2 border-charcoal-dark pl-2 md:border-0 md:pl-0">
                              {(match.matchType === "questionable_match_fuzzy" || match.matchType === "suggested_match") && match.matchedSheetExpense ? (
                                <>
                                  <p className={`text-sm truncate ${match.matchType === "suggested_match" ? "text-blue-300" : "text-yellow-300"}`}>
                                    {match.matchedSheetExpense.description || "—"}
                                  </p>
                                  <p className="text-xs text-gray-400 mt-0.5">
                                    {(match.matchedSheetExpense.expenseType ?? "—")} •{" "}
                                    {fmtDate(match.matchedSheetExpense.timestamp ?? match.matchedSheetExpense.date)} •{" "}
                                    {fmtMoney(match.matchedSheetExpense.amount)}
                                    {match.matchedSheetExpense.account
                                      ? ` • ${labelFor(match.matchedSheetExpense.account)}`
                                      : ""}
                                  </p>
                                  {match.matchType === "suggested_match" && (
                                    <p className="text-[11px] text-blue-400/70 mt-0.5">
                                      {match.accountMismatch
                                        ? "Account mismatch"
                                        : "Suggested — approve to confirm"}
                                    </p>
                                  )}
                                </>
                              ) : (match.matchType === "questionable_match_fuzzy" ||
                                  match.matchType === "suggested_match" ||
                                  match.matchType === "transfer") &&
                                match.matchedSheetTransfer ? (
                                <>
                                  <p
                                    className={`text-sm truncate ${
                                      match.matchType === "questionable_match_fuzzy" ? "text-yellow-300" : "text-blue-300"
                                    }`}
                                  >
                                    {labelFor(match.matchedSheetTransfer.transferFrom) || "—"} →{" "}
                                    {labelFor(match.matchedSheetTransfer.transferTo) || "—"}
                                  </p>
                                  <p className="text-xs text-gray-400 mt-0.5">
                                    Transfer •{" "}
                                    {fmtDate(
                                      match.matchedSheetTransfer.timestamp ??
                                        match.matchedSheetTransfer.date,
                                    )}{" "}
                                    • {fmtMoney(match.matchedSheetTransfer.amount)}
                                  </p>
                                  {match.matchType === "suggested_match" && (
                                    <p className="text-[11px] text-blue-400/70 mt-0.5">
                                      Suggested — approve to confirm
                                    </p>
                                  )}
                                </>
                              ) : match.unmatchedCategory === "income" ? (
                                <p className="text-xs text-emerald-400/80">Income / deposit — no expense needed</p>
                              ) : match.unmatchedCategory === "internal_transfer" ? (
                                <p className="text-xs text-sky-400/80">Internal transfer — log in Transfers</p>
                              ) : (
                                renderNoCandidate(match)
                              )}
                            </div>
                            <div className="shrink-0 flex items-center gap-1">
                              {/* A suggested entry is one tap to link; Claim (pick
                                  entries yourself) moves into the menu. */}
                              {hasSuggestion ? (
                                <button
                                  type="button"
                                  onClick={() => void handleApprove(match)}
                                  disabled={processingId === id}
                                  className="px-2.5 py-1 rounded-md border border-[#50C878]/40 bg-[#50C878]/10 text-[11px] text-[#50C878] hover:bg-[#50C878]/20 disabled:opacity-50 transition-colors"
                                  aria-label="Link the suggested entry"
                                  title={
                                    isTransferCandidate
                                      ? "Link this bank line as a leg of the transfer"
                                      : "Link this bank line to the suggested entry"
                                  }
                                >
                                  Link
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => openSplitModal(match)}
                                  disabled={Boolean(match.matchedSheetTransfer)}
                                  className="px-2.5 py-1 rounded-md border border-purple-400/30 text-[11px] text-purple-300 hover:text-purple-200 hover:bg-purple-500/10 hover:border-purple-400/50 disabled:opacity-40 disabled:pointer-events-none transition-colors"
                                  aria-label="Claim existing rows"
                                  title="Claim existing unmatched sheet rows"
                                >
                                  Claim
                                </button>
                              )}
                              <RowActionMenu
                                aria-label="More actions for this statement line"
                                busy={processingId === id}
                                actions={[
                                  hasSuggestion
                                    ? {
                                        key: "claim",
                                        label: "Claim other entries",
                                        icon: <Search className="w-4 h-4" />,
                                        disabled: Boolean(match.matchedSheetTransfer),
                                        title: "Pick the recorded entries yourself (one or several)",
                                        onSelect: () => openSplitModal(match),
                                      }
                                    : {
                                        key: "approve",
                                        label: "Approve match",
                                        icon: <Check className="w-4 h-4" />,
                                        tone: "positive" as const,
                                        title: "Approve and mark processed",
                                        onSelect: () => handleApprove(match),
                                      },
                                  {
                                    key: "quick-add",
                                    label: "Quick add to sheet",
                                    icon: <PlusCircle className="w-4 h-4" />,
                                    disabled: Boolean(match.matchedSheetTransfer),
                                    onSelect: () => openQuickAdd(match),
                                  },
                                  {
                                    key: "dismiss",
                                    label: "Dismiss with note",
                                    icon: <X className="w-4 h-4" />,
                                    tone: "danger",
                                    onSelect: () => openDismissModal(match),
                                  },
                                ]}
                              />
                            </div>
                          </div>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
              </div>
            </section>
            )}

            <section ref={matchedSectionRef} className="rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden">
              <div className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between gap-3">
                <h2 className="text-white font-semibold">Matched</h2>
                <span className="text-xs text-gray-300">
                  {pagedCountLabel(activeUserLinkedMatchedRows.length, accountMatchedVisible)}
                </span>
              </div>
              <div className="p-3 text-sm">
                {activeUserLinkedMatchedRows.length === 0 && !accountHasOlderMatches ? (
                  <p className="text-gray-400">No rows linked to an expense or transfer for this account yet.</p>
                ) : (
                  <div className="space-y-1.5">
                    {activeUserLinkedMatchedRows.slice(0, accountMatchedVisible).map((match, index) => {
                      const tx = match.bankTransaction;
                      const rowId = idForTx(tx);
                      const dismissalNote = dismissalNotesById[rowId];
                      const expense = match.matchedSheetExpense;
                      const transfer = match.matchedSheetTransfer;
                      // Worth saying even inside an account: the logged row's
                      // account can disagree with the statement it matched.
                      const loggedElsewhere =
                        expense?.account && expense.account !== tx.accountName ? labelFor(expense.account) : null;
                      const recorded = dismissalNote ? (
                        <span className="text-amber-200/90">Dismissed: {dismissalNote}</span>
                      ) : expense ? (
                        <span className="text-green-300">{expense.description || "—"}</span>
                      ) : transfer ? (
                        <span className="text-blue-300">
                          {labelFor(transfer.transferFrom) || "—"} → {labelFor(transfer.transferTo) || "—"}
                        </span>
                      ) : (
                        <span className="text-gray-500">Processed</span>
                      );
                      const meta = expense
                        ? `${expense.expenseType ?? "—"}${loggedElsewhere ? ` · logged to ${loggedElsewhere}` : ""}`
                        : transfer
                          ? "Transfer"
                          : "";
                      return (
                        <HistoryRow
                          key={`${rowId}-${index}`}
                          first="bank"
                          bank={<BankLineDescription tx={tx} className="truncate text-gray-200" />}
                          recorded={recorded}
                          meta={meta}
                          date={fmtDate(tx.date)}
                          amount={fmtMoney(tx.amount)}
                          menu={
                            <RowActionMenu
                              aria-label="More actions for this match"
                              busy={processingId === rowId}
                              actions={[
                                {
                                  key: "disconnect",
                                  label: "Disconnect",
                                  icon: <Link2Off className="w-4 h-4" />,
                                  title: "Remove the link and reopen this bank line",
                                  onSelect: () => void handleDisconnectSheetLink(match),
                                },
                              ]}
                            />
                          }
                        />
                      );
                    })}
                    <SeeMoreButton
                      total={activeUserLinkedMatchedRows.length}
                      visible={accountMatchedVisible}
                      onMore={() => setAccountMatchedVisible((v) => v + MATCHED_PAGE_SIZE)}
                      onLoadOlder={
                        accountHasOlderMatches
                          ? () =>
                              void loadOlderMatches(activeTab).then(
                                (ok) => ok && setAccountMatchedVisible((v) => Math.min(v, activeUserLinkedMatchedRows.length) + MATCHED_PAGE_SIZE),
                              )
                          : undefined
                      }
                      loadingOlder={loadingOlderMatches}
                    />
                  </div>
                )}
              </div>
            </section>

            {activeStatementClosedOnlyRows.length > 0 && (
              <section className="rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden">
                <div className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between gap-3">
                  <h2 className="text-white font-semibold">Closed without a match</h2>
                  <span className="text-xs text-gray-300">
                    {pagedCountLabel(activeStatementClosedOnlyRows.length, accountClosedVisible)}
                  </span>
                </div>
                <div className="p-3 text-sm">
                  <div className="space-y-1.5">
                    {activeStatementClosedOnlyRows.slice(0, accountClosedVisible).map((match, index) => {
                      const tx = match.bankTransaction;
                      const rowId = idForTx(tx);
                      const dismissalNote = dismissalNotesById[rowId];
                      return (
                        <HistoryRow
                          key={`acct-closed-${rowId}-${index}`}
                          first="bank"
                          bank={<BankLineDescription tx={tx} className="truncate text-gray-200" />}
                          recorded={
                            dismissalNote ? (
                              <span className="text-amber-200/90">Dismissed: {dismissalNote}</span>
                            ) : (
                              <span className="text-gray-500">Closed on the statement</span>
                            )
                          }
                          meta=""
                          date={fmtDate(tx.date)}
                          amount={fmtMoney(tx.amount)}
                          menu={
                            <RowActionMenu
                              aria-label="More actions for this bank line"
                              busy={processingId === rowId}
                              actions={[
                                {
                                  key: "reopen",
                                  label: "Reopen",
                                  icon: <Link2Off className="w-4 h-4" />,
                                  title: "Unmark processed, remove any claim link, reopen for matching",
                                  onSelect: () => void handleDisconnectSheetLink(match),
                                },
                              ]}
                            />
                          }
                        />
                      );
                    })}
                    <SeeMoreButton
                      total={activeStatementClosedOnlyRows.length}
                      visible={accountClosedVisible}
                      onMore={() => setAccountClosedVisible((v) => v + MATCHED_PAGE_SIZE)}
                      onLoadOlder={
                        accountHasOlderMatches
                          ? () =>
                              void loadOlderMatches(activeTab).then(
                                (ok) => ok && setAccountClosedVisible((v) => Math.min(v, activeStatementClosedOnlyRows.length) + MATCHED_PAGE_SIZE),
                              )
                          : undefined
                      }
                      loadingOlder={loadingOlderMatches}
                    />
                  </div>
                </div>
              </section>
            )}
          </>
        )}
      </div>

      {memoryModal.open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50"
          {...backdropDismissProps(closeMemoryModal)}
          role="dialog"
          aria-modal="true"
          aria-labelledby="memory-modal-title"
        >
          <div
            className="w-full max-w-2xl max-h-[85vh] flex flex-col rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={handleModalEnterKey}
          >
            <div {...modalDragHandleProps()} className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between">
              <div>
                <h2 id="memory-modal-title" className="text-white font-semibold">
                  Merchant Memory
                  {memoryModal.account ? ` — ${labelFor(memoryModal.account)}` : " — All accounts"}
                </h2>
                <p className="text-xs text-gray-400 mt-0.5">
                  Patterns the system remembers. Auto-claim fires after 2+ confirmations.
                </p>
              </div>
              <button
                type="button"
                onClick={closeMemoryModal}
                className="p-1 rounded-md text-gray-400 hover:text-white hover:bg-charcoal transition-colors"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-3">
              {memoryModal.error && (
                <p className="text-red-300 text-sm mb-3">{memoryModal.error}</p>
              )}
              {memoryModal.loading ? (
                <div className="flex items-center justify-center py-12">
                  <Loader2 className="w-5 h-5 animate-spin text-accent" />
                  <span className="ml-2 text-gray-400 text-sm">Loading memory…</span>
                </div>
              ) : memoryModal.entries.length === 0 ? (
                <p className="text-gray-400 text-sm text-center py-8">
                  {memoryModal.account
                    ? `No remembered patterns for ${labelFor(memoryModal.account)} yet.`
                    : "No remembered patterns yet."}{" "}
                  The system will start learning after you claim recurring transactions.
                </p>
              ) : (
                <div className="space-y-2">
                  {memoryModal.entries.map((entry) => {
                    const key = `${entry.fingerprint}|${entry.bankAccountName}`;
                    const isAutoClaiming = entry.confirmedCount >= 2;
                    const isForgetting = memoryModal.forgettingKey === key;
                    return (
                      <div
                        key={key}
                        className="rounded-lg border border-charcoal-dark bg-[#2c2c2c] px-3 py-2"
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              {/* bank_account_name holds an account id — never render it raw. */}
                              {!memoryModal.account && (
                                <span className="text-[11px] uppercase tracking-wide text-gray-500">
                                  {labelFor(entry.bankAccountName)}
                                </span>
                              )}
                              <span
                                className={`text-[10px] uppercase tracking-wide font-semibold ${
                                  isAutoClaiming ? "text-accent" : "text-gray-500"
                                }`}
                              >
                                {entry.confirmedCount}× confirmed
                                {isAutoClaiming ? " • auto-claims" : " • not yet auto"}
                              </span>
                            </div>
                            <p className="text-xs text-gray-300 mt-1 font-mono break-words">{entry.fingerprint}</p>
                            {entry.sheetCategory && (
                              <p className="text-xs text-gray-500 mt-0.5">Category: {entry.sheetCategory}</p>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={() => handleForgetMemoryEntry(entry)}
                            disabled={isForgetting}
                            className="px-2.5 py-1 rounded-md border border-red-500/40 bg-[#252525] text-red-300 text-xs hover:text-red-200 hover:bg-red-500/10 transition-colors disabled:opacity-40 inline-flex items-center gap-1.5 shrink-0"
                          >
                            {isForgetting ? (
                              <>
                                <Loader2 className="w-3 h-3 animate-spin" />
                                Forgetting…
                              </>
                            ) : (
                              <>Forget</>
                            )}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            <div className="px-4 py-3 bg-[#353535] border-t border-charcoal-dark flex items-center justify-end">
              <button
                type="button"
                onClick={closeMemoryModal}
                className="px-3 py-1.5 rounded-lg bg-accent text-white text-xs hover:bg-accent/80 transition-colors"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {activityModal.open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50"
          {...backdropDismissProps(closeActivityModal)}
          role="dialog"
          aria-modal="true"
          aria-labelledby="activity-modal-title"
        >
          <div
            className="w-full max-w-3xl max-h-[85vh] flex flex-col rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={handleModalEnterKey}
          >
            <div {...modalDragHandleProps()} className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between">
              <div>
                <h2 id="activity-modal-title" className="text-white font-semibold">
                  Reconciliation Activity
                  {activityModal.account ? ` — ${labelFor(activityModal.account)}` : " — All accounts"}
                </h2>
                <p className="text-xs text-gray-400 mt-0.5">
                  Showing actions since {activityModal.since}. Click Undo to reverse a single action.
                </p>
              </div>
              <button
                type="button"
                onClick={closeActivityModal}
                className="p-1 rounded-md text-gray-400 hover:text-white hover:bg-charcoal transition-colors"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-3">
              {activityModal.error && (
                <p className="text-red-300 text-sm mb-3">{activityModal.error}</p>
              )}
              {activityModal.loading ? (
                <div className="flex items-center justify-center py-12">
                  <Loader2 className="w-5 h-5 animate-spin text-accent" />
                  <span className="ml-2 text-gray-400 text-sm">Loading activity…</span>
                </div>
              ) : activityModal.entries.length === 0 ? (
                <p className="text-gray-400 text-sm text-center py-8">No activity in this window.</p>
              ) : (
                <div className="space-y-2">
                  {activityModal.entries.map((entry) => {
                    const isReverted = !!entry.revertedAt;
                    const isUndoing = activityModal.undoingId === entry.id;
                    const occurred = new Date(entry.occurredAt);
                    const occurredLabel = Number.isNaN(occurred.getTime())
                      ? entry.occurredAt
                      : occurred.toLocaleString();
                    return (
                      <div
                        key={entry.id}
                        className={`rounded-lg border px-3 py-2 ${
                          isReverted
                            ? "border-charcoal-dark bg-[#2a2a2a] opacity-60"
                            : "border-charcoal-dark bg-[#2c2c2c]"
                        }`}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-[11px] uppercase tracking-wide text-accent font-semibold">
                                {entry.actionType}
                              </span>
                              <span className="text-[10px] uppercase tracking-wide text-gray-500">
                                {entry.actor}
                              </span>
                              {isReverted && (
                                <span className="text-[10px] uppercase tracking-wide text-amber-300/80">
                                  reverted
                                </span>
                              )}
                            </div>
                            <p className="text-xs text-gray-400 mt-0.5">{occurredLabel}</p>
                            <pre className="text-[11px] text-gray-300 mt-1 whitespace-pre-wrap break-words font-mono">
                              {summarizeActivityPayload(entry.actionType, entry.payload, labelFor)}
                            </pre>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleUndoActivity(entry)}
                            disabled={isReverted || isUndoing}
                            className="px-2.5 py-1 rounded-md border border-charcoal-dark bg-[#252525] text-gray-200 text-xs hover:text-white hover:bg-[#2d2d2d] transition-colors disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-1.5 shrink-0"
                          >
                            {isUndoing ? (
                              <>
                                <Loader2 className="w-3 h-3 animate-spin" />
                                Undoing…
                              </>
                            ) : (
                              <>Undo</>
                            )}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            <div className="px-4 py-3 bg-[#353535] border-t border-charcoal-dark flex items-center justify-between gap-3">
              <button
                type="button"
                onClick={loadOlderActivity}
                disabled={activityModal.loading}
                className="px-3 py-1.5 rounded-lg bg-[#252525] border border-charcoal-dark text-gray-200 text-xs hover:text-white hover:bg-[#2d2d2d] transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                Load older activity
              </button>
              <button
                type="button"
                onClick={closeActivityModal}
                className="px-3 py-1.5 rounded-lg bg-accent text-white text-xs hover:bg-accent/80 transition-colors"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {quickAdd.open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50"
          {...backdropDismissProps(closeQuickAdd)}
          role="dialog"
          aria-modal="true"
          aria-labelledby="quick-add-title"
        >
          <div
            className="w-full max-w-md rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={handleModalEnterKey}
          >
            <div {...modalDragHandleProps()} className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between">
              <h2 id="quick-add-title" className="text-white font-semibold">Quick Add Transaction</h2>
              <button
                type="button"
                onClick={closeQuickAdd}
                className="p-1 rounded-md text-gray-400 hover:text-white hover:bg-charcoal transition-colors"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 space-y-3">
              <div>
                <label className="block text-xs text-gray-400 mb-1">Expense Type</label>
                <GlassDropdown
                  aria-label="Expense type"
                  value={quickAdd.expenseType}
                  onChange={(expenseType) => setQuickAdd((prev) => ({ ...prev, expenseType }))}
                  options={typeOptions.map((opt) => ({ value: opt, label: opt }))}
                />
              </div>
              <div>
                <label className="block text-xs text-gray-400 mb-1">Amount</label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={quickAdd.amount}
                  onChange={(e) => setQuickAdd((prev) => ({ ...prev, amount: e.target.value }))}
                  className="w-full px-3 py-2 rounded-lg bg-charcoal border border-charcoal-dark text-gray-200 text-sm focus:border-accent focus:ring-1 focus:ring-accent outline-none"
                />
              </div>
              <div>
                <label className="block text-xs text-gray-400 mb-1">Description</label>
                <input
                  type="text"
                  value={quickAdd.description}
                  onChange={(e) => setQuickAdd((prev) => ({ ...prev, description: e.target.value }))}
                  className="w-full px-3 py-2 rounded-lg bg-charcoal border border-charcoal-dark text-gray-200 text-sm focus:border-accent focus:ring-1 focus:ring-accent outline-none"
                />
              </div>
              {quickAdd.error && <p className="text-xs text-red-400">{quickAdd.error}</p>}
            </div>
            <div className="px-4 py-3 border-t border-charcoal-dark flex justify-end gap-2">
              <button
                type="button"
                onClick={closeQuickAdd}
                className="px-3 py-1.5 rounded-lg text-sm text-gray-400 hover:text-white transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleQuickAddSubmit}
                data-modal-submit
                disabled={quickAdd.submitting}
                className="px-3 py-1.5 rounded-lg text-sm bg-accent text-white hover:bg-accent-dark transition-colors disabled:opacity-60 inline-flex items-center gap-1.5"
              >
                {quickAdd.submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Save
              </button>
            </div>
          </div>
        </div>
      )}
      {dismissModal.open && dismissModal.match && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50"
          {...backdropDismissProps(closeDismissModal)}
          role="dialog"
          aria-modal="true"
          aria-labelledby="dismiss-statement-title"
        >
          <div
            className="w-full max-w-md rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={handleModalEnterKey}
          >
            <div {...modalDragHandleProps()} className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between">
              <h2 id="dismiss-statement-title" className="text-white font-semibold">
                Dismiss statement line
              </h2>
              <button
                type="button"
                onClick={closeDismissModal}
                className="p-1 rounded-md text-gray-400 hover:text-white hover:bg-charcoal transition-colors"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 space-y-3">
              <div className="rounded-md border border-charcoal-dark bg-charcoal px-3 py-2 text-sm text-gray-300">
                <p className="text-[11px] uppercase tracking-wide text-gray-500 mb-1">Bank</p>
                <BankLineDescription tx={dismissModal.match.bankTransaction} className="text-gray-100 truncate" />
                <p className="text-xs text-gray-400 mt-0.5">
                  {labelFor(dismissModal.match.bankTransaction.accountName)} •{" "}
                  {fmtDate(dismissModal.match.bankTransaction.date)} •{" "}
                  {fmtMoney(dismissModal.match.bankTransaction.amount)}
                </p>
              </div>
              <div>
                <label className="block text-xs text-gray-400 mb-1">Note (saved to Neon)</label>
                <textarea
                  value={dismissModal.note}
                  onChange={(e) =>
                    setDismissModal((prev) => ({ ...prev, note: e.target.value, error: "" }))
                  }
                  rows={4}
                  placeholder="e.g. Paid for group dinner; reimbursed on Venmo."
                  className="w-full px-3 py-2 rounded-lg bg-charcoal border border-charcoal-dark text-gray-200 text-sm focus:border-accent focus:ring-1 focus:ring-accent outline-none resize-y min-h-[96px]"
                />
              </div>
              {dismissModal.error && <p className="text-xs text-red-400">{dismissModal.error}</p>}
            </div>
            <div className="px-4 py-3 border-t border-charcoal-dark flex justify-end gap-2">
              <button
                type="button"
                onClick={closeDismissModal}
                className="px-3 py-1.5 rounded-lg text-sm text-gray-400 hover:text-white transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleDismissSubmit()}
                data-modal-submit
                disabled={dismissModal.submitting}
                className="px-3 py-1.5 rounded-lg text-sm bg-amber-700/90 text-white hover:bg-amber-700 transition-colors disabled:opacity-60 inline-flex items-center gap-1.5"
              >
                {dismissModal.submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Save dismissal
              </button>
            </div>
          </div>
        </div>
      )}
      {resetReconcileModal.open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50"
          {...backdropDismissProps(closeResetReconcileModal)}
          role="dialog"
          aria-modal="true"
          aria-labelledby="reset-reconcile-title"
        >
          <div
            className="w-full max-w-md rounded-xl bg-[#252525] border border-red-500/30 overflow-hidden"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={handleModalEnterKey}
          >
            <div {...modalDragHandleProps()} className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between">
              <h2 id="reset-reconcile-title" className="text-white font-semibold">
                Clear all reconciliation data
              </h2>
              <button
                type="button"
                onClick={closeResetReconcileModal}
                className="p-1 rounded-md text-gray-400 hover:text-white hover:bg-charcoal transition-colors"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 space-y-3 text-sm text-gray-300">
              <p>
                This removes <span className="text-gray-200">statement match data</span> from this
                browser, and deletes in Neon: processed hashes, claim links, transfer claims,
                dismissal notes (statement lines and recorded entries), and uploaded-file history.
                Your Google Sheet expenses are not changed. Statement ending balances (anchors) are
                kept.
              </p>
              <p className="text-xs text-gray-500">
                Type{" "}
                <code className="text-amber-200/90">{RECONCILIATION_RESET_CONFIRM}</code> to confirm.
              </p>
              <input
                type="text"
                value={resetReconcileModal.confirmText}
                onChange={(e) =>
                  setResetReconcileModal((prev) => ({
                    ...prev,
                    confirmText: e.target.value,
                    error: "",
                  }))
                }
                autoComplete="off"
                className="w-full px-3 py-2 rounded-lg bg-charcoal border border-charcoal-dark text-gray-200 text-sm focus:border-red-500/50 focus:ring-1 focus:ring-red-500/30 outline-none font-mono"
                placeholder={RECONCILIATION_RESET_CONFIRM}
              />
              {resetReconcileModal.error && (
                <p className="text-xs text-red-400">{resetReconcileModal.error}</p>
              )}
            </div>
            <div className="px-4 py-3 border-t border-charcoal-dark flex justify-end gap-2">
              <button
                type="button"
                onClick={closeResetReconcileModal}
                className="px-3 py-1.5 rounded-lg text-sm text-gray-400 hover:text-white transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleFullReconcileReset()}
                disabled={resetReconcileModal.submitting}
                className="px-3 py-1.5 rounded-lg text-sm bg-red-600 text-white hover:bg-red-500 transition-colors disabled:opacity-60 inline-flex items-center gap-1.5"
              >
                {resetReconcileModal.submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Clear everything
              </button>
            </div>
          </div>
        </div>
      )}
      {splitModal.open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50"
          {...backdropDismissProps(closeSplitModal)}
          role="dialog"
          aria-modal="true"
          aria-labelledby="claim-existing-title"
        >
          <div
            className="w-full max-w-3xl rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={handleModalEnterKey}
          >
            <div {...modalDragHandleProps()} className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between">
              <h2 id="claim-existing-title" className="text-white font-semibold">
                Claim Existing Sheet Rows
              </h2>
              <button
                type="button"
                onClick={closeSplitModal}
                className="p-1 rounded-md text-gray-400 hover:text-white hover:bg-charcoal transition-colors"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 space-y-3">
              {splitTargetTransaction && (
                <div className="rounded-md border border-charcoal-dark bg-charcoal px-3 py-2 text-sm text-gray-300">
                  <p className="text-[11px] uppercase tracking-wide text-gray-500 mb-1">Selected Transaction</p>
                  <BankLineDescription tx={splitTargetTransaction} className="text-gray-100 truncate" />
                  <p className="text-xs text-gray-400 mt-0.5">
                    {labelFor(splitTargetTransaction.accountName)} • {fmtDate(splitTargetTransaction.date)} •{" "}
                    {fmtMoney(splitTargetTransaction.amount)}
                  </p>
                </div>
              )}
              <div className="rounded-md border border-charcoal-dark bg-charcoal px-3 py-2 text-sm text-gray-300">
                Target: <span className="text-white">{fmtMoney(splitTargetAmount)}</span>
                <span className="text-gray-500"> • </span>
                Entered: <span className="text-white">{fmtMoney(splitEnteredAmount)}</span>
                <span className="text-gray-500"> • </span>
                Remaining:{" "}
                <span
                  className={
                    toCents(splitRemainingAmount) === 0
                      ? "text-green-300"
                      : splitRemainingAmount > 0
                        ? "text-yellow-300"
                        : "text-red-300"
                  }
                >
                  {fmtMoney(splitRemainingAmount)}
                </span>
              </div>


              <div>
                <label className="block text-xs text-gray-400 mb-1">Search rows</label>
                <input
                  type="search"
                  value={splitSearchQuery}
                  onChange={(e) => setSplitSearchQuery(e.target.value)}
                  placeholder="Search expenses or transfers (type, description, amount, row ID, date)"
                  className="w-full px-3 py-2 rounded-lg bg-charcoal border border-charcoal-dark text-gray-200 text-sm focus:border-accent focus:ring-1 focus:ring-accent outline-none"
                />
              </div>

              <div className="max-h-[50vh] overflow-auto rounded-md border border-charcoal-dark bg-charcoal">
                {filteredSplitCandidates.length === 0 ? (
                  <p className="px-3 py-2 text-sm text-gray-400">
                    {splitSearchQuery.trim()
                      ? "No rows match your search."
                      : "No unclaimed sheet rows are available. Expense rows need a Row ID; transfer rows need a Transfer Row ID."}
                  </p>
                ) : (
                  <div className="divide-y divide-charcoal-dark">
                    {filteredSplitCandidates.map((row) => {
                      const selected = splitModal.selectedKeys.includes(row.key);
                      return (
                        <label
                          key={row.key}
                          className="flex items-start gap-3 px-3 py-2 cursor-pointer hover:bg-[#2d2d2d]"
                        >
                          <input
                            type="checkbox"
                            checked={selected}
                            onChange={() => handleToggleSplitClaim(row.key)}
                            disabled={splitModal.submitting}
                            className="mt-1"
                          />
                          <div className="min-w-0">
                            <p className="text-[10px] uppercase tracking-wide text-gray-500 mb-0.5">
                              {row.sheetName}
                            </p>
                            <p className="text-sm text-gray-200 truncate">
                              {row.expenseType || "—"} • {describeSplitCandidate(row) || "—"}
                            </p>
                            <p className="text-xs text-gray-400 mt-0.5">
                              {fmtMoney(row.amount)}
                              {row.timestamp ? ` • ${fmtDate(row.timestamp)}` : ""}
                              {row.account ? ` • ${labelFor(row.account)}` : ""}
                            </p>
                            <p className="text-[11px] text-gray-500 mt-0.5">
                              {row.sheetName === "Transfers" ? "Transfer Row ID" : "Row ID"}: {row.rowId}
                            </p>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>

              {splitModal.error && <p className="text-xs text-red-400">{splitModal.error}</p>}
            </div>
            <div className="px-4 py-3 border-t border-charcoal-dark flex justify-end gap-2">
              <button
                type="button"
                onClick={closeSplitModal}
                className="px-3 py-1.5 rounded-lg text-sm text-gray-400 hover:text-white transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSplitSaveClick}
                data-modal-submit
                disabled={splitModal.submitting}
                className="px-3 py-1.5 rounded-lg text-sm bg-accent text-white hover:bg-accent-dark transition-colors disabled:opacity-60 inline-flex items-center gap-1.5"
              >
                {splitModal.submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Claim Rows
              </button>
            </div>
          </div>
        </div>
      )}
      {userStatementClaimModal.open && userStatementClaimModal.entry && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50"
          {...backdropDismissProps(closeUserStatementClaimModal)}
          role="dialog"
          aria-modal="true"
          aria-labelledby="user-statement-claim-title"
        >
          <div
            className="w-full max-w-3xl rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden max-h-[90vh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={handleModalEnterKey}
          >
            <div {...modalDragHandleProps()} className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between shrink-0">
              <h2 id="user-statement-claim-title" className="text-white font-semibold">
                Link to statement transaction
              </h2>
              <button
                type="button"
                onClick={closeUserStatementClaimModal}
                className="p-1 rounded-md text-gray-400 hover:text-white hover:bg-charcoal transition-colors"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 space-y-3 overflow-y-auto flex-1 min-h-0">
              <div className="rounded-md border border-charcoal-dark bg-charcoal px-3 py-2 text-sm text-gray-300">
                <p className="text-[11px] uppercase tracking-wide text-gray-500 mb-1">Recorded</p>
                <p className="text-gray-100 truncate">{userStatementClaimModal.entry.title}</p>
                <p className="text-xs text-gray-400 mt-0.5">
                  {userStatementClaimModal.entry.source} • {userStatementClaimModal.entry.subtitle}
                </p>
              </div>
              {userStatementClaimModal.legStage === 2 ? (
                <div className="rounded-md border border-accent/40 bg-accent/10 px-3 py-2">
                  <p className="text-[11px] uppercase tracking-wide text-accent mb-1">
                    Leg 1 linked — now pick the other side
                  </p>
                  {userStatementClaimModal.firstLegLabel && (
                    <p className="text-xs text-gray-300">{userStatementClaimModal.firstLegLabel}</p>
                  )}
                  <p className="text-xs text-gray-400 mt-1">
                    Only the opposite side of this transfer is listed. You can close this and finish
                    the second leg later — the transfer stays in review until both are linked.
                  </p>
                </div>
              ) : (
                <p className="text-xs text-gray-400">
                  Lists unprocessed statement lines (all accounts when Account is All) whose amount matches this
                  entry. Search and account filter narrow the list.
                </p>
              )}
              <div className="flex flex-col sm:flex-row gap-3 sm:items-end">
                <div className="flex-1 min-w-0">
                  <label className="block text-xs text-gray-400 mb-1">Search statement lines</label>
                  <input
                    type="search"
                    value={userStatementClaimModal.searchQuery}
                    onChange={(e) =>
                      setUserStatementClaimModal((prev) => ({
                        ...prev,
                        searchQuery: e.target.value,
                        error: "",
                      }))
                    }
                    placeholder="Description, date, account…"
                    className="w-full px-3 py-2 rounded-lg bg-charcoal border border-charcoal-dark text-gray-200 text-sm focus:border-accent focus:ring-1 focus:ring-accent outline-none"
                  />
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <Filter className="w-4 h-4 text-gray-500" aria-hidden />
                  <label htmlFor="user-claim-account-filter" className="text-xs text-gray-400 whitespace-nowrap">
                    Account
                  </label>
                  <GlassDropdown
                    id="user-claim-account-filter"
                    value={userStatementClaimModal.accountFilter}
                    onChange={(v) =>
                      setUserStatementClaimModal((prev) => ({
                        ...prev,
                        accountFilter: v as AccountOption | typeof ALL_ACCOUNTS_OPTION,
                        error: "",
                      }))
                    }
                    options={accountDropdownOptions}
                    className="min-w-[10rem]"
                    aria-label="Filter statement lines by account"
                  />
                </div>
              </div>
              <div className="max-h-[40vh] overflow-auto rounded-md border border-charcoal-dark bg-charcoal">
                {userClaimFilteredStatementLines.length === 0 ? (
                  <p className="px-3 py-2 text-sm text-gray-400">
                    No matching statement lines. Upload CSVs or adjust search / account filter.
                  </p>
                ) : (
                  <div className="divide-y divide-charcoal-dark">
                    {userClaimFilteredStatementLines.map((m, idx) => {
                      const tid = idForTx(m.bankTransaction);
                      const selected = userStatementClaimModal.selectedBankRowId === tid;
                      return (
                        <label
                          key={`${tid}-${idx}`}
                          className="flex items-start gap-3 px-3 py-2 cursor-pointer hover:bg-[#2d2d2d]"
                        >
                          <input
                            type="radio"
                            name="user-statement-pick"
                            checked={selected}
                            onChange={() =>
                              setUserStatementClaimModal((prev) => ({
                                ...prev,
                                selectedBankRowId: tid,
                                error: "",
                              }))
                            }
                            disabled={userStatementClaimModal.submitting}
                            className="mt-1"
                          />
                          <div className="min-w-0">
                            <p className="text-[10px] uppercase tracking-wide text-gray-500 mb-0.5">
                              {labelFor(m.bankTransaction.accountName)}
                            </p>
                            <BankLineDescription tx={m.bankTransaction} className="text-sm text-gray-200 truncate" />
                            <p className="text-xs text-gray-400 mt-0.5">
                              {fmtDate(m.bankTransaction.date)} • {fmtMoney(m.bankTransaction.amount)}
                            </p>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>
              {userStatementClaimModal.error && (
                <p className="text-xs text-red-400">{userStatementClaimModal.error}</p>
              )}
            </div>
            <div className="px-4 py-3 border-t border-charcoal-dark flex justify-end gap-2 shrink-0">
              <button
                type="button"
                onClick={closeUserStatementClaimModal}
                className="px-3 py-1.5 rounded-lg text-sm text-gray-400 hover:text-white transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleUserStatementClaimSaveClick}
                data-modal-submit
                disabled={userStatementClaimModal.submitting}
                className="px-3 py-1.5 rounded-lg text-sm bg-accent text-white hover:bg-accent-dark transition-colors disabled:opacity-60 inline-flex items-center gap-1.5"
              >
                {userStatementClaimModal.submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                {userStatementClaimModal.legStage === 2 ? "Link second leg" : "Link statement"}
              </button>
            </div>
          </div>
        </div>
      )}
      {transferClaimModal.open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50"
          {...backdropDismissProps(closeTransferClaimModal)}
          role="dialog"
          aria-modal="true"
          aria-labelledby="transfer-claim-title"
        >
          <div
            className="w-full max-w-md rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={handleModalEnterKey}
          >
            <div {...modalDragHandleProps()} className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between">
              <h2 id="transfer-claim-title" className="text-white font-semibold">
                Claim Transfer Leg
              </h2>
              <button
                type="button"
                onClick={closeTransferClaimModal}
                className="p-1 rounded-md text-gray-400 hover:text-white hover:bg-charcoal transition-colors"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 space-y-3">
              <p className="text-sm text-gray-300">
                Choose how many bank legs this transfer should require.
              </p>
              <div className="space-y-2">
                <label className="flex items-center gap-2 text-sm text-gray-200">
                  <input
                    type="radio"
                    name="transfer-expected-legs"
                    checked={transferClaimModal.expectedLegs === 2}
                    onChange={() =>
                      setTransferClaimModal((prev) => ({ ...prev, expectedLegs: 2, error: "" }))
                    }
                    disabled={transferClaimModal.submitting}
                  />
                  2-leg transfer (between two bank accounts)
                </label>
                <label className="flex items-center gap-2 text-sm text-gray-200">
                  <input
                    type="radio"
                    name="transfer-expected-legs"
                    checked={transferClaimModal.expectedLegs === 1}
                    onChange={() =>
                      setTransferClaimModal((prev) => ({ ...prev, expectedLegs: 1, error: "" }))
                    }
                    disabled={transferClaimModal.submitting}
                  />
                  1-leg transfer (cash or external movement)
                </label>
              </div>
              {transferClaimModal.error && (
                <p className="text-xs text-red-400">{transferClaimModal.error}</p>
              )}
            </div>
            <div className="px-4 py-3 border-t border-charcoal-dark flex justify-end gap-2">
              <button
                type="button"
                onClick={closeTransferClaimModal}
                className="px-3 py-1.5 rounded-lg text-sm text-gray-400 hover:text-white transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleTransferClaimSubmit}
                data-modal-submit
                disabled={transferClaimModal.submitting}
                className="px-3 py-1.5 rounded-lg text-sm bg-accent text-white hover:bg-accent-dark transition-colors disabled:opacity-60 inline-flex items-center gap-1.5"
              >
                {transferClaimModal.submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Claim Transfer
              </button>
            </div>
          </div>
        </div>
      )}
      {anchorModal.open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50"
          {...backdropDismissProps(closeAnchorModal)}
          role="dialog"
          aria-modal="true"
          aria-labelledby="statement-anchor-title"
        >
          <div
            className="w-full max-w-md rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={handleModalEnterKey}
          >
            <div {...modalDragHandleProps()} className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between">
              <h2 id="statement-anchor-title" className="text-white font-semibold">
                Set Statement Ending Balance
              </h2>
              <button
                type="button"
                onClick={closeAnchorModal}
                className="p-1 rounded-md text-gray-400 hover:text-white hover:bg-charcoal transition-colors"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 space-y-3">
              <p className="text-sm text-gray-300">
                Account: <span className="text-white">{labelFor(anchorModal.accountId)}</span>
              </p>
              {anchorModal.loading ? (
                <div className="inline-flex items-center gap-2 text-sm text-gray-300">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Loading current balance...
                </div>
              ) : (
                <>
                  <div>
                    <label htmlFor="anchor-date" className="block text-xs text-gray-400 mb-1">
                      Statement Ending Date
                    </label>
                    <DateField
                      id="anchor-date"
                      value={anchorModal.date}
                      onChange={(date) => setAnchorModal((prev) => ({ ...prev, date }))}
                      clearable={false}
                      aria-label="Statement ending date"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-gray-400 mb-1">Confirmed Balance</label>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={anchorModal.balance}
                      onChange={(e) =>
                        setAnchorModal((prev) => ({ ...prev, balance: e.target.value }))
                      }
                      className="w-full px-3 py-2 rounded-lg bg-charcoal border border-charcoal-dark text-gray-200 text-sm focus:border-accent focus:ring-1 focus:ring-accent outline-none"
                    />
                  </div>
                </>
              )}
              {anchorModal.error && <p className="text-xs text-red-400">{anchorModal.error}</p>}
            </div>
            <div className="px-4 py-3 border-t border-charcoal-dark flex justify-end gap-2">
              <button
                type="button"
                onClick={closeAnchorModal}
                className="px-3 py-1.5 rounded-lg text-sm text-gray-400 hover:text-white transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveAnchor}
                data-modal-submit
                disabled={anchorModal.loading || anchorModal.saving}
                className="px-3 py-1.5 rounded-lg text-sm bg-accent text-white hover:bg-accent-dark transition-colors disabled:opacity-60 inline-flex items-center gap-1.5"
              >
                {anchorModal.saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Save Anchor
              </button>
            </div>
          </div>
        </div>
      )}
      {editEntryModal.open && editEntryModal.entry && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50"
          {...backdropDismissProps(closeEditEntryModal)}
          role="dialog"
          aria-modal="true"
          aria-labelledby="edit-entry-title"
        >
          <div
            className="w-full max-w-sm rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={handleModalEnterKey}
          >
            <div {...modalDragHandleProps()} className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between">
              <h2 id="edit-entry-title" className="text-white font-semibold">
                {editEntryModal.entry.source === "Expenses" ? "Edit Expense" : "Edit Transfer"}
              </h2>
              <button
                type="button"
                onClick={closeEditEntryModal}
                className="p-1 rounded-md text-gray-400 hover:text-white hover:bg-charcoal transition-colors"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="px-4 py-3 space-y-3">
              <div className="rounded-lg bg-charcoal px-3 py-2 text-sm">
                <p className={editEntryModal.entry.source === "Expenses" ? "text-green-300 truncate" : "text-blue-300 truncate"}>
                  {editEntryModal.entry.title}
                </p>
                <p className="text-xs text-gray-400 mt-0.5">
                  {editEntryModal.entry.subtitle}
                </p>
              </div>
              <div>
                <label htmlFor="edit-entry-date" className="block text-xs text-gray-400 mb-1">Date</label>
                <DateField
                  id="edit-entry-date"
                  value={editEntryModal.date}
                  onChange={(date) => setEditEntryModal((prev) => ({ ...prev, date }))}
                  clearable={false}
                  aria-label="Entry date"
                />
              </div>
              <div>
                <label htmlFor="edit-entry-amount" className="block text-xs text-gray-400 mb-1">Amount</label>
                <NumberField
                  id="edit-entry-amount"
                  value={editEntryModal.amount}
                  onChange={(amount) => setEditEntryModal((prev) => ({ ...prev, amount }))}
                  step={0.01}
                  min={0}
                  prefix="$"
                  placeholder="0.00"
                  aria-label="Entry amount"
                />
              </div>
              {editEntryModal.entry.source === "Expenses" ? (
                <>
                  <div>
                    <label htmlFor="edit-entry-category" className="block text-xs text-gray-400 mb-1">
                      Category
                    </label>
                    <GlassDropdown
                      id="edit-entry-category"
                      value={editEntryModal.expenseType}
                      onChange={(value) => setEditEntryModal((prev) => ({ ...prev, expenseType: value }))}
                      options={(typeOptions.includes(editEntryModal.expenseType) || !editEntryModal.expenseType
                        ? typeOptions
                        : [editEntryModal.expenseType, ...typeOptions]
                      ).map((opt) => ({ value: opt, label: opt }))}
                      placeholder="Select category"
                      className="w-full"
                      aria-label="Category"
                    />
                  </div>
                  <div>
                    <label htmlFor="edit-entry-description" className="block text-xs text-gray-400 mb-1">
                      Description
                    </label>
                    <input
                      id="edit-entry-description"
                      type="text"
                      value={editEntryModal.description}
                      onChange={(e) =>
                        setEditEntryModal((prev) => ({ ...prev, description: e.target.value }))
                      }
                      placeholder="Optional notes"
                      className="w-full px-3 py-2 rounded-lg bg-charcoal border border-charcoal-dark text-gray-200 text-sm focus:border-accent focus:ring-1 focus:ring-accent outline-none"
                    />
                  </div>
                </>
              ) : (
                <p className="text-[11px] text-gray-500">
                  Transfers carry no category. Change the accounts by deleting and re-logging the
                  transfer.
                </p>
              )}
              <p className="text-[11px] text-gray-500">
                Changing the date or amount re-runs matching against your uploaded statements.
              </p>
              {editEntryModal.error && <p className="text-xs text-red-400">{editEntryModal.error}</p>}
            </div>
            <div className="px-4 py-3 border-t border-charcoal-dark flex justify-end gap-2">
              <button
                type="button"
                onClick={closeEditEntryModal}
                className="px-3 py-1.5 rounded-lg text-sm text-gray-400 hover:text-white transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleEditEntrySubmit()}
                data-modal-submit
                disabled={editEntryModal.submitting}
                className="px-3 py-1.5 rounded-lg text-sm bg-accent text-white hover:bg-accent-dark transition-colors disabled:opacity-60 inline-flex items-center gap-1.5"
              >
                {editEntryModal.submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Save
              </button>
            </div>
          </div>
        </div>
      )}

      {deleteEntryModal.open && deleteEntryModal.entry && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50"
          {...backdropDismissProps(closeDeleteEntryModal)}
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-entry-title"
        >
          <div
            className="w-full max-w-sm rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={handleModalEnterKey}
          >
            <div {...modalDragHandleProps()} className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between">
              <h2 id="delete-entry-title" className="text-white font-semibold">Delete Entry</h2>
              <button
                type="button"
                onClick={closeDeleteEntryModal}
                className="p-1 rounded-md text-gray-400 hover:text-white hover:bg-charcoal transition-colors"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="px-4 py-3 space-y-3">
              <div className="rounded-lg bg-charcoal px-3 py-2 text-sm">
                <p className={deleteEntryModal.entry.source === "Expenses" ? "text-green-300 truncate" : "text-blue-300 truncate"}>
                  {deleteEntryModal.entry.title}
                </p>
                <p className="text-xs text-gray-400 mt-0.5">
                  {deleteEntryModal.entry.subtitle}
                </p>
              </div>
              <p className="text-sm text-gray-300">
                This permanently removes the transaction from Stash — dashboard totals and budgets
                update too. It cannot be undone.
              </p>
              <p className="text-[11px] text-gray-500">
                Dismissing instead keeps the entry but takes it out of the reconcile queue.
              </p>
              {deleteEntryModal.error && <p className="text-xs text-red-400">{deleteEntryModal.error}</p>}
            </div>
            <div className="px-4 py-3 border-t border-charcoal-dark flex justify-end gap-2">
              <button
                type="button"
                onClick={closeDeleteEntryModal}
                className="px-3 py-1.5 rounded-lg text-sm text-gray-400 hover:text-white transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleDeleteEntrySubmit()}
                disabled={deleteEntryModal.submitting}
                className="px-3 py-1.5 rounded-lg text-sm bg-red-500/90 text-white hover:bg-red-500 transition-colors disabled:opacity-60 inline-flex items-center gap-1.5"
              >
                {deleteEntryModal.submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Delete
              </button>
            </div>
          </div>
        </div>
      )}

      {/* The account card's ⋮ → Statements. */}
      {statementsOpen && viewMode === "accountDetail" && (() => {
        const feed = feedAccounts.find((a) => a.accountId === selectedAccount);
        const alerts = cardAlertSummary(selectedAccount);
        const close = () => setStatementsOpen(false);
        return (
          <div
            {...backdropDismissProps(close)}
            role="dialog"
            aria-modal="true"
            aria-labelledby="statements-title"
            className="fixed inset-0 z-50 bg-black/60 flex items-end sm:items-center justify-center sm:p-4"
          >
            <div
              className="w-full sm:max-w-md max-h-[85vh] flex flex-col rounded-t-2xl sm:rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden"
              style={{ paddingBottom: "env(safe-area-inset-bottom, 0px)" }}
            >
              <div className="px-4 py-3 bg-[#353535] border-b border-charcoal-dark flex items-center justify-between gap-3">
                <h3 id="statements-title" className="text-white font-semibold truncate">
                  Statements · {labelFor(selectedAccount)}
                </h3>
                <button
                  type="button"
                  onClick={close}
                  aria-label="Close"
                  className="p-1 rounded-md text-gray-400 hover:text-white hover:bg-[#444]"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="overflow-y-auto p-4 space-y-4 text-sm">
                {feed && (
                  <p className="text-gray-400">
                    {feed.institution ?? "A bank connection"} feeds this account
                    {feed.since ? ` since ${fmtDate(`${feed.since}T00:00:00`)}` : ""}. Upload a CSV only for
                    dates before that.
                  </p>
                )}
                <div className="space-y-1.5">
                  {selectedAccountUploadedFiles.length === 0 ? (
                    <p className="text-gray-500">No statement files uploaded.</p>
                  ) : (
                    selectedAccountUploadedFiles.map((fileName) => (
                      <div
                        key={fileName}
                        className="flex items-center justify-between gap-3 rounded-lg border border-charcoal-dark bg-[#2c2c2c] px-3 py-2"
                      >
                        <span className="truncate text-gray-200" title={fileName}>
                          {fileName}
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleClearFile(selectedAccount, fileName)}
                          title="Remove this file's transactions and reconciliation data"
                          aria-label={`Remove ${fileName}`}
                          className="shrink-0 rounded-md p-1 text-gray-500 hover:text-red-400 hover:bg-red-500/10 transition-colors"
                        >
                          <Trash2 className="w-4 h-4" aria-hidden />
                        </button>
                      </div>
                    ))
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    close();
                    openFilePicker();
                  }}
                  disabled={isUploading}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-charcoal-dark bg-[#2c2c2c] text-gray-200 hover:text-white hover:border-gray-500 transition-colors disabled:opacity-50"
                >
                  <Upload className="w-4 h-4" aria-hidden />
                  Upload CSV
                </button>
                {alerts && (
                  <p className="text-xs text-gray-500 border-t border-charcoal-dark pt-3">
                    From card alerts: {alerts}
                  </p>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* Statement Accounts from the Accounts button (from the bottom on a
          phone, centred on a computer). A row opens
          its account and closes the sheet; in an account, All accounts
          goes back. */}
      {accountsSheetOpen && (
        <div
          {...backdropDismissProps(() => setAccountsSheetOpen(false))}
          role="dialog"
          aria-modal="true"
          aria-label="Statement Accounts"
          className="fixed inset-0 z-50 bg-black/60 flex items-end sm:items-center justify-center sm:p-4"
        >
          <div
            className="w-full sm:max-w-md max-h-[85vh] flex flex-col rounded-t-2xl sm:rounded-xl bg-[#252525] border border-charcoal-dark overflow-hidden"
            style={{ paddingBottom: "env(safe-area-inset-bottom, 0px)" }}
          >
            <div className="overflow-y-auto">
              {renderStatementAccounts(
                () => setAccountsSheetOpen(false),
                () => setAccountsSheetOpen(false),
                viewMode === "accountDetail" && (
                  <button
                    type="button"
                    onClick={() => {
                      setAccountsSheetOpen(false);
                      goToAllAccounts();
                    }}
                    className="w-full text-left rounded-lg border border-charcoal-dark bg-[#2c2c2c] px-3 py-2.5 text-gray-100 font-medium hover:bg-[#333] hover:border-gray-600 transition-colors"
                  >
                    All accounts
                  </button>
                ),
              )}
            </div>
          </div>
        </div>
      )}

      {manageAccountsOpen && (
        <ManageAccountsModal
          onClose={() => setManageAccountsOpen(false)}
          onEditCsv={openCsvFormatEditor}
        />
      )}
      <input
        ref={csvFormatFileInputRef}
        type="file"
        accept=".csv,text/csv,text/plain,application/vnd.ms-excel,application/csv"
        className="hidden"
        onChange={(e) => void handleCsvFormatSampleChosen(e)}
      />

      {/* Rendered after ManageAccountsModal so, opened from it, it sits on top. */}
      {csvMapping && accountsById.get(csvMapping.accountId) && (
        <CsvMappingModal
          // Remount per opening: the modal seeds its draft once, on mount.
          key={`${csvMapping.accountId}:${csvMapping.pendingFile ? "upload" : "edit"}`}
          account={accountsById.get(csvMapping.accountId)!}
          rows={csvMapping.rows}
          onCancel={() => setCsvMapping(null)}
          onSaved={(updatedAccounts, { remapped }) => {
            const { accountId, pendingFile } = csvMapping;
            setCsvMapping(null);
            // The context must know about the new profile before the retry, or
            // onDrop would bounce straight back into this modal.
            setAccounts(updatedAccounts);
            if (pendingFile) {
              void onDrop([pendingFile]);
            } else {
              void handleCsvFormatEdited(accountId, remapped);
            }
          }}
        />
      )}
    </DashboardLayout>
  );
}
