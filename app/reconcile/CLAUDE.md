# Reconciliation System — CLAUDE.md

> Read `/CLAUDE.md` first for the app-wide invariants — `user_id` scoping,
> `requireUser()`, and the frozen hashing functions. This file covers the
> reconciliation subsystem specifically.

## Purpose

The reconcile page matches bank CSV statement rows against the expenses and transfers the user logged. The goal is to confirm every bank transaction has a corresponding user entry, and every user entry has a corresponding bank transaction.

**Two sources of truth:**
- **Logged entries** — expenses and transfers the user recorded (Neon `transactions`)
- **Bank CSV** — raw bank statements (what actually happened)

Reconciliation produces a claim: a persistent link between a bank transaction hash and a transaction id.

---

## Key Files

| File | Role |
|------|------|
| `app/reconcile/page.tsx` | Main UI (~5100+ lines) — all state, handlers, view logic |
| `components/RowActionMenu.tsx` | ⋮ overflow menu — per review row **and** the page header (portal + glass panel, styled to match `GlassDropdown`) |
| `app/api/transactions/[id]/route.ts` | PATCH (date/amount/category/description) + DELETE for a logged entry |
| `services/reconciliationService.ts` | Match algorithm, bank CSV parsing, hash generation, merchant memory match step |
| `lib/activityLog.ts` | Server-side activity log helpers (Node.js only — API routes) |
| `lib/merchantFingerprint.ts` | Browser-safe merchant fingerprint generator (no crypto deps) |
| `app/api/reconciliation/match/route.ts` | CSV rows → BankTransaction[] → MatchResult[]; restores Neon claims |
| `app/api/reconciliation/claims/route.ts` | Expense claim links CRUD + activity log |
| `app/api/reconciliation/transfer-claims/route.ts` | Transfer claim links CRUD |
| `app/api/reconciliation/processed/route.ts` | Processed hash CRUD + activity log |
| `app/api/reconciliation/dismissals/route.ts` | Bank transaction dismissal CRUD |
| `app/api/reconciliation/user-dismissals/route.ts` | Sheet row dismissal CRUD |
| `app/api/reconciliation/anchors/route.ts` | Account balance anchor CRUD |
| `app/api/reconciliation/match-cache/route.ts` | Persist/restore MatchResult[] per account |
| `app/api/reconciliation/csv-rows/route.ts` | Persist raw CSV rows per account; **server-side identity merge** (`merge:true`) |
| `app/api/reconciliation/dedupe/route.ts` | Remove already-reconciled duplicate CSV rows for an account (count-based) |
| `app/api/reconciliation/uploaded-files/route.ts` | File upload history per account |
| `app/api/reconciliation/memory/route.ts` | Merchant memory CRUD (GET all, POST upsert/increment, DELETE) |
| `app/api/reconciliation/activity/route.ts` | Activity log fetch with `?since=` filter |
| `app/api/reconciliation/activity/[id]/undo/route.ts` | Per-action undo |
| `app/api/reconciliation/rejected-matches/route.ts` | Pairs the user disconnected; consulted by every candidate path in `findMatches` |
| `app/api/reconciliation/reset/route.ts` | Wipe all reconciliation state from Neon |

---

## Core TypeScript Types

### `services/reconciliationService.ts`

```typescript
type BankProfile = {
  dateIndex: number | null;
  amountIndex: number | null;
  descriptionIndex: number | null;
  debitIndex?: number | null;
  creditIndex?: number | null;
};

type BankTransaction = {
  accountName: string;
  date: string;           // YYYY-MM-DD
  amount: number;         // negative = debit
  description: string;
  hash: string;           // SHA256 of date|amount|description (normalized)
  raw?: string[];         // original CSV row
};

type MatchType =
  | "exact_match"              // auto-matched or manually claimed
  | "processed"                // hash in Neon, no current sheet row linked
  | "questionable_match_fuzzy" // multiple same-amount candidates, needs manual review
  | "suggested_match"          // amount matches, confidence below auto-threshold
  | "transfer"                 // matches a sheet transfer row
  | "unmatched";               // no match found

type MatchResult = {
  bankTransaction: BankTransaction;
  matchType: MatchType;
  reason: string;
  matchedSheetExpense?: SheetExpenseLike;
  matchedSheetIndex?: number;
  matchedSheetTransfer?: SheetTransferLike;
  matchedSheetTransferIndex?: number;
  transferCounterparty?: BankTransaction;  // other leg of cross-account transfer
  matchedByNeonHash?: boolean;             // true if match was restored from Neon claim
  confidenceScore?: number;
  candidateCount?: number;
  isAmbiguousCluster?: boolean;
  unmatchedCategory?: "income" | "internal_transfer" | "no_candidate"; // only set when matchType === "unmatched"
};

type MerchantMemoryEntry = {
  fingerprint: string;
  bankAccountName: string;
  confirmedCount: number;
  sheetCategory: string | null;
  sheetAccount: string | null;
};
```

### Modal and UI state types (`page.tsx`)

```typescript
type TransferClaimModalState = {
  open: boolean;
  rowId: string | null;
  expectedLegs: 1 | 2;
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
  legStage: 1 | 2;          // 2 = leg 1 saved, picking the other side
  firstLegLabel: string | null;
  firstLegSign: 1 | -1 | null;
};

type DismissModalState = {
  open: boolean;
  match: MatchResult | null;
  note: string;
  submitting: boolean;
  error: string;
};

type AnchorModalState = {
  open: boolean;
  date: string;
  balance: string;
  loading: boolean;
  saving: boolean;
  error: string;
};

// Bulk approve filter chips
type BulkFilter = "all" | "high_confidence" | "suggested" | "transfers";
```

---

## Neon Database Schema

**`docs/neon-setup.sql` is the single source of truth.** It is deliberately not
duplicated here — a second copy is a copy that drifts, which is exactly what
happened to the DDL that used to live in this section and inside each API route.

What matters for reconciliation:

- **Every table carries `user_id`**, prepended to its primary key and to every
  UNIQUE constraint. `reconciliation_claim_links` is
  `UNIQUE (user_id, sheet_name, sheet_row_id)`;
  `reconciliation_transfer_claim_links` is `UNIQUE (user_id, bank_hash)`.
- **`account_name` holds a `financial_accounts.id` (UUID)**, not a display name.
  The column keeps its historical name because the id is also embedded in
  `reconciliation_activity_log.payload` and in `match_data` JSONB. Render names
  with `labelFor(id)`; never show a raw id.
- **`sheet_name` keeps its `'Expenses'` / `'Transfers'` literals** on purpose:
  they are compared as strings in the match and claims routes and are baked into
  every activity-log payload. Renaming them would require a JSONB rewrite.
- **`sheet_row_id` holds a `transactions.id`.** Logged entries live in Neon now;
  Google Sheets is retired. They were already opaque UUID strings, which is why
  that move needed no re-keying of claims.
- **`reconciliation_csv_rows.seq` is load-bearing.** `disambiguateHashes`
  appends `-2`/`-3` by array order, and that order comes from reading this
  table. `created_at` alone is ambiguous because it is *transaction* time —
  every row in a 15-row chunk shares one value, so their relative order was
  undefined. Both read sites (`csv-rows`, `dedupe`) order by
  `(created_at, seq)`.

Deleting an account does **not** delete any of this. Deletion is soft
(`financial_accounts.deleted_at`), so rows here keep resolving to a real account
name and past matches stay matched. See "Accounts" in `/CLAUDE.md`.

For a database created from an older schema, apply `docs/migrations/` in order.
`node scripts/check-schema.mjs` verifies tables, `user_id` columns, the
constraints the `ON CONFLICT` clauses name, and the partial indexes.

---

## Bank Profiles & CSV Parsing

### CSV formats are per account, not per bank

`BANK_PROFILES` and `PROFILE_BY_ACCOUNT` are **gone**. Accounts are user-defined,
so there is no fixed list of supported banks — each account carries its own
column mapping in `account_csv_profiles`, and the parser receives it as a
parameter.

Flow for an account's first upload:

1. `onDrop` sees the account has no `csvProfile` and opens
   `components/CsvMappingModal.tsx` instead of uploading anything.
2. `POST /api/accounts/[id]/csv-preview` runs `lib/csvProfileDetection.ts`
   (header-name matching, with a value-shape fallback: date-parse rate ≥80%,
   currency-parse rate, longest alphabetic column) and returns a suggested
   mapping **plus a live preview parsed by the real parser**.
3. The user confirms or corrects it. Detection **never auto-commits** — a wrong
   mapping produces plausible-but-wrong hashes, and claims key off those.
4. `PATCH /api/accounts/[id]` saves it and clears that account's match cache,
   because the mapping determines each transaction's identity.

The preview runs server-side because `reconciliationService` imports
`node:crypto` and cannot run in the browser. Previewing through a
reimplementation would defeat the purpose of previewing at all.

**The preview refetches only when the mapping changes**, keyed on the five column
indexes plus `deriveDateFromDescription` — the six fields `/csv-preview` actually
builds its `BankProfile` from. `outflowIsPositive` changes how an amount is
*read*, never how it is parsed, so it is applied at render time: ticking it
recolours the preview instantly with no round-trip. Keying the effect on the
whole profile object meant that tick fired a request returning byte-identical
data, which is why the checkbox looked inert.

**The preview's amount colour follows `normalizedFlowDirection`, not the sign.**
Red means the line cost the user money on *any* account. A card purchase parses
positive, so the old `amount < 0` test painted spending green as though it were
income.

Two profile flags replace what used to be hardcoded per bank:

- **`outflow_is_positive`** — credit cards and debit/credit-column exports parse
  a purchase as a *positive* amount. This feeds the pre-existing
  `outgoingIsPositive` option on `findMatches`, which only affects how the
  unmatched bucket is classified. The parsed sign is never changed; that would
  change hashes.
- **`derive_date_from_description`** — extract `PURCHASE AUTHORIZED ON MM/DD`
  from the description instead of using the posted date. Auto-detected when
  >30% of sampled descriptions match that pattern.

**The format can be reviewed and edited later** from ⋮ → Accounts: each row's
"CSV set" / "no CSV yet" badge opens the same modal (`openCsvFormatEditor`),
previewed against the account's stored statement rows — or a sample file the
user picks if none are stored, which is only previewed, never uploaded. Saving
an edit sends a full `csvProfile` (clearing the match cache, then
`handleCsvFormatEdited` re-matches) **only if a hash-affecting field changed**
(`parseKeyOf`); a lone sign-convention change PATCHes `outflowIsPositive` by
itself, and no change at all just closes.

Header rows need no special handling: they produce no date/amount/description,
so `mapBankRowToTransaction` returns null and they drop out. That is more robust
than slicing at a fixed header offset, because a merged CSV can contain header
rows from several uploads interleaved with data.

> **Removed along with the hardcoded profiles:** the Wells Fargo per-row
> dual-format detection, and the Venmo / Capital One header scans. Generic
> detection plus the null-return behavior above covers them. If a Wells Fargo
> statement ever parses oddly, that is the first place to look.

### Hash Generation (`generateTransactionHash`)

```
SHA256(YYYY-MM-DD | normalized_amount | trimmed_lowercase_description)
```

- Amount normalized to 2 decimal places
- Description trimmed and lowercased
- Hash is stable across multiple imports of the same statement

**Never change the hash inputs** — existing Neon claims and processed records are keyed to these hashes.

### Wells Fargo Date Derivation

Wells Fargo posts transactions with a posting date, but embeds the actual purchase date in the description as `PURCHASE AUTHORIZED ON MM/DD`. The parser extracts this date to reduce date-lag mismatches during matching. Year is inferred from context (handles Jan/Dec boundary).

### Description Cleaning

`cleanBankDescription()` in `services/reconciliationService.ts` removes noise before matching:
- `PURCHASE AUTHORIZED ON MM/DD` prefix
- Reference codes (`ref #...`)
- Card numbers (`card XXXX`)
- ATM IDs and transaction refs
- Alpha-prefixed long digit sequences (e.g., `B12345678`) — last 4 digits kept as `#NNNN` tag
- Pure long digit sequences (10+ digits, e.g., `00624243319836`) — last 4 digits kept as `#NNNN` tag
- Trailing whitespace

The `#NNNN` tag preserves just enough of the stripped number to disambiguate duplicate transactions (e.g., two DELTA flights on the same day become `DELTA #9836` and `DELTA #9840`). The tag is stripped by `normalizeDescriptionForMatch` before Jaccard similarity scoring, so it doesn't affect matching against manually-entered Sheets descriptions.

### CSV MIME Type (Windows)

Windows browsers report `.csv` files with inconsistent MIME types (`text/plain`, `application/vnd.ms-excel`, `application/csv`, or `text/csv`). The dropzone accepts all four to avoid silent rejections. An `onDropRejected` handler surfaces a visible error for genuinely wrong file types.

### Transaction Identity & CSV Dedup (server-side)

CSV merge/dedup is keyed by **transaction identity** (date+amount+description, i.e. the hash) rather than the full raw CSV line. This prevents the same transaction from being stored twice when overlapping statements are re-imported and a *non-identifying* column differs (e.g. a running-balance column) — which previously produced a phantom `…-2` disambiguated hash that showed up as both matched and unmatched.

Because `services/reconciliationService.ts` imports `node:crypto` it is **not browser-safe** (`page.tsx` imports only types from it), so the merge runs **server-side**:

- The account's `BankProfile` is loaded from `account_csv_profiles` via `getBankProfile(sql, userId, accountId)` in `lib/accounts.ts` and passed in. Both routes must use the same profile or they will compute different keys for the same row.
- `computeCsvIdentityKeys(accountName, rows, profile)` → one key per row: `id:<hash>` for rows that parse to a transaction (the hash is already occurrence-disambiguated, so genuine in-file duplicates get distinct keys), or an occurrence-indexed `raw:<cells>` key for header/unparseable rows (so header rows survive in storage rather than being silently dropped).
- `mergeCsvRowsByIdentity(accountName, existing, incoming, profile)` → identity-merge with **max-count-per-identity** semantics: a re-imported transaction collapses onto its existing copy; a genuine second identical line is kept.

**Caveat:** This prevents *new* duplicates at import time but does not retroactively collapse duplicates already stored from before the fix (once two same-identity rows exist, the disambiguator keeps both). Legacy duplicates are handled at the display layer (see `statementReviewRowsByAccount`) and by `POST /dedupe`.

---

## Match Algorithm (`findMatches` in `reconciliationService.ts`)

Runs in priority order. Once a bank transaction is matched at a step, later steps are skipped. Sheet rows are "consumed" (removed from the pool) as they are matched to prevent double-matching.

Before `findMatches()` runs, the match route pre-processes bank transactions with existing Neon claim links and restores them as `exact_match` (with `matchedSheetExpense`/`matchedSheetTransfer` populated). Only unclaimed transactions are passed to `findMatches()`.

### Step 0 — Merchant Memory Pre-pass

Before the main algorithm, each unclaimed bank transaction is checked against loaded merchant memory entries (`confirmed_count >= 2`). The fingerprint is computed via `generateMerchantFingerprint(description, amount)` in `lib/merchantFingerprint.ts`. If a memory entry matches, the closest-dated unclaimed expense at that amount that was **logged to this same account** and is within `MEMORY_MATCH_DAY_WINDOW` (10) days is paired as `exact_match` with `actor: "memory_match"`. No such row → falls through to the later steps. Memory is account-scoped — WF Checking memory doesn't fire on Capital One.

The fingerprint can't tell same-priced subscriptions from one merchant apart (every `APPLE.COM/BILL` at $5.35 shares one), so the account and date bounds are what keep it from grabbing another card's entry or one from a different month. It used to take the newest same-amount row from any account with no date limit.

### Auto-match requires the same account

Every `/match` run sees **every** account's logged expenses, and `consumedRowIds` only lives for one run — so without this, a $5.35 charge on card A and one on card B could both claim the same logged row. No auto-match path (exact, memory, scored) takes an expense whose `account` differs from the bank line's account (or is empty). Those rows are **not dropped**: they come back as `suggested_match` with `accountMismatch: true`, are labeled "Account mismatch" in review, and are excluded from the **High confidence** bulk filter. The row isn't consumed, so the account it belongs to can still auto-match it.

A same-date cross-account row is emitted as that suggestion *after* memory but *before* the transfer step, preserving the old rule that an exact amount+date expense outranks transfer candidates.

### Step 1 — Exact Match (Sheet Expense)

- Bank amount and date match a sheet expense row exactly, **logged to the same account** (see above)
- Finds the first **unclaimed** Sheets entry (skips rows already consumed by an earlier bank transaction in this batch)
- Sheet row consumed from pool
- `matchType: "exact_match"`
- **Critical:** Two identical bank transactions (same amount + date) each get a distinct Sheets entry if two exist; the second falls through to later steps if no unclaimed entry remains.

### Step 2 — Processed Hash (Neon)

- Hash exists in `processed_transactions` but no sheet row is currently linked
- Indicates the transaction was handled in a prior session (dismissed, or sheet row was deleted)
- `matchType: "processed"`, `matchedByNeonHash: true`

### Step 3 — Transfer Matching

- Looks for sheet transfer rows where amount matches (within 31-day window), description contains transfer keywords, and Jaccard similarity >= 0.12
- Transfer claim must not already be complete (`claimedCount < expectedLegs`)
- Single candidate → `matchType: "transfer"`
- Multiple candidates → `matchType: "questionable_match_fuzzy"` (manual review required)
- Also handles cross-account transfers: negative amount in account A matched against positive in account B (same day)

### Step 4 — Confidence-Scored Expense Matching

Finds all sheet expenses with matching amount, then scores each:

| Factor | Score |
|---|---|
| Same day | +1.0 |
| 1 day apart | +0.9 |
| 3 days apart | +0.7 |
| 7 days apart | +0.5 |
| 14 days apart | +0.3 |
| 30 days apart | +0.1 |
| > 30 days | +0.0 |
| Description Jaccard similarity | +0.0–1.0 scaled |
| Account name match | +0.2 |

**Auto-match threshold** (all conditions must hold):
- Top score >= 1.0
- Gap between top and second score >= 0.3
- Transaction is NOT in an ambiguous cluster
- Sheet row is not already claimed
- Best candidate was logged to the bank line's account

Below threshold → `matchType: "suggested_match"` (needs user approval)

### Step 5 — Ambiguous Cluster Detection

A bank transaction is part of an ambiguous cluster if another transaction in the same account has the same amount, description similarity >= 0.3, and is within 1 day. Clustered transactions never auto-match regardless of confidence score.

### Step 6 — Unmatched

No amount match found anywhere. `matchType: "unmatched"`. Sub-classified via `unmatchedCategory` so the UI can keep the "needs an expense" queue clean:

- `income` — money-in with no logged counterpart (paychecks, deposits, cashouts, refunds). Never needs an expense entry.
- `internal_transfer` — account-to-account movement (`ONLINE TRANSFER TO/FROM … WAY2SAVE`), detected by `isLikelyInternalTransfer` (narrower than the transfer-keyword check — requires "transfer" + a direction, so Venmo/Zelle/PayPal peer payments don't get swept in).
- `no_candidate` — a genuine outgoing expense with no matching sheet row (the only bucket that actually needs attention).

**Sign-convention caveat:** the money-in test is `amount > 0`, but debit/credit-column CSVs (Capital One) parse a *charge* as a **positive** amount — the opposite convention. The match route detects this (`amountIndex === null && debit/credit set`) and passes `outgoingIsPositive: true` to `findMatches`, which flips the test. Without it, Capital One purchases would be mislabeled `income`. The parsed sign itself is never changed (that would alter hashes and orphan claims); only classification is convention-aware.

The account-detail review section exposes this via filter chips: **Needs expense** (excludes income/transfers) and **Income / transfers (N)** (only those). The footer summary splits the count into "N need an expense, M income/transfer".

**Note:** `unmatchedCategory` is only present on freshly-matched rows. Rows cached before this field existed need a **Re-match** to populate it.

### Bank feed as a statement

An account a bank connection feeds needs no CSV: its **posted** Plaid lines are
its statement rows. `/match` reads them itself
(`lib/plaid/statementFeed.ts` → PURE `lib/plaid/statementLines.ts`) and adds
them to whatever CSV rows the request carried, in one `findMatches` run.

- **Hash = `plaid:<transaction_id>`**, never a `generateTransactionHash` value,
  so a feed line can't collide with an uploaded row and no frozen function
  changed. Claims, processed markers, dismissals, rejected pairs and the match
  cache all take it as an opaque string.
- **One line per Plaid transaction**: the latest version of
  `plaid:<id>` / `plaid:<id>@<cents>-<p>`; pending lines are left out (the
  posted line that replaces one has its own id). Raw fields are read one by one
  in SQL (never the stored line), falling back to `parsed` once the 90-day
  purge has emptied `raw_text`.
- **Description = Plaid's cleaned name** (`merchant_name`, else `name`), the
  bank's `original_description` as a fallback. The bank text rides along as
  `bankText` (tooltip). `BankLineDescription` adds the "Plaid" tag.
- **Sign** follows the account's CSV convention (`toStatementAmount`):
  negative = money out unless `outflow_is_positive`. Matching uses absolute
  amounts; this only classifies the unmatched bucket.
- **The pipeline's own link is the match.** A line the email pipeline recorded
  as a row (`email_events.transaction_id`, status created / linked / followup /
  duplicate) comes back as `exact_match` with `feedLinked: true` before
  `findMatches`, and that row leaves the pool. It is **never saved as a
  claim**: both auto-claim loops skip `feedLinked`, so the row stays editable
  (Don't categorize, a tip) and follows its kind if that changes. Skipped when
  the pair is rejected, the row is claimed by another line, or (transfer) this
  account already holds a leg.
- **Disconnect** on a `feedLinked` row has no claim to delete, so the handler
  records the pair from the match itself — otherwise the rematch would restore
  it.
- **Transfers**: a feed-linked leg is not a transfer claim, so
  `feedTransferLegAccounts` counts it. A transfer is complete when each side
  that is a real account has a feed leg or a claimed leg (Other/Cash have no
  statement).
- **Everything else is a statement row**: auto-matches are claimed like an
  upload's; the rest is review, claim, split, dismiss.
- **An upload overlapping the feed** (a CSV whose last days fall after the
  connection day) would show one bank transaction twice. `/match` leaves out
  each feed line an uploaded row on the same account already shows —
  `feedLinesAlreadyUploaded` (PURE, `lib/plaid/statementLines.ts`): same
  amount and direction, ±`UPLOAD_OVERLAP_DAYS`, one-to-one, closest first,
  only feed lines dated on or before the upload's last row. **The upload
  wins** because claims made against it stay put; a feed line with a claim
  of its own is never left out. After the statement's last day the feed
  alone is the statement.
- **Sync banks** is in the title row's ⋮ (when a bank is connected). It
  replaced sync icons on every Statement Accounts row and its header, and a
  `standalone:`-only Sync button — removed to keep the page quiet. It runs
  Settings' Sync now (`/api/plaid/items/[id]/sync`) on every bank connection
  (`allFeedItemIds`, from `/feed-accounts`), then re-matches those accounts
  and refetches balances. No per-bank result note (Settings shows a bank
  needing sign-in). What Plaid's bank check finds comes minutes later.
  (Pulling down to reload is not the same: it only asks Plaid to check the
  banks, at most every 10 minutes — `PlaidRefreshOnOpen`.)
- **Pending lines are not statement rows.** A transfer whose Plaid lines are
  still pending shows as unmatched until they post; the posted line names its
  pending one, so it lands on the same row (`decideFeedSibling`). Until then
  the row reads **Pending at the bank** in its bank column (`pendingAtBank`,
  display only) instead of "No suggested statement line yet", so nobody
  Claims a wrong line meanwhile: an email-sourced `isPending` expense/income
  row on a fed account, or a transfer touching a fed account whose feed lines
  are all still pending (`feedPending` from `/api/transactions`, since a
  transfer row never sets `is_pending`).
- **When it runs**: `rematchAllStoredAccounts` includes every account from
  `/api/reconciliation/feed-accounts`, and the page re-matches just those once
  per load (new lines arrive all day). `only` limits a rematch to some accounts.
- **Balances**: a fed account's balance is the bank's, always.
  `lib/statementBalances.ts` still ignores `plaid:` claims when deciding which
  entries an uploaded statement covers, so a feed-claimed entry isn't treated
  as covered by an upload.

### Pending-amount suggestion (email sync) — deliberately NOT part of findMatches

Card-alert rows (`source = 'email'`) are ordinary logged entries to the matcher, and because they carry the right account and a real date, the existing same-account exact branch auto-matches them more often than hand-logged rows. Nothing in `findMatches` changed for them.

The one gap is amount tolerance: an authorization alert is often pre-tip ($14.82) or a gas-pump hold ($1.00) while the statement shows the final amount, and `findMatches` (and `/claims`' "links sum to the bank amount" rule) need exact amounts. So for a `no_candidate` line, the page runs `pendingAmountSuggestions` (`lib/email/csvSuggest.ts`, pure) and may show **"Pending card alert $14.82 · McDonald's — Correct to $17.50 & link"**. Accepting it is a `PATCH /api/transactions/[id] { amount, amountReason: 'csv' }` (logged in `transaction_amount_changes`) followed by the ordinary `handleApprove(match, userEntry)` claim.

It lives outside `findMatches` on purpose: it is only ever **offered**, never auto-applied, and never part of bulk approve, so auto-match behaviour — and therefore every user's review queue — is byte-identical to before. Candidates: unclaimed `isPending` email rows on the same account, ±3 days, bank amount = logged ×1.00–1.35 (Eating Out / Dates) or the logged amount is a gas hold.

Also from email sync, all display-only:
- The home list's **From alerts** chip filters to email rows with no statement line yet (possible duplicates or cancelled holds).
- An **unconfirmed** chip follows the detail line of any row whose category no person chose (D2), linking to `/categorize/[id]`.
- The account card's ⋮ → Statements shows a "From card alerts: N matched · N amounts corrected · N not on a statement yet · N unchecked guesses" line.
- **Quick Add posts `source: "csv"`**, which makes `/api/transactions` skip the email dedupe and always insert a new row: Quick Add claims the row it gets back, and absorbing into an email row would hand back a different row (and amount) than the claim expects.

### Description Similarity (Jaccard)

```
tokens_a = { words with 3+ chars, not in stop-word list }
tokens_b = { same }
similarity = |tokens_a ∩ tokens_b| / max(|tokens_a|, |tokens_b|)
```

Stop words: purchase, authorized, transfer, payment, to, from, ref, pos, debit, credit, card, on, at, with, for, the, and, via.

---

## Merchant Memory

### Purpose

Recurring subscriptions (Netflix, gym, etc.) get auto-claimed after 2 confirmed matches instead of requiring manual approval each month.

### Fingerprint Generation (`lib/merchantFingerprint.ts`)

`generateMerchantFingerprint(description, amount)` — browser-safe (no Node.js `crypto`):
- Strip variable tokens: dates, transaction IDs, store numbers, location codes
- Normalize amount to nearest dollar (handles minor price fluctuations)
- Lowercase, collapse whitespace
- Returns a stable string that represents the recurring pattern

### Confirmation Flow

Every successful claim handler (`handleApprove`, `handleSplitSubmit`, `handleTransferClaimSubmit`) calls `recordMerchantMemory()` which POSTs to `/api/reconciliation/memory`. The endpoint upserts `(fingerprint, bankAccountName)` and increments `confirmed_count`. After 2 confirmations, the next upload auto-claims matching transactions.

### Memory Management

**⋮ → Memory** in the page header opens a modal of memory entries. **Scoped to the view it was opened from**: on All it lists every account's entries (each labelled via `labelFor`); in an account's detail view it lists only that account's (`?account=`). **⋮ → Activity** follows the same rule. Users can delete individual entries to stop auto-claiming a pattern.

### API: `/api/reconciliation/memory`

- `GET` — returns all entries; `?account=<id>` narrows to one account
- `POST { fingerprint, bankAccountName, sheetCategory?, sheetAccount? }` — upsert + increment count
- `DELETE { fingerprint, bankAccountName }` — remove single entry

---

## Activity Log

### Purpose

Persistent audit trail of every reconciliation action. Enables per-action undo and future CSV-cascade-delete.

### `lib/activityLog.ts` (API routes only — uses Node.js `crypto`)

- `ensureActivityLogTable(sql)` — creates the table if missing
- `buildActivityLogInsert(sql, { actionType, actor, payload, csvUploadId?, bulkActionId?, parentActionId? })` — returns `{ id: UUID, query: SqlQuery }` for use inside a `sql.transaction([...])` call
- `parseActivityGroupingIds(body)` — extracts `csvUploadId`, `bulkActionId`, `parentActionId` from request body

### csvUploadId Threading

When a CSV is dropped, `onDrop` generates a `csvUploadId` (UUID via `crypto.randomUUID()` or Date.now() fallback). This ID is passed through:
- Every `persistProcessedHash()` call for auto-approved matches
- Every `POST /claims` for auto-claimed rows
- Stored alongside the upload record in `uploaded-files`

This allows all actions triggered by one upload to be grouped and undone together (future feature).

### API: `/api/reconciliation/activity`

- `GET ?since=YYYY-MM-DD` — returns log entries from that date forward, grouped by `csvUploadId` when present
- Default window: last 30 days
- `&account=<id>` narrows to one account. The log has no account column, so it matches the payload's `accountName` / `bankAccountName` (or the same under `originalPayload` for undo entries); sheet-row dismissals, which carry no bank account, are attributed through `transactions.account` of the dismissed entry

### API: `/api/reconciliation/activity/[id]/undo`

- `POST` — reverses the action and writes a counter-entry with `reverted_at` and `reverted_by_action_id`
- `claim_create` → deletes the claim link, unmarks processed (if no other claims on that hash)
- `claim_delete` → re-creates the claim link
- `processed_create` → removes from `processed_transactions`
- Already-reverted actions return an error

---

## Bulk Approve

### UI

Filter chips above the review list:
- **All** — all review rows
- **High confidence** — `suggested_match` rows with `confidenceScore >= 1.4` and score margin >= 0.5
- **Suggested** — all `suggested_match` rows
- **Transfers** — `transfer` and `questionable_match_fuzzy` rows

A master "Select all visible" checkbox selects all bulk-approvable rows matching the current filter. Individual checkboxes per row. A sticky "Approve N selected" button appears when any rows are selected.

### `handleBulkApprove(selectedMatches)`

1. Generates one `bulkActionId` (UUID)
2. For each selected match, calls the same approval path as `handleApprove` (single-row), threaded with `bulkActionId`
3. Partial failures are surfaced via `bulkError` — successful items commit, failed items remain in review
4. After completion, clears `bulkSelected`

### State

```typescript
bulkFilter: BulkFilter          // current filter chip selection
bulkSelected: Set<string>       // bank tx IDs selected for bulk approve
bulkApproving: boolean          // spinner during bulk operation
bulkError: string               // error message after partial failure
```

---

## API Routes

### `POST /api/reconciliation/match`

- **In:** `{ accountName, rows: string[][], sheetExpenses, sheetTransfers, processedHashes }` — `accountName` is a `financial_accounts.id`
- **Out:** `{ bankTransactions: BankTransaction[], matches: MatchResult[] }`
- Fetches merchant memory for account, fetches existing claim links, restores claimed bank hashes as `exact_match`, runs `findMatches()` on the remainder
- Loads the account's `BankProfile` via `getAccount` / `toBankProfile`; returns **409 with `needsCsvProfile: true`** if the account has no confirmed CSV mapping yet, which is what triggers the mapping modal
- Passes `processedHashes ?? []` — never `undefined`, since `findMatches` must not read them itself
- `outgoingIsPositive` comes from the profile's `outflow_is_positive`, not from inspecting the column layout

### `GET /api/reconciliation/claims`

- **Out:** `{ claims: ClaimRow[], claimedRowIds: string[] }` — claimedRowIds in `"sheetName:sheetRowId"` format
- Returns all claims (no date filter — needed for full match restoration)

### `POST /api/reconciliation/claims`

- **In:** `{ bankTransaction: { hash, accountName, amount, date, description }, links: [{ sheetName, sheetRowId, amount }], actor?, csvUploadId?, bulkActionId?, parentActionId? }`
- Validates amounts sum to bank transaction amount; inserts claim_links + processed_transactions in one transaction, plus activity log row
- Returns 409 if sheet row already claimed by a different bank hash

### `DELETE /api/reconciliation/claims`

- **In:** `{ bankTransaction: { hash, accountName }, actor?, ... }`
- Deletes all claim links for that bank hash; logs `claim_delete` activity

### `GET /api/reconciliation/transfer-claims`

- **Out:** `{ claims: TransferClaimRow[], statusByRowId: Record<transferRowId, { claimedCount, expectedLegs, isComplete }> }`

### `POST /api/reconciliation/transfer-claims`

- **In:** `{ transferRowId, expectedLegs: 1|2, bankTransaction: { hash, accountName, amount } }`
- Validates: on a 2-leg transfer the new leg must be the opposite **flow
  direction** (not the opposite sign — see below); returns 409 if complete
- Inserts the `processed_transactions` row itself, so a leg claim needs no
  separate `/processed` POST
- Idempotent per `bank_hash` — re-claiming the same leg returns `alreadyClaimed`

#### The second leg is the OTHER ACCOUNT, never the opposite sign

A transfer moves money between two accounts, so its legs land in two different
statements. Pairing them is an account-identity question, and
`statusByRowId[rowId].claimedAccounts` is what answers it — in the leg validator
(`POST /transfer-claims`), in `findMatches`' transfer-candidate filter, and in
the client's leg-2 picker.

**Do not reintroduce a sign or direction comparison here.** Two attempts failed:

1. *Opposite raw sign.* Paying a credit card from checking yields two negative
   legs — checking writes the outflow negative, and the card's credit column
   writes the payment received negative too.
2. *Opposite flow direction*, folding in each account's `outflow_is_positive`.
   Better, but that flag is a **guess**: `detectCsvProfile` sets it `true` for any
   debit/credit-column file. AF Checking is a debit/credit file that uses the
   ordinary checking convention (deposits positive, withdrawals negative), so its
   `true` is wrong, both its legs read as "money arriving", and a real
   AF Checking → Discover payment was refused.

Account identity depends on no convention and cannot be defeated by a
mis-detected flag.

`normalizedFlowDirection` (in **`lib/flowDirection.ts`**, re-exported by the
service) is still the right tool where the question really is "did this line cost
the user money" — the CSV mapping preview colours by it. It is only ever as
correct as the account's `outflow_is_positive`, which is exactly why it must not
gate leg pairing.

**Transfer legs live in `reconciliation_transfer_claim_links` only. Never also
POST a `sheetName: "Transfers"` link to `/claims`.** Four handlers used to do
both, and it broke every 2-leg transfer:

- `reconciliation_claim_links` is `UNIQUE (user_id, sheet_name, sheet_row_id)`,
  so one transfer row id holds **one** link — leg 2 would 409.
- `/claims` GET returns `claimedRowIds` for *every* `sheet_name`, so that row
  landed in `claimedRowKeys` and made a half-claimed transfer report as
  finished. The entry left the review list and the second leg became
  unreachable.

Nothing is lost by skipping it: the match route's `getClaimLinksByBankHashes`
already unions `reconciliation_transfer_claim_links` when restoring matches, and
`bankHashesWithNeonClaim` merges the claims from both endpoints.

The single client entry point is `claimTransferLeg(...)` in `page.tsx`, which
POSTs the leg and refreshes `transferClaimStatusByRowId`. Every claim path uses
it — `handleApprove` (both transfer branches), `handleUserStatementClaimSubmit`,
`handleSplitSubmit`, `handleTransferClaimSubmit`.

**A transfer's completion is `status.isComplete`** (`claimedCount >=
expectedLegs`), never `claimedRowKeys`. `userInputtedEntries` carries a comment
saying so; do not add `claimed ||` back to the transfer branch's `isCompleted`.
Legacy `Transfers:` rows still exist in `reconciliation_claim_links` from before
this fix — they are inert because nothing reads them for completion, and they
still feed the match restore, so they are deliberately left in place.

### `GET|POST|DELETE /api/reconciliation/processed`

- GET: `{ hashes: string[] }`
- POST: `{ hash, accountName?, csvUploadId?, actor? }` — mark processed + log activity
- DELETE: `{ hash, accountName? }` — unmark processed

### `GET|POST /api/reconciliation/dismissals`

- POST: `{ hash, accountName, note }` — dismisses bank transaction + marks processed atomically

### `GET|POST /api/reconciliation/user-dismissals`

- POST: `{ sheetName, sheetRowId, note }`

### `GET|POST /api/reconciliation/anchors`

- POST: `{ accountName, confirmedBalance, asOfDate }`

### `GET|POST /api/reconciliation/memory`

- GET: returns all memory entries
- POST: `{ fingerprint, bankAccountName, sheetCategory?, sheetAccount? }` — upsert + increment `confirmed_count`
- DELETE: `{ fingerprint, bankAccountName }` — remove entry

### `GET /api/reconciliation/activity`

- `?since=YYYY-MM-DD` — returns log entries; defaults to 30 days back

### `POST /api/reconciliation/activity/[id]/undo`

- Reverses a single action; writes counter-log entry

### `POST /api/reconciliation/match-cache`

- **In:** `{ accountName, matches: MatchResult[], replace?: boolean }`
- `replace: true` deletes all cache rows for account first

### `GET|POST /api/reconciliation/csv-rows`

- GET: `{ rowsByAccount: Record<string, string[][]> }` — all stored CSV rows per account
- **POST `merge` mode** (`{ accountName, rows: incomingRows, merge: true }`) — the primary path used by `onDrop`:
  - Reads existing stored rows, identity-merges incoming via `mergeCsvRowsByIdentity` (collapses re-imported transactions, keeps genuine duplicates)
  - **Replaces** the account's stored rows with the merged set (DELETE rides with the first insert chunk; chunked at `CSV_SAVE_CHUNK_SIZE = 15`)
  - Returns `{ rows: mergedRows }`
  - Because the server reads existing rows from the table, there is no "upload before the in-memory ref loaded" race
- **POST legacy append mode** (`{ accountName, rows }`, no `merge`) — occurrence-indexed full-row keys; kept only for the one-time localStorage migration

### `POST /api/reconciliation/dedupe`

- **In:** `{ accountName }`
- Removes **already-reconciled duplicate** CSV rows: groups stored rows by base identity (hash without the `-N` suffix); an *unresolved* row is dropped when a same-identity sibling is **resolved** (claimed / transfer-claimed / processed / dismissed). Count-based, so genuine duplicates with no resolved sibling are preserved.
- Replaces the account's stored CSV rows with the kept set and deletes the removed copies from `reconciliation_match_cache`
- **Out:** `{ removedHashes, removedCount, rows }`
- Triggered by the "Remove duplicate rows" button (`handleRemoveDuplicateRows`)

### `GET|POST|DELETE /api/reconciliation/uploaded-files`

- GET: `{ filesByAccount: Record<string, string[]> }` — file names per account
- POST: `{ accountName, fileName, bankHashes?: string[] }` — records upload; stores bank tx hashes so the file can be selectively cleared. Upserts on conflict (re-uploading same file name updates the stored hashes). **`bankHashes` must be the hashes of that file's own rows** (`incomingKeys` from the `/csv-rows` merge), not of the merged account set — the merged set would make one file record claim every statement ever uploaded to the account, and clearing it would then delete all of them.
- DELETE: `{ accountName, fileName }` — removes that file's transactions from the account:
  - Subtracts any hash still covered by another surviving file record for the account (statements overlap; clearing one month must not take the neighbouring month's rows with it)
  - **Deletes the file's rows from `reconciliation_csv_rows`.** This is the load-bearing half: the raw rows are what the page re-reads on load and identity-merges the next upload into, so a clear that only removes reconciliation state leaves the statement to reappear in full on the next upload
  - Row removal drops the *highest-numbered* occurrences of each identity group rather than the exact rows named. Dropping `X` while keeping `X-2` would renumber the survivor to `X` on the next read and orphan every claim keyed to `X-2`
  - Bulk-deletes from `claim_links`, `transfer_claim_links`, `processed_transactions`, `statement_dismissals`, `match_cache` for the cleared hashes
  - Deletes the file record
  - Returns `{ clearedHashes: string[], removedRowCount: number, rows: string[][] }` (`rows` = the account's remaining stored CSV rows)

### `GET|POST|DELETE /api/reconciliation/rejected-matches`

The inverse of a claim link: pairs the user explicitly disconnected.

- GET: `{ rejections: Array<{ bankHash, sheetName, sheetRowId, accountName }> }`
- POST: `{ pairs: [...] }` (or one pair inline) — upserts. Disconnect removes every
  link on a bank hash at once, so it posts a batch
- DELETE: `{ bankHash, sheetName?, sheetRowId? }` — with `sheetRowId`, clears that
  one pair; with only `bankHash`, clears every rejection on that bank line
- **Read path is `/match`, not this route.** `getRejectedPairs()` loads only the
  hashes in the request and passes them to `findMatches` as `rejectedPairs`

**Why it exists.** Disconnect deletes the claim and then calls
`rematchAllStoredAccounts()`, which re-matches and auto-claims. `findMatches`'
first branch pairs on amount+date alone, so it re-picked the same wrong row and
the disconnect was undone by its own last step. See "Rejected matches" in the
root CLAUDE.md for the design rules — especially that the key is the *pair*.

**`findMatches` consults it in four places**, not one: the exact amount+date
branch, the merchant-memory branch, the transfer-candidate filter, and the
amount-first scored branch. It is strictly a candidate filter — no hash, score
or threshold changes, so a rejected pair simply falls through to whatever the
bank line would have matched had that entry not existed.

**Claiming a pair clears its rejection**, done inside the `/claims` and
`/transfer-claims` POST transactions so no call site can forget it.

### `POST /api/reconciliation/reset`

- Truncates all reconciliation tables (used from reset modal)

---

## Page State Architecture (`page.tsx`)

### View Modes

- `"home"` — two-column dashboard: incomplete user entries + matched entries (left) | Statement Accounts (right)
- `"accountDetail"` — account header + CSV upload zone + review/matched/closed sections for one account

### Rendering Structure

```
<page header>                                                 // shared by both view modes
{viewMode === "accountDetail" && <account card>}              // name, balance, source; Set balance; ⋮ (Upload CSV, Statements, Re-match, dedupe)
{viewMode === "home" ? <home view> : <account detail sections>}
```

**Statement Accounts rows and the account header are two halves of one split.**
Each row is a single clickable `<button>` — account name, a "N to reconcile" /
"All reconciled" line, and the balance, and nothing else. It answers the only
question that list exists for: which account still needs work.

Everything that describes *one* account in detail — the balance's confirmation
date (`Confirmed 9/2/2026` / `From opening balance`) and the **Set balance**
button — lives in the account header instead, where there is one account to
describe and room to state it fully. Those rows previously carried all of it
plus a "See all transactions" link, three lines per account with the link
duplicating what clicking the row now does.

`openAccountDetail(account)` is the row's handler and the counterpart to
`goToAllAccounts()`. Both maintain `?account=` — the query-param mount effect
reads it, so dropping or setting it is what makes a reload land in the right
view.

The **page header** is one line on every screen: `Reconcile`, then on the
right `←` (account detail only, back to All), **Accounts**, and a
`RowActionMenu` ⋮. There is no account dropdown and no How this works or Sync
button (the user asked for a quiet header, phone first, then the computer).

- **Accounts** opens the Statement Accounts list as a dialog (a sheet from the
  bottom on a phone): it is how anyone moves between accounts, and inside an
  account it starts with **All accounts**. On a computer's All view the list
  is already the right column, so the button is hidden there (`lg:hidden`).
- **⋮** is How this works, Sync banks (when a bank is connected), then
  `reconcileMenuActions`: Manage accounts, Memory, Activity, Ending balance,
  Clear all data. "Manage accounts" so it doesn't read like the Accounts
  button. These were once flat buttons, which wrapped the row onto three
  lines.

The ⋮ labels are **deliberately shorter than the modals they open** ("Ending
balance", "Clear all data") — `RowActionMenu`'s `PANEL_WIDTH` is a fixed 232px
and items `truncate`. The full wording lives in each action's `title`. Widening
the shared component would have changed every per-row ⋯ menu too.

`goToAllAccounts()` is the single "back to All" transition — `setViewMode("home")`
plus `history.replaceState` to drop `?account=`. Both the `← All` button and the
dropdown's `ALL_ACCOUNTS_OPTION` branch call it. Dropping the query param is not
optional: the mount effect that reads `?account=` would otherwise send a reload
straight back into account detail.

The **account card** (top of account detail) is one card: name, balance and
where the balance comes from (the bank via Plaid, or anchor / opening +
statements), a one-line note while a CSV processes or a re-match runs, **Set
balance** (accounts with no bank feed), and a ⋮ (`Statement options`):
- **Upload CSV** (`openFilePicker`). An account with no feed and no files also
  shows it as a button on the card — the one time it's the next step.
- **Statements (N)** opens a dialog (`statementsOpen`): the uploaded files,
  each with a bin (`handleClearFile`), the bank-feed note for a fed account,
  Upload CSV, and the card-alert summary (`cardAlertSummary`).
- **Re-match** (`handleRematchFromSheet`) — runs `rematchAllStoredAccounts()` to re-link bank lines against the *current* sheet. Use after adding sheet expenses post-upload, or after a hash-change re-key. Exact matches move to Matched; the rest become suggested matches to bulk-approve.
- **Remove duplicate rows** (`handleRemoveDuplicateRows`) — calls `POST /dedupe` for the selected account.

It replaced the account header plus a statements bar (Upload CSV, a chip per
file, the feed note, a green Re-match, the card-alert line), which on a phone
filled most of a screen. The stale-bank and "running backwards" warnings stay
on the card. The whole card is the dropzone (`getRootProps`), with `noClick`:
a click on ⋮ or Set balance must not open the picker, so Upload CSV calls
`openFilePicker` (react-dropzone's `open`).

Account detail sections (rendered in the ternary else branch):
1. **To review** — rows needing manual review; filter chips (each with its count; an empty chip is hidden unless selected) + bulk approve UI. With none, it is one line instead of a card — "✓ Nothing to review · N reconciled" — and Matched follows right under it
2. **Matched** — `exact_match` rows with linked recorded entries; ⋮ → Disconnect per row
3. **Closed without a match** — `processed` rows with no active claim; ⋮ → Reopen per row

After a CSV upload, `matchedSectionRef` is scrolled into view automatically so matched rows are immediately visible even when the review section is empty.

### The All view's order

What was recorded is split three ways, top to bottom (`homeNeedsMatchRows`,
`homeWaitingRows`, then Matched):

1. **Needs a match** — something to decide.
2. **Waiting for the bank** — no statement line is suggested for it, and it is
   either `pendingAtBank` or dated after (or within `POSTING_GRACE_DAYS` of)
   the newest bank line on an account it touches (`lastBankLineByAccount`:
   uploaded rows and feed lines, plus the statement summary's `lastDate`). The
   statement simply doesn't reach it yet. Folded by default (`waitingOpen`).
   An entry on an account with no bank lines at all stays in Needs a match:
   nothing is coming for it. **Display only** — the split changes no match,
   claim or count, and both halves are filtered by the same search.
3. **Matched**, newest first, then Closed without a match and Kept without a
   match.

Statement Accounts is the right column on a computer. On a phone it is not
on the page at all: the **Accounts** button in the title row (both views,
`lg:hidden`) opens the same list as a sheet from the bottom
(`renderStatementAccounts`, one render for both), and a row opens its account
and closes the sheet. It used
to sit first on a phone, above every list, and before that under all of them.

**Suggestions and the Claim picker only offer free bank lines.**
`allUnprocessedStatementMatchesForClaim` — what Needs a match's suggested
line (`findBestStatementMatchForUserEntry`) and the Claim picker both read —
leaves out a line already linked to an entry: a saved claim (expense or
transfer leg, `bankHashesWithNeonClaim`) or an `exact_match` with a matched
entry. The second matters for the bank feed: a `feedLinked` line has no claim
and no processed marker, so it used to be offered to any other entry of the
same amount (one $15 charge suggested for a second $15 purchase). This is
outside `findMatches` and changes no match. `/claims` itself does not refuse
a second link on a claimed line; the page simply never offers one.

### Paged history lists

Sections 2 and 3, and their home-view counterparts (`Matched`,
`Closed without a match`), render only the newest
`MATCHED_PAGE_SIZE` (15) rows, with a `SeeMoreButton` footer adding 15 more per
press. All four lists were already newest-first via `sortByNewestDate` on
`bankTransaction.date`, so this is a render cap only — no sorting changed.

**All's `Matched` is grouped, the others are not.** `homeMatchedGroups`
puts every bank line claimed for one transfer (keyed on
`matchedSheetTransfer.transferRowId`) in one tile, so a two-legged transfer
isn't listed twice. A tile with several lines shows an "N bank lines" chip
and its accounts; expanding it lists the lines, and its ⋮ has one Disconnect
per line (a leg's claim is its own). A two-leg transfer with one
side linked shows "Other side not matched yet" (from
`transferClaimStatusByRowId`, so a complete one whose other leg is outside the
loaded window doesn't). Paging and the count badge count tiles; search and
the account filter keep a tile if any of its lines passes. Display only —
no claim, hash or match changes. An account's own Matched list shows one
account's lines, so it never doubles and isn't grouped.

"Recorded" is the page's name for a logged entry, whatever made it (a person,
an alert email or the bank feed); it replaced "User-inputted". It is no
longer in the section titles ("Needs a match", "Matched", "Kept without a
match"). Column labels sit once above each two-column review list
(`ColumnLabels`); below `md`, where tiles stack, the second half is set in by
a left rule instead of a label on every tile. History rows need no labels.

- Four independent counters: `homeMatchedVisible`, `homeClosedVisible`,
  `accountMatchedVisible`, `accountClosedVisible`. They reset to 15 when the set
  changes — on `[homeSearchQuery, homeAccountFilter]` and on `[activeTab]` —
  because a carried-over expansion applied to a different list shows an
  arbitrary number of rows.
- The section count badge reads `15 of 42` while paged (`pagedCountLabel`) and a
  plain total once fully shown. Empty-state branches still test totals, not the
  visible slice.
- **The review queues are deliberately not paged.** Bulk approve's "select all
  visible" reads the full `activeReviewRows`; capping it would silently narrow
  what a bulk approve acts on.
- **See more is the only way to older rows.** It first draws more of what is
  loaded; once that runs out and the server holds older matches, the same
  button fetches them (`loadOlderMatches`). `/match-cache` reports what the
  `since` watermark left out as `olderByAccount` (per account, the newest
  left-out row's date), so the page knows there is more, and a fetch goes back
  at least that far (`min(since − MATCH_CACHE_LOAD_MORE_DAYS, that date)`), so
  a press always brings rows in. The old separate "Load older matched rows"
  button and its "shown since <date>" line are gone. On All, older rows are
  looked for on the account filter's account, or on any.
- Rows are `HistoryRow`: one line from md up (one amount first, right-aligned
  so the cents line up down the list, then what was recorded, the bank line,
  account or category, date, ⋮), two on a phone beside the amount. Waiting for
  the bank rows lead with the amount the same way. Disconnect
  and Reopen live in the ⋮ instead of an orange icon on every row. A grouped
  transfer's ⋮ has one Disconnect per leg.

### State Groups

**Core match state**
```typescript
matchesByAccount: Record<string, MatchResult[]>
selectedAccount: AccountOption
activeTab: string
viewMode: "home" | "accountDetail"
```

**Sheet data**
```typescript
sheetExpenses: SheetRow[]
sheetTransfers: TransferRow[]
claimedRowKeys: Set<string>           // "sheetName:sheetRowId"
```

**Bank/Neon state**
```typescript
processedHashes: Set<string>
dismissalNotesById: Record<string, string>
bankHashesWithNeonClaim: Set<string>
transferClaimStatusByRowId: TransferClaimStatusByRowId
```

**User dismissals**
```typescript
userDismissedRowKeys: Set<string>
userDismissalNotesByEntryId: Record<string, string>
```

**Bulk approve**
```typescript
bulkFilter: BulkFilter              // "all" | "high_confidence" | "suggested" | "transfers"
bulkSelected: Set<string>           // bank tx IDs selected for bulk approve
bulkApproving: boolean
bulkError: string
```

**Scroll / UX**
```typescript
matchedSectionRef: RefObject<HTMLElement>   // ref to "Matched" section
shouldScrollToMatched: boolean              // triggers scroll after upload
```

**History paging** (see "Paged history lists")
```typescript
homeMatchedVisible: number        // All's "Matched" (counts tiles)
homeClosedVisible: number         // "Statement: Closed without a match"
accountMatchedVisible: number     // "{Account}: Matched"
accountClosedVisible: number      // "{Account}: Closed without a match"
```

**Maintenance buttons**
```typescript
rematching: boolean          // spinner on "Re-match"
removingDuplicates: boolean  // spinner on "Remove duplicate rows"
```

**In-memory CSV (ref, not state)**
```typescript
statementCsvRowsByAccountRef.current: Record<string, string[][]>
```
Used by `rematchAllStoredAccounts()` — survives re-renders without triggering them.

### Key `useMemo` Values

**`userInputtedEntries`** — combines expenses + transfers, marks each as "completed" if:
- **Expenses:** claimed to a bank hash, OR auto-matched by exact match, OR user-dismissed
- **Transfers:** `transferClaimStatusByRowId[rowId].isComplete` (all expected legs
  claimed), OR auto-completed, OR user-dismissed. `claimedRowKeys` is
  deliberately **not** consulted — see the transfer-claims route above. A
  partly-claimed transfer also carries `transferLegsClaimed` /
  `transferLegsExpected` and reads "1 of 2 legs claimed" in its detail line.

**`statementReviewRowsByAccount`** — bank transactions needing manual review (unmatched, suggested, questionable, transfer). Excludes `processed` unless disconnected. Also applies **count-based duplicate suppression**: a pending row is hidden when the same transaction identity (base hash, ignoring the `-N` suffix) already appears as a matched/closed row for that account — preventing the same bank transaction from showing in both the Unmatched and Matched sections. Count-based so genuine duplicate purchases (no resolved sibling) are still shown. (Note: this only suppresses against matched rows currently *loaded*; matched rows older than the match-cache window aren't loaded — see hash-change recovery in Gotchas.)

**`statementAutoMatchedRowsByAccount`** — `exact_match` rows with linked sheet entries (`hasLinkedUserInputtedEntry`).

**`statementCompletedRowsByAccount`** — rows in `processedHashes` that aren't in the review set and aren't `isProcessedWithoutNeonClaim`.

**`activeUserLinkedMatchedRows`** — matched rows for the active account that have a sheet entry or Neon claim (`hasLinkedOrClaimedEntry`).

**`activeStatementClosedOnlyRows`** — matched rows for the active account with no sheet link (processed, no claim — e.g., dismissed or hash from a previous session with deleted expense).

**`homeFilteredIncompleteRows`** — user entries without a matched bank transaction (left column of home view).

**`homeFilteredMatchedGroups`** — linked bank lines as tiles, a transfer's legs sharing one (`homeMatchedGroups`), after search/account filter.

---

## Key Handler Functions

### `handleApprove(match, userEntry?)`

- With `userEntry`: Links a specific sheet entry to a bank transaction
  - Validates amount match; POST `/claims` or `/transfer-claims`; POST `/processed`; records merchant memory
- Without `userEntry`: Auto-approves a suggested match
  - Opens transfer claim modal if match is a transfer; creates claim link if expense

### `handleBulkApprove(selectedMatches)`

- Generates `bulkActionId` UUID
- Calls individual approve logic per match, tagged with `bulkActionId`
- Surfaces partial failures in `bulkError`; clears `bulkSelected` on completion

### `handleDisconnectSheetLink(match)`

1. DELETE `/claims` and `/transfer-claims` for this bank hash
2. DELETE `/processed` for this bank hash
3. Call `rematchAllStoredAccounts()` to regenerate matches from stored CSV
4. Falls back to patching `matchType` to `"unmatched"` if no stored CSV available

### `handleSplitSubmit()`

- Links one bank transaction to multiple sheet rows
- Validates: all rows same type (all expenses OR all transfers); amounts sum to bank amount
- Creates one claim link per row

### `handleTransferClaimSubmit()`

- Claims a bank transaction as one leg of a transfer
- Triggers `rematchAllStoredAccounts()` after (expensive — re-runs `/match` for every stored account)

### `rematchAllStoredAccounts()`

- Iterates `statementCsvRowsByAccountRef.current`
- POST `/match` for each account with current sheet data + processedHashes
- Auto-approves any new `exact_match` with linked entries via `persistAutoClaim` (creates the claim link, not just the processed hash); skips rows whose hash already has a claim link
- POST `/match-cache` to persist updated results

### `onDrop(files)`

1. Parses CSV with PapaParse, then POSTs to `/csv-rows` **`merge` mode** — the server identity-merges with stored rows, persists the replaced set, and returns `mergedCsv` (the client no longer merges or hashes; the old client-side `mergeCsvRowArrays`/`csvRowDedupeKey` were removed)
2. Generates `csvUploadId` UUID for audit grouping; sets `statementCsvRowsByAccountRef.current[account] = mergedCsv`
3. Fetches fresh sheet data + all Neon state (processed hashes, claims, dismissals)
4. POST `/match` with `mergedCsv` + fresh sheet data
5. Auto-approves all new `exact_match` rows via `persistAutoClaim` (POST `/claims` to create the claim link **and** mark processed, with `csvUploadId`); skips rows whose hash already has a claim link. **Critical:** auto-match must create a claim link, not just a processed hash — a processed-but-unclaimed hash short-circuits to `matchType: "processed"` on the next match run and resurfaces as "No candidate match".
6. `setMatchesByAccount` with new results; `setShouldScrollToMatched(true)` triggers scroll to matched section
7. POST `/match-cache` to Neon (CSV rows were already persisted by the merge in step 1 — no separate `/csv-rows` save)
8. `setProcessedHashes`, `setBankHashesWithNeonClaim`, and `setClaimedRowKeys` updated with auto-approved hashes / claimed rows
9. POST `/uploaded-files` with file name **and `bankHashes`** — derived from the merge's `incomingKeys` (this file's rows only, `id:` keys with the prefix stripped), so the file can later be selectively cleared without touching other statements

### `handleDisconnectSheetLink(match)`

1. Confirms, then DELETEs `/claims`, `/transfer-claims` and `/processed` for the
   bank hash
2. **Records the unlinked pairs to `/rejected-matches`** — from the DELETE
   responses' `deletedLinks`, not from the client's render state, which can be
   stale or hold a match restored from a claim link
3. Then re-reads claims/transfer-claims and calls `rematchAllStoredAccounts()`

**Order is load-bearing.** The rejection must be recorded *before* the rematch:
the rematch auto-claims whatever `findMatches` returns, and without the rejection
it re-picks the row just detached. A failure to record throws rather than falling
through silently — a silent no-op here is precisely the bug this fixed.

### `handleRematchFromSheet()`

- Confirms, then calls `rematchAllStoredAccounts()` (re-matches every stored account against the current sheet, `replace`-saving the match cache)
- Used to pick up sheet expenses added after upload, or to rebuild the view after a hash-change re-key

### `handleRemoveDuplicateRows(accountName)`

- Confirms, then `POST /dedupe`; removes the returned `removedHashes` from `matchesByAccount` and updates `statementCsvRowsByAccountRef` with the returned cleaned rows
- Reports how many rows were removed

### `handleClearFile(accountName, fileName)`

- Shows a browser `confirm` dialog; on confirm calls DELETE `/api/reconciliation/uploaded-files`
- Receives `clearedHashes: string[]` and the account's remaining `rows` from the API
- Surgically removes cleared hashes from `processedHashes`, `matchesByAccount`, and `bankHashesWithNeonClaim` state (no full rematch needed)
- Replaces `statementCsvRowsByAccountRef.current[accountName]` with the returned rows — a stale ref would feed the cleared rows back into the next re-match
- Removes the file from `uploadedFilesByAccount`
- UI: the bin beside each file in the account card's ⋮ → Statements

### `handleEditEntrySubmit()` / `handleDeleteEntrySubmit()`

Edit and delete a **logged entry** (not a bank row), reached from the ⋯ menu on a
user-inputted review row.

- Edit PATCHes `/api/transactions/[id]` with **only the changed fields** (date,
  amount, category, description — category is expenses-only), replaces the row in
  `sheetExpenses`/`sheetTransfers` with the server's response, then calls
  `rematchAllStoredAccounts()` because date and amount both feed the matcher.
- Delete DELETEs the same route and drops the row from local state, then
  re-matches. The route deliberately does not cascade into reconciliation tables;
  that's safe here because both actions are only offered on **incomplete** rows,
  and `isCompleted` is true for anything claimed or dismissed — so no claim link
  or dismissal can point at the row being edited or removed.

### Row actions (⋯ menu)

Both review lists — home "Needs a match" and the account-detail "To review" —
show one visible button and fold the rest (quick add, edit, dismiss, delete)
into `RowActionMenu`:

- **Link** when a suggestion is shown beside the row: it is `handleApprove`
  on that suggestion, exactly what ⋯ → Approve match / Claim transfer leg used
  to do, so it saves at once (a transfer from an entry claims its leg with 2
  expected legs). Claim then moves into the menu (*Pick a different line* /
  *Claim other entries*). In the account view, `hasSuggestion` uses the same
  tests that choose what the right column shows.
- **Claim** when there is none.

The menu's `busy` prop drives the row spinner. On a phone the second half of a
tile is set in by a left rule instead of a "Recorded" / "Bank transaction"
label on every tile.

The page header uses the same component for its page-level actions, so the two
read as one control family. It passes no `busy` — every header action just opens
a modal.

**"Keep entry without a match"** (home review list) is a user dismissal under
another name, one click with a fixed note (`KEPT_WITHOUT_MATCH_NOTE`) instead of
the old note modal. It is for an entry no single statement line lines up with:
it leaves the review list, still counts in the budget (the budget never reads
dismissals), and a statement-backed balance treats it as covered rather than
counting it twice. The home section that lists them is "Kept without a match",
with a per-row **Undo** (`DELETE /user-dismissals`); notes from older
dismissals still show there.

### `handleQuickAddSubmit()`

Creates a logged expense straight from an unmatched bank line, then claims it.

**The new expense takes `tx.accountName`, never `selectedAccount`.** Quick Add is
reachable from the All view, where `selectedAccount` is the literal string
`"All"` — and `insertTransaction` stores the account it is handed without
checking it against `financial_accounts`, so the expense landed on an account
that does not exist: it moved no balance and rendered as "All", since `labelFor`
passes non-UUIDs through untouched rather than showing "Unknown account". Quick
Add always starts from a bank line, so `tx.accountName` is always present and is
by definition the account the money moved in.

### `recordMerchantMemory(match, userEntry?)`

- Computes fingerprint from bank transaction description + amount
- POST `/api/reconciliation/memory` to upsert and increment `confirmed_count`
- Called from `handleApprove`, `handleSplitSubmit`, `handleTransferClaimSubmit`

---

## Key Workflows

### Standard Reconciliation

1. Select account from dropdown (switches to account detail view)
2. Upload bank CSV (drag-and-drop)
3. High-confidence transactions auto-match (`exact_match`); page auto-scrolls to "Matched"
4. Review remaining rows in the "To review" section
5. Approve suggested matches individually or use Bulk Approve
6. Dismiss bank transactions that need no sheet entry (fees, refunds)
7. All rows become processed and appear in "Matched" or "Closed without a match"

### Bulk Approve

1. Accumulate review rows; select filter chip (e.g., "High confidence")
2. "Select all visible" → "Approve N selected"
3. All selected rows get claim links created atomically with a shared `bulkActionId`
4. Partial failures shown inline; successful rows disappear from review

### Merchant Memory Auto-Claim

1. Claim Netflix-$15.99 manually once → `confirmed_count = 1`
2. Claim it again the next month → `confirmed_count = 2`
3. Next month's upload: the transaction is auto-claimed at match time, never enters review
4. Open Memory panel to view or delete entries

### Split Claim

1. One bank transaction covers multiple sheet expenses (e.g., $200 + $300 = $500)
2. Open split modal, select both expense rows
3. System validates totals match; creates two claim links under same bank hash

### Transfer Claim (2-leg)

From the **bank side** (account detail), one leg at a time:

1. User records a $1000 transfer Checking → Savings
2. Upload Checking CSV: `-$1000` → matches transfer, claim leg 1 (`expectedLegs=2`)
3. `rematchAllStoredAccounts()` runs
4. Upload Savings CSV: `+$1000` → matches same transfer, claim leg 2
5. Transfer status: `claimedCount=2`, `isComplete=true`

From the **all page** (entry side), both legs in one pass:

1. Click the transfer in "Needs a match" (⋯ → Pick a different line, or Claim)
2. Pick the outgoing bank line → **Link statement** → choose **2 legs**
3. Leg 1 saves and the modal stays open at `legStage: 2`, headed "Leg 1 linked —
   now pick the other side". The candidate list drops leg 1 (now processed and
   claimed) and filters to the opposite sign
4. Pick the incoming line → **Link second leg**. No legs prompt this time; the
   count was settled in step 2

Between steps 2 and 4 the transfer is genuinely half-claimed and reads
`1 of 2 legs claimed` in its review tile. **Closing the modal there is safe** —
leg 1 is already persisted and the entry stays in review. Reopening it goes
straight to `legStage: 2`.

### Disconnect & Re-reconcile

1. Wrong claim exists; click disconnect (orange icon on matched row)
2. System removes claim + unmarks processed
3. `rematchAllStoredAccounts()` re-runs all stored CSVs against current sheet state
4. Bank row reappears in review with updated candidates

### Activity Log & Undo

1. Open **⋮ → Activity** in the page header to open the activity log modal
2. Log loads last 30 days of actions on first open
3. Each action has an "Undo" button (greyed if already reverted)
4. Undoing a `claim_create` removes the claim link and unmarks processed
5. Undoing a `processed_create` removes the hash from `processed_transactions`

### Clear a Specific File

1. Account card ⋮ → Statements → the bin beside the file
2. Browser confirm dialog
3. DELETE `/api/reconciliation/uploaded-files` deletes that file's stored CSV rows plus all claim links, transfer claims, processed markers, dismissals, and cache entries for its bank transactions. Transactions another uploaded file also covers are kept
4. The file leaves the list; its transactions leave the account entirely
5. Re-upload a corrected file to reconcile it from scratch

### Re-match an Account Against the Current Sheet

Use when you added/edited sheet expenses *after* uploading a statement, so the cached matches are stale and bank lines sit in "Unmatched" despite having a matching expense.

1. Open the account; its card's ⋮ → **Re-match**
2. `rematchAllStoredAccounts()` re-runs `/match` for every stored account against the current sheet and `replace`-saves the cache
3. Exact same-day matches auto-link; the rest become suggested matches → clear them with Bulk Approve (Suggested filter)

### Remove Already-Reconciled Duplicate Rows

Use when overlapping legacy uploads left duplicate copies of already-matched transactions in "Unmatched".

1. Open the account; click **Remove duplicate rows**
2. `POST /dedupe` drops unresolved CSV rows whose identity already has a resolved sibling (count-based) and clears their match-cache entries
3. The duplicates leave the Unmatched section; genuine still-unmatched transactions remain

### Recovering Orphaned Records After a Hash Change

When a `cleanBankDescription`/hash change orphans claim/processed records (reconciled transactions reappear as "Unmatched / No candidate match"), re-key the old hashes to the current ones instead of clearing:

1. Confirm scope with a read-only check: for each account, parse stored `csv_rows` with the **current** `mapBankRowsToTransactions` (current hashes) and with the **old** module version (`git show <pre-change-commit>:services/reconciliationService.ts`) to get old hashes; align old→new by the shared `tx.raw` row reference. Count how many `claim_links.bank_hash` / `processed_transactions.hash` are orphaned vs recoverable. (Top-level await isn't supported under tsx's cjs transform — wrap the script in an `async main()`.)
2. Re-key (one-off `tsx` script against `DATABASE_URL`): for each unambiguous old→new pair, `UPDATE` the hash in `reconciliation_claim_links`, `processed_transactions`, `reconciliation_transfer_claim_links`, `reconciliation_statement_dismissals`. **Conflict-safe:** if the new hash already exists in a table, `DELETE` the redundant old row instead of updating (avoids PK/unique violations). Wrap each account's writes in `sql.transaction([...])` so it's atomic and idempotent (re-runnable).
3. Have the user click **Re-match** so the cache rebuilds and the re-keyed claims restore as `exact_match`.

This was used to recover WF Checking (92 claims + 101 processed, 0 ambiguous mappings) without re-doing any reconciliation. Hash inputs are unchanged by the re-key, so going forward records stay valid.

---

## Important Invariants & Gotchas

- **Hash stability is critical.** All existing Neon records key off SHA256(date|amount|cleaned-description). The cleaned description now includes `#NNNN` suffix tags for stripped long digit sequences (e.g., `"DELTA #9836"`). Any change to `cleanBankDescription` changes hashes and **orphans** existing claim/processed/transfer-claim/dismissal records — they point at hashes the current parser no longer produces. Symptom: transactions you already reconciled reappear in "Unmatched" with "No candidate match" (the linked sheet expense is still flagged claimed, so it's excluded from the matching pool). **Prefer re-keying over clear/Reset** so months of work aren't lost — see "Recovering orphaned records after a hash change".

  Known incident: commit `d1077b9` changed `cleanBankDescription` (long digit sequences went from *removed* → tagged `#NNNN`). This only affected Wells Fargo descriptions (the long auth codes) and orphaned ~92 WF Checking claims + ~101 processed records, recovered by the re-key below.

- **One expense row per claim.** `UNIQUE(user_id, sheet_name, sheet_row_id)` on `reconciliation_claim_links`. Attempting to link the same logged row to two bank hashes returns 409.

- **`findMatches` requires `processedHashes` from the caller.** It used to fall back to reading `processed_transactions` itself; that read was not user-scoped, so it could have marked one user's bank rows processed using another's hashes. The fallback is deleted and the option is required — never reintroduce a database read inside `reconciliationService`.

- **`tabAccounts` merges two independently-loaded sources, so it must depend on
  both.** It is `activeAccounts` (from `AccountsContext`, which waits on the
  session) plus any account id still holding stored matches. Its memo listed only
  `matchesByAccount`, so whichever fetch finished *last* decided the list: when
  `/api/accounts` lost that race the memo kept its empty snapshot and Statement
  Accounts showed only accounts with cached matches, until something else moved
  `matchesByAccount`. Symptom: "some of my accounts are missing until I refresh".

  The `if (neonStateLoading || accountsLoading)` gate does **not** protect
  against this — hooks run before an early return, so the memo still computes
  and caches during the loading renders.

  **There is no ESLint config checked in**, so `react-hooks/exhaustive-deps`
  never runs in CI or `next lint`. To sweep for more of these:

  ```bash
  npx eslint --no-eslintrc     -c <(echo '{"parser":"@typescript-eslint/parser","parserOptions":{"ecmaFeatures":{"jsx":true}},"plugins":["react-hooks"],"rules":{"react-hooks/exhaustive-deps":"warn"}}')     --ext .tsx,.ts app contexts components
  ```

- **`idForTx()` must key on the raw account id, never `labelFor()`.** It is the universal client-side row key: React keys, modal targets, dismissal notes, bulk selection. Keying on the display name would silently detach all of that the moment someone renames an account.

- **Deleting an account never un-matches anything.** `DELETE /api/accounts/[id]` sets `deleted_at` and leaves every reconciliation row intact. `AccountsContext.byId` therefore includes deleted accounts so `labelFor` still resolves them, while `accounts`/`activeAccounts` exclude them from pickers. A hard delete would have to cascade through nine tables and discard months of matching.

- **Changing an account's CSV mapping invalidates its match cache.** The mapping determines each row's hash, so cached `MatchResult`s become meaningless. `PATCH /api/accounts/[id]` clears `reconciliation_match_cache` for that account whenever `csvProfile` is supplied.

- **One bank hash per transfer leg.** `UNIQUE(bank_hash)` on `reconciliation_transfer_claim_links`. The same `transfer_sheet_row_id` appears twice (two legs).

- **Never pair transfer legs by amount sign.** Use `claimedAccounts` — the legs
  are on two different accounts, full stop. Sign says nothing across accounts (a
  checking outflow and a credit-card payment both parse negative), and neither
  does flow direction, because that leans on `outflow_is_positive`, which
  detection only guesses. See the transfer-claims route above for the two
  attempts this replaced.

- **`outflow_is_positive` is a guess, not a fact.** `detectCsvProfile` sets it
  `true` for every debit/credit-column file, but `mapBankRowToTransaction`
  already normalizes those columns (debit → positive, credit → negative), so the
  flag really answers "is the debit column the money-out column?" — and banks
  disagree. AF Checking is a debit/credit file whose deposits parse positive, so
  its detected `true` is wrong. The CSV mapping preview now colours by direction,
  which makes a wrong flag visible: outflows show green.

- **Transfer claim triggers full rematch.** `handleTransferClaimSubmit()` calls `rematchAllStoredAccounts()` which hits `/match` once per account. Expensive with many stored accounts.

- **Ambiguous clusters never auto-match.** Two transactions with same amount, similar description, within 1 day — both require manual review regardless of confidence.

- **`processedHashes` prevents rematch loops.** When `rematchAllStoredAccounts()` calls `/match`, it passes current `processedHashes`. The match route skips these, preventing already-resolved transactions from re-entering review.

- **`lib/activityLog.ts` is server-only.** It imports `randomUUID` from Node.js `crypto`. Never import it in client components or browser-executed code. Merchant fingerprinting uses `lib/merchantFingerprint.ts` instead, which has no Node.js deps.

- **`lib/merchantFingerprint.ts` is browser-safe.** Generates fingerprints without `crypto`. Can be imported by both `page.tsx` and server-side routes.

- **Match route restores claims before running algorithm.** Bank hashes that have Neon claim links are pulled out and returned as `exact_match` before `findMatches()` runs. Only unclaimed transactions go through the algorithm. This means re-uploading the same CSV after a session always shows the same matched state.

- **Wells Fargo year boundary.** Date derivation from description handles Dec→Jan wraparound. `PURCHASE AUTHORIZED ON 12/31` in a January posting date → assigned to prior year.

- **Neon HTTP driver chunk limit.** Bulk inserts use `NEON_SAVE_CHUNK_SIZE` to split large arrays across multiple per-row transactions, working around the Neon serverless HTTP driver's payload limits.

- **Amount sign convention.** Bank amounts are signed: negative = debit/outgoing, positive = credit/incoming. Sheet expense amounts are always positive. Transfer amounts are positive; directionality comes from `transferFrom`/`transferTo`.

- **CSV merge strategy (server-side, identity-based).** New uploads are merged on the server (`POST /csv-rows` `merge` mode) by **transaction identity** (date+amount+description), not by full raw row. Re-importing an overlapping statement collapses the repeated transaction onto its existing copy even when a non-identifying column (e.g. running balance) differs; genuine duplicate lines within one file are still kept (distinct occurrence-disambiguated hashes). The client no longer merges/hashes (the service is not browser-safe). See "Transaction Identity & CSV Dedup". Legacy duplicates already in storage are not auto-collapsed — use **Remove duplicate rows** / `POST /dedupe`.

- **`isProcessedWithoutNeonClaim`** — returns true if a bank hash is in `processedHashes` AND not in `bankHashesWithNeonClaim` AND not dismissed. These rows appear in the review section (not matched), flagged as needing re-reconciliation.

- **Auto-match must create a claim link, not just a processed hash.** `findMatches` short-circuits any hash already in `processed_transactions` to `matchType: "processed"` *before* the amount-scoring step (to prevent rematch loops). So a transaction that is processed-but-unclaimed (orphaned) never gets a suggested/auto match again — it shows in review as "No candidate match", and its sheet expense stays unclaimed. Auto-approval therefore goes through `persistAutoClaim` (POST `/claims` + processed), not bare `persistProcessedHash`. Symptom of the old bug: auto-matched rows looked matched in the upload session (in-memory `exact_match`) but degraded to orphaned "processed / No candidate match" after a reload or re-match because no claim link was ever persisted. Manually-approved rows were unaffected (they always created claims). Repair for legacy orphans: back-fill claim links for the amount-matched row, or clear the stale `processed_transactions` markers so the matcher re-suggests them.

- **Auto-scroll after upload.** `setShouldScrollToMatched(true)` is set in `onDrop` after `setMatchesByAccount`. A `useEffect` watching `shouldScrollToMatched` fires `matchedSectionRef.current?.scrollIntoView()`. This ensures the "Matched" section is visible even when the review section is empty (all transactions already reconciled).

- **WF legacy bucket.** The `LEGACY_WF_PROFILE_BUCKET` key ("Wells Fargo") may appear in `matchesByAccount` from old cached data. `mergeWellsFargoBucketIntoChecking()` merges these rows into "WF Checking" on load and on state changes.
