# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev      # Start dev server at http://localhost:3000
npm run build    # Production build (also runs typecheck)
npm run start    # Run production build
node scripts/check-schema.mjs   # Verify the DB matches docs/neon-setup.sql
node --env-file=.env.local scripts/verify-alpaca.mjs [SYMBOLS]   # live-price feeds (needs ALPACA_* keys)
```

```bash
npm run demo:seed   # (re)fill the DEMO database from .env.demo.local — never .env.local
npm run dev:demo    # the app on :3100 against the demo database, real keys blanked
```

```bash
npm test                         # Vitest: pure email-sync modules (parsers, merchantKey, decide…)
npm run email:post -- <fixture>  # POST a fixture email to /api/ingest/email (needs STASH_TOKEN)
npm run email:export -- <gmail_message_id>   # scrub a real alert into a parser fixture
npm run email:reparse -- --parser <id> [--apply]  # dry-run current parsers over stored events
npm run email:link-venmo-payers [-- --apply]  # link past received Venmo payments to their sender (Rules → Money in)
```

`npm test` covers only the pure email-sync modules (`lib/email/**/*.test.ts`),
the bank feed's mapping, decisions, balances and investment holdings
(`lib/plaid/*.test.ts`), live prices (`lib/quotes/*.test.ts`), Sync
status's tallies (`lib/syncStatus.test.ts`), the dashboard's budget-load
retry rule (`lib/budgetLoad.test.ts`), months, years and budgets across them
(`lib/period.test.ts`, `lib/budgets.test.ts`), category splits
(`lib/splits.test.ts`), household budget categories
(`lib/categories.test.ts`), that no page uses a native dropdown or date picker
(`lib/styleGuide.test.ts`), what the demo refuses
(`lib/demo.test.ts`) and Net Worth's buckets, history rebuild and chart
(`lib/netWorth/*.test.ts`);
everything else is verified manually in the browser. There is **no ESLint**
(it was never configured, and was removed with its vulnerable deps — see
`docs/security.md`); `next build` is the real typecheck gate.

**`AUTH_URL` is pinned to `http://localhost:3000`.** If port 3000 is taken,
`next dev` silently falls back to 3001 and magic-link callbacks break. Stopping
the `npm` wrapper often leaves the `next dev` child alive holding the port, so
check for orphans before assuming a restart worked.

**`npm run dev` listens on localhost only** (`-H localhost`), so nothing else on
the network can reach a dev server (Next has shipped network-reachable bugs,
one Windows-only — `docs/security.md`). Run `npx next dev` without `-H` if you
ever need it on the LAN.

## Environment Setup

Copy `.env.example` to `.env.local` and populate `DATABASE_URL`, `AUTH_SECRET`,
`AUTH_URL`, and the Gmail SMTP vars. `EMAIL_SERVER_PASSWORD` must be a Gmail
**App Password** (needs 2-Step Verification), not an account password.

**Run `docs/neon-setup.sql` once against a fresh Neon database before first
sign-in** — sessions live in that database, so nothing works until it exists.
That file is the single source of truth for the schema; API routes no longer
create tables at request time.

For a database created from an older copy of that file, apply everything in
`docs/migrations/` in order. `scripts/check-schema.mjs` names the migration to
run when it finds a missing column or index.

`NEXT_PUBLIC_SHORTCUT_ICLOUD_URL` is optional and read **client-side**, so it is
inlined at build time — changing it needs a rebuild, not a restart.

The `PLAID_*` variables are optional and server-side (`docs/plaid-setup.md`).
**Never swap `PLAID_TOKEN_KEY` without re-encrypting** — it encrypts every
stored access token, so a bare swap strands every bank (even Disconnect needs a
readable token). Rotate with `scripts/rotate-plaid-token-key.mjs`
(`docs/security.md`).

## Architecture

**Stash** is a multi-user Next.js 15 (React 19) personal finance dashboard. All data lives
in **Neon Postgres** — transactions, budgets, accounts, reconciliation state,
and Auth.js sessions. There are no external data systems. (Transactions used to
live in Google Sheets, and there was a SnapTrade brokerage integration; both are
fully retired.)

### Non-negotiable invariants

These are the rules that keep the app correct. Break one and the damage is
silent and expensive.

1. **Every table holding user data carries `user_id`, prepended to its primary
   key and to every UNIQUE constraint.** Every query filters on it — including
   inside `NOT EXISTS` subqueries, and especially every `DELETE`.
   (`household_invites` is the one exception: it describes a relationship
   between two users rather than data inside a scope, so it keys on
   `owner_user_id`.)
2. **`user_id` is never read from a request body or query string.** It comes
   from `requireUser()` only. The reconcile page splits one logical save across
   many independent HTTP requests, so identity is re-derived per request.
3. **`requireUser()` returns two ids and they are not interchangeable.**
   `userId` is the *data scope*; `actorId` is the *person*. In a shared
   household they differ. Every query over user data filters on `userId` —
   putting `actorId` in a `WHERE` would partition the household and hide one
   spouse's rows from the other. `actorId` is for attribution
   (`transactions.entered_by`), for `/api/tokens`, and for `/api/household`.
   Nothing else. See "Household sharing" below.
4. **Reconciliation hashing is frozen.** `generateTransactionHash`,
   `cleanBankDescription`, `parseBankAmount`, `normalizeDateOnly` and
   `disambiguateHashes` must not change. Claims, processed markers, dismissals
   and the match cache are all keyed to those hashes across ten tables — two of
   them inside JSONB (`reconciliation_uploaded_files.bank_hashes`,
   `activity_log.payload`). `app/reconcile/CLAUDE.md` documents an incident
   where a one-line change to `cleanBankDescription` orphaned ~92 claims.

   **`findMatches` and its scoring helpers are a weaker rule: stable by
   default, changeable deliberately.** Nothing is keyed to a score, so a change
   here orphans no data — it changes which rows auto-match, which silently
   rewrites the user's review queue. Never touch the scoring math, thresholds
   or `scoreCandidate` as a side effect of another change. Adding a *candidate
   filter* is the sanctioned kind of change: `rejectedPairs` (see "Rejected
   matches" below) removes pairs from consideration before scoring and alters
   no hash and no score. The same-account auto-match gate (an expense logged to
   another account is only ever *suggested*) and the 10-day merchant-memory
   window were deliberate changes of this kind — see `app/reconcile/CLAUDE.md`.
5. **`findMatches` requires `processedHashes` from the caller.** It must never
   read them itself — such a read would not be user-scoped.
6. **Deleting an account is a soft delete.** Reconciliation rows reference
   accounts by id; hard-deleting would either orphan that history or force a
   cascade that throws away months of matching. See "Accounts" below.
7. **`merchantKey` (`lib/email/merchantKey.ts`) is near-frozen.**
   `merchant_aliases` is keyed by its output, so changing what it returns makes
   every known merchant look new and re-asks everything. A change must bump
   `MERCHANT_KEY_VERSION` and ship `scripts/rekey-merchant-aliases.mjs`
   (recompute from `example_raw` + `email_events.parsed->>'merchantRaw'`) in the
   same commit. It is separate from `cleanBankDescription` and
   `generateMerchantFingerprint`, which stay frozen for reconciliation.
8. **Email ingest rules.** `/api/ingest/email` never 5xxs on a parse (a parser
   bug becomes `unparsed`; a 5xx would make the poller retry it every minute
   for a week). No route ever logs a request body or selects
   `raw_text`/`raw_html` — bank email stays in the database — and a caught
   error is logged as `errorMessage(err)` (`lib/logError.ts`), never the
   object, whose Postgres `detail` quotes row values. Follow-up alerts
   never change the amount of a row claimed in reconciliation. See "Email
   sync" below.

### Data Flow

- All pages are client components fetching internal API routes (`/api/*`)
- Dynamic route handlers take `context: { params: Promise<{ id: string }> }`
  and read `(await context.params).id` (Next 15); client pages use
  `useParams()`, never a `params` prop
- `/api/transactions` — expenses, income and transfers (replaced `/api/sheets`)
- `/api/accounts` — user-defined accounts and their CSV parsing profiles;
  `PATCH` with `{ order }` sets `sort_order` (drag-to-reorder)
- `/api/accounts/[id]/csv-preview` — mapping detection + live parse preview
- `/api/budget` — monthly budgets as JSONB, one row per user. `PATCH` saves one
  month; the old whole-store `PUT` is refused (see "Budget Logic")
- `/api/categories`, `/api/categories/[id]`, `/api/categories/undo` — the
  household's budget categories. Session only, `userId`. See "Budget categories"
- `/api/reconciliation/*` — bank CSV matching state
- `/api/reconciliation/feed-accounts` — accounts a bank connection feeds;
  Reconcile matches their Plaid lines as statement rows with no upload (`/match`
  reads the lines itself — see `app/reconcile/CLAUDE.md` "Bank feed as a statement")
- `/api/reconciliation/rejected-matches` — pairs the user disconnected; the
  negative signal that makes Disconnect stick
- `/api/reconciliation/statement-balances` — per-account statement totals that
  balances are built from, plus each bank connection's stored balance
  (`bankBalances`); see "Balances" below
- `/api/sync-status` — what alert emails and the bank feed each caught, per
  account, for `/sync-status`. Session only, `userId`; event metadata and
  decision summaries only, never a body
- `/api/net-worth/history` — Net Worth Over Time: one point per day,
  snapshots where recorded, a rebuild between. Session only, `userId`. See
  "Net Worth" below
- `/api/ingest` — iOS Shortcut writes, **bearer token only**, no session
- `/api/ingest/accounts` — the account list for the Shortcut's picker, so it can
  send a real `financial_accounts.id` instead of baking UUIDs in. Also
  **bearer-only**. Scopes on `userId`
- `/api/ingest/email`, `/api/ingest/email/heartbeat` — the Gmail poller.
  **Bearer-only**, and only with a `purpose = 'email'` token. These four routes
  are the whole bearer surface: `requireUser(req, { bearerPurpose })` puts the
  purpose in `identityFromBearer`'s WHERE, so a Shortcut token can't post email
  and an email key can't log transactions through `/api/ingest`
- `/api/plaid/*` — bank connections (Plaid). Session only, `userId`; a
  connection feeds the household's data, like an account. **`/api/plaid/webhook`
  is public** and is a hint, never data: it takes only Plaid's `item_id` and
  then pulls from Plaid with Stash's own secret, throttled. **`/api/plaid/tick`**
  (the scheduler) is public the same way — it takes nothing from the request
  and every connection is throttled in the database — and bearer-checked
  once `PLAID_TICK_SECRET` is set. It also takes Net Worth's daily snapshot.
  See "Bank feed" and "Net Worth"
- `/api/email-sync/*`, `/api/categorize`, `/api/merchants` — email-sync
  status, the To categorize queue and merchant rules. Session only, `userId`
- `/api/push/*`, `/api/notifications/prefs` — devices and per-account
  notification opt-ins. Session only, scope on **`actorId`** (see below)
- `/api/tokens` — ingest token management, **session only**, never bearer.
  Scopes on `actorId`, not `userId` — see "Household sharing"
- `/api/household` — who shares this Stash; invite, rename yourself, remove.
  Plus `/accept` and `/leave`. All scope on `actorId`

### Auth

Auth.js v5 (`auth.ts`) with the Neon adapter and database sessions; magic-link
email over Gmail SMTP. 90-day sessions, slid once a day.

**The email carries a typeable code as well as a link.** An installed iOS PWA
has its own cookie jar: tapping the link opens Safari, so the session lands
there and the home-screen app stays signed out, with no way to transfer it.
Entering the code on `/signin/check-email` runs the callback inside the app
instead. The code **is** the Auth.js verification token
(`generateVerificationToken`), not a parallel credential, so it inherits the
same hashed-at-rest storage, 15-minute expiry and single use as the link.
`lib/signInCode.ts` documents why it's 8 chars from a 32-char alphabet rather
than 6 digits.

`lib/signInEmail.ts` renders the email **light-first** on purpose: Gmail's dark
mode force-inverts messages that don't declare color-scheme support, and its
inversion is tuned for light designs — a dark-built email came out washed out.

`middleware.ts` only checks for a session *cookie* — it runs on the Edge
runtime and database sessions need a DB read, so **middleware is UX, not
security**. The real check is `requireUser()` inside each Node route handler.

**Security headers** are set for every path in `next.config.js` (framing
refused, `nosniff`, Referrer- and Permissions-Policy, no `X-Powered-By`);
Vercel adds HSTS. The CSP is `frame-ancestors` only, on purpose: a script
policy needs nonces and Plaid Link's hosts. Secrets, rotation steps and the
open dependency advisories are in `docs/security.md`.

The root layout calls `auth()` and seeds `<SessionProvider>`, so `useSession()`
is populated on first client render and cache readers can key by user id
synchronously without an empty flash.

### Household sharing

Two people (realistically a couple) can share one Stash, each with their own
email, sign-in and iOS Shortcut token.

There is **no household table and no household id**. `user_id` keeps its
meaning as "the data scope", and that scope is simply the owner's user id.
`users.data_owner_id` points a member at the owner; `requireUser()` resolves it
into `ApiUser.userId` and nothing else in the app is aware. That is why adding
this touched no reconciliation code and no `WHERE` clause.

- **It costs nothing per request.** The Auth.js adapter does `SELECT *` and
  database sessions re-read `users` every request, so `data_owner_id` arrives on
  the session for free *and* can't go stale — an accepted invite is live on the
  next request, with no sign-out.
- **Exactly one level deep.** `/api/household/accept` refuses to attach to a
  user who is themselves a member, so no query walks a chain.
- **The Shortcut needed no changes.** `user_tokens.user_id` is the *actor*, and
  `identityFromBearer` joins through to `data_owner_id` for the scope. Each
  person's own token therefore attributes correctly by itself.
- **`/api/tokens` scopes on `actorId`.** Tokens belong to a person, not a
  household. Scoping it on `userId` would let each spouse revoke the other's
  Shortcut *and* would destroy attribution. There is a large comment saying so;
  don't "fix" it. **`/api/push/subscriptions` and `/api/notifications/prefs`
  follow the same rule** — `push_subscriptions.user_id` and
  `notification_prefs.user_id` hold the actor, because a phone belongs to a
  person. The push fan-out reaches the household through a `users` join, so
  someone removed from the household stops getting pushes with no other change.
- **Invites are email-bound.** The token alone is never sufficient — acceptance
  also requires being signed in as the invited address, so a forwarded email
  can't be redeemed by whoever receives it.
- **v1 refuses to merge.** If the invitee already has data of their own,
  acceptance fails loudly rather than orphaning it (joining would repoint every
  read at the owner's scope).
- **Removing someone deletes nothing.** `data_owner_id` goes back to NULL; the
  user row survives, so `entered_by` keeps resolving.
- **Deleting an owner would cascade the whole household.** There is no
  delete-account UI, so this is currently only a hazard to be aware of.

Attribution is `transactions.entered_by` (WHO logged it) versus `user_id`
(WHOSE data it is). It is **display-only** and must never appear in a `WHERE`.
Names surface in exactly one place: the reconcile page's `subtitle`, after the
date. The server suppresses `enteredByName` unless the scope is actually shared
*and* that person set a name, so a solo Stash is byte-identical to before and
there is no fallback to a guessed name.

UI lives in `HouseholdPanel` (chrome-free body), rendered on **Settings →
Account** (`/settings/account`). See "Settings" below for how it is reached.

### Settings

`/settings` is eight equal cards (two columns on the web, one on a phone), each
opening its own page: **Account** (`/settings/account`: name, sharing,
sign-out), **Categorize** (`/categorize`), **Budget Categories**
(`/settings/categories`, also the pencil on the Budget table), **Merchant
Rules** (`/rules`),
**Notifications**
(`/settings/notifications`), **Bank connections**
(`/settings/bank-connections`, where Plaid's OAuth return lands), **Email
sync** (`/settings/email` — `/settings/email-sync` is the older Email
activity page) and the **iOS Shortcut** (`/settings/shortcut`). Each page
is `SettingsSubpage` around the existing panel, and nothing else lives here.
Email sync and Notifications were added deliberately with email transaction
sync (`docs/email-sync-plan.md` C22), Bank connections with the Plaid feed;
the iOS Shortcut card moved here from New Expense; merchant rules got their
own page (`/rules`). (Accounts live under Reconcile;
an older, broader `/settings` was deleted before the multi-user migration —
this is not a revival of it.)

Settings is one of the four sections (see "Navigation"), so it is a tab in
the installed app's bottom bar. That tab is load-bearing: `Sidebar` is
`standalone:hidden`, so in the installed PWA the bottom bar is the *only* way
here. Don't take Settings out of it without giving the PWA another route in.

Sign-out appears both on Settings → Account and in the sidebar deliberately: the sidebar is the
desktop habit and doesn't exist in the PWA. Both render `SignOutButton`, so the
client-cache purge — and unsubscribing this device's push subscription — can't
be implemented in one and forgotten in the other.

### Email sync

Bank, card and Venmo alert emails land in a dedicated Gmail inbox; an Apps
Script (`apps-script/`) posts each one to `/api/ingest/email`. Plan of record
and rationale: `docs/email-sync-plan.md`. Setup: `docs/email-sync-setup.md`.

- **Store, then process.** Every email is written to `email_events` first.
  `received` is the only non-terminal status — a retry of a `received` event
  re-processes it, and the partial unique index
  `(user_id, email_event_id)` on `transactions` stops a re-process from
  double-inserting.
- **Raw bodies are kept 90 days** (`lib/retention.ts`, run from the poller
  heartbeat). After that a terminal event's `raw_text`/`raw_html` are NULL and
  everything else stays, `body_sha256` included. Both NULL means purged:
  ingest never stores an email without a body. `processEvent` leaves a purged
  event as it is, and Re-read, Unknown account, Resolve's re-run and
  `email:reparse` skip it, because re-parsing an empty body would rewrite a
  real outcome as `unparsed`. The same run deletes the scope's expired
  sessions and sign-in tokens.
- **Pipeline = pure `decide()` + side-effecting `apply()`**
  (`lib/email/decide.ts`, `lib/email/apply.ts`, orchestrated by
  `lib/email/pipeline.ts`). `decide` owns every dedupe / follow-up / money-in /
  Venmo rule and is unit-tested; `apply` writes one `sql.transaction`.
- **Shadow mode** (`email_sync_settings.mode`, default) runs `decide` and stores
  the plan without writing. Each event remembers `mode_at_receipt`, so
  switching to live never backfills mail that arrived during shadow.
  **Off** (migration 015) is the one exception to store-then-process: ingest
  answers the poller 200 and stores nothing, so the message is labelled and
  never returns. Only the setting has it — `mode_at_receipt` stays
  shadow/live. The heartbeat (retention, unattended settle, Plaid triggers)
  runs as before, and the bank feed is unaffected: its mode is per connection.
- **DKIM gate** (`lib/email/dkim.ts`): only Gmail's own Authentication-Results
  verdict counts, and it must be a pass for the parser's domain.
- **Account routing** is `financial_accounts.alert_source` + `alert_last4` (or
  `alert_forwarded_from` for Venmo). Never a fallback to "the only account for
  this bank"; unmatched alerts wait under Unknown account. An alert that names
  **no** account at all (Wells Fargo Bill Pay) goes to the one account ticked
  for it, `alert_unnumbered` (migration 008, parser `unnumbered`) — a stated
  rule, not a fallback. Likewise a card's "payment received" names no payer:
  the card's **Payments come from** (`payments_from_account_id`, 009) is the
  stated answer, used only when the email names nothing and that account is
  live. The API checks it's another live account in the same scope. It is a
  default, not evidence: `decideTransfer` first looks for a waiting half or
  recorded payment as if the payer were unknown (`statedFrom`), so a payment
  from a different account pairs instead of doubling.
- **Parsers** live in `lib/email/parsers/`, registered in `lib/email/registry.ts`,
  each with fixtures under `__fixtures__/`. Bank parsers are added one at a
  time from real, scrubbed alerts (`npm run email:export`); the Venmo parser's
  v1 was written before real samples existed. Wells Fargo reads credit card
  purchases, "You just got paid early!" deposits, Bill Pay, "You made a
  payment" and online transfers; its debit card and withdrawal alerts are
  `unparsed` until real samples exist (a debit card has its own number, not
  the checking account's, so it can't simply route by last 4). It also reads
  "Your account update is here" — see "Posted-activity summaries" below.
  That rundown is how debit card purchases reach Stash today: they post to
  checking as "PURCHASE / RECURRING PAYMENT AUTHORIZED ON MM/DD <merchant> …
  CARD 1234", named by the merchant and dated by the authorization (v5,
  checked against every line of real WF checking/savings statements).
  `capitalone` reads
  Capital One **and Discover** (Capital One owns it; same sender, same
  template) — purchases, "payment received", and ignores scheduled payments.
  A hand-forwarded alert (Forward pressed by hand) is always
  `unauthenticated`: only a filter forward keeps the bank's DKIM.
- **Transfers between your own accounts** (card payments, checking → savings):
  a non-Venmo alert of kind `transfer` becomes ONE transfer row
  (`decideTransfer`, shared with Venmo legs). The other side is the account
  the email names by last 4 (this parser's accounts first) — its alert last 4
  or the one its bank reports through the feed (`feedLast4s`, from
  `plaid_accounts.mask`; routing an alert still uses `alert_last4` alone);
  unknown → waits as "Which account?" in To categorize, never a guess. It
  links to a hand-logged transfer and pairs with the other bank's email within
  `transferMatchWindowDays`; two emails of the *same* type are two transfers
  unless it's the same email again. Rollback: `enableAccountTransfers`.
  A transfer seen from both ends, each naming only its own side (the bank's
  "CAPITAL ONE ONLINE PMT" and the card's "payment received"; checking's and
  savings' Plaid lines, cut short with no last 4), pairs in either order —
  `waitingOtherHalf`: any two of your accounts, opposite ends, exactly one
  candidate. A Venmo side is left to `waitingVenmoHalf`, which also reads the
  bank line's wording.
- **Posted-activity summaries** (Wells Fargo "Your account update is here"):
  one email listing several posted deposits/withdrawals. Everything else is
  one transaction per event, so the pipeline **splits** it into child events
  `<gmail id>#1…#n` (`lib/email/parts.ts`; full copies, own body hash, own
  status) and the parser reads only its part. The poller's id validation
  rejects `#`, so a real email can't pose as a part. Each line is
  `postedSummary`: it repeats what Bill Pay, card-payment, deposit alerts and
  hand entries usually recorded, so `alreadyRecorded` runs FIRST — same
  amount, same direction, on that account, ±`postedSummaryMatchDays` — and
  only news creates anything. Card-issuer payments and online transfers are
  transfers, rewards are a transfer from "Other" (Daniel's convention), other
  withdrawals are expenses that ask, other deposits Income.
- **"Don't record — I log these myself"** is merchant mode `skip` (010):
  `decideExpense` ignores it (`logged_by_hand`). For something logged by hand
  in pieces — a donation split across entries — which no single row matches,
  so `alreadyRecorded` can't see it.
- **Don't categorize** (To categorize, `/api/categorize/[id]/dont-categorize`)
  turns an expense into a transfer account → `"Other"` (money in: `"Other"` →
  account): out of the budget, balance still moves — the mirror of a Venmo
  payback. Unlike deleting, the row stays for `alreadyRecorded`, so a later
  alert or bank-feed line doesn't re-add it. Refused for a row claimed in
  Reconcile (an `Expenses` claim can't sit on a transfer). Has an undo.
- **Dismiss** (Needs a look) turns an `unparsed` or `unauthenticated` email
  `ignored` (`dismissed_by_person`); nothing is deleted. Google's own mail to
  the Stash inbox (`@*.google.com`) is on the ignore list.
- **Manual entries** go through `insertOrLinkTransaction` (`lib/transactions.ts`)
  in both write routes: when email sync is live or any bank connection is (its
  rows are alert rows too), a hand-logged purchase answers
  a waiting alert row instead of doubling it — amount included, so a tipped
  total replaces the alert's pre-tip amount (Keep both restores it). Reconcile's Quick Add sends
  `source: "csv"` and is always a plain insert.
- **Tips and gas fill-ups**: an alert comes at the swipe and no card Stash reads
  emails the final amount, so a person supplies it — **Final amount, with tip**
  on `/categorize/[id]` (saved with the pick), a hand-logged total, or
  Reconcile's Correct to $X & link. Every amount change on an email row keeps
  the alert's own amount in `original_amount`: the duplicate-alert check
  matches a second copy of the alert on it. Where a person's number is one
  side, a tip may add 35% or $5 (`tipCeilingCents`); the alert-to-alert merge
  keeps the bare 35%, or two coffees at one café would merge.
- **Categories** (D2): a `needs_review` email row carries its provisional guess
  in `category`, so it counts in its budget bar, drawn as an "unconfirmed"
  share. `isUnconfirmed(row)` (`services/transactionsApi.ts`) is the one test.
  Rows with no guess appear on the dashboard's "Awaiting category" line.
  **Venmo payments are to people and are never guessed** — no default, no
  starter guess, and an answer isn't remembered as one. Only an explicit
  "Always file <name> this way" or a shortlist applies (`{ person: true }` in
  `lib/email/rules.ts`). A Venmo row's description is the note as typed.
- **Venmo** (D4): a card/bank alert whose merchant is Venmo is never an expense
  — it's a transfer card → Venmo — while the Venmo receipt is the expense.
  Money a person **sends you** on Venmo is a transfer from `"Other"` (an
  `EXTERNAL_TRANSFER_SOURCES` label) into that Venmo account, not Income —
  Daniel's convention for paybacks, replacing D1 for Venmo. The sender is
  kept as a merchant row, and **Record their Venmo payments as Income**
  (`merchants.money_in_as_income`, migration 018) turns one person's
  payments into Income on that Venmo account (`decideIncome`, named by the
  merchant) — a wage paid through Venmo. Set by hand, never inferred. The
  switch decides new payments; flipping it then ASKS whether to convert that
  person's earlier Venmo payments too (`/api/merchants/[id]/venmo-income`:
  Venmo-event rows only, skipping any matched in Reconcile). Read through
  `to_jsonb` so ingest works before 018 runs.
  Bank refunds and
  deposits still become Income. A deposit is described by its **source**
  (a merchant row, renamed under Rules → **Money in**, e.g. a paycheck as
  "Acme"), never "Deposit · …"; a refund keeps "Refund · <store>".
  `/api/merchants` flags a source as `moneyIn` when every row it names is
  income or a transfer from `"Other"` (a Venmo payer), and `paysYou` when it
  has sent money on Venmo (where the Income switch shows).
- **Push** (`lib/push.ts`, `worker/index.ts`): next-pwa compiles
  `worker/index.ts` to `public/worker-<hash>.js`; never hand-edit
  `public/sw.js`. There is no service worker in `next dev`, so push is tested
  on a deployed build. The unattended settle (`lib/email/unattended.ts`) runs
  from the poller heartbeat and on every queue read — there is no cron.
  A notification tap reaches its screen through the notification's own
  **`navigate` URL** (set in the worker's `showNotification`): the browser
  opens it with no worker code. That is the only thing that works on iOS when
  Stash is already running in the background — iOS never delivers
  `notificationclick` to a running app's worker (WebKit bug 268797), it just
  brings the app forward on its old page. Supported on iOS/Safari 18.5+ and
  Firefox 158+. Where it isn't (Chrome, older iOS), the tap falls through to
  `notificationclick` and `components/NotificationNavigator.tsx`, **not**
  `WindowClient.navigate()`, which iOS ignores.
  The worker tells the page three ways (a message to every window, a record in
  the `stash-nav` Cache Storage entry the page reads directly, and a pull),
  and the page re-checks for ~5s after each return to the foreground, because
  iOS can wake it before the worker has handled the tap. (Neither this nor
  the earlier one-check version could fix a backgrounded iOS app — the tap
  never reaches the worker there; only `navigate` does.) `stash-nav` holds one path, not a
  response — it is not runtime caching, and sign-out's purge clears it.

### Bank feed (Plaid)

Each bank's **posted** transactions, through Plaid, to fill what alert emails
miss (refunds, pay-at-pump, fees, debit and recurring charges). Setup and
rationale: `docs/plaid-setup.md`.

- **It is the email pipeline, not a second one.** `lib/plaid/sync.ts` stores
  each posted line as an `email_events` row — `plaid:<transaction_id>`,
  `feed = 'plaid'`, the Plaid transaction in `raw_text` — then
  `processEvent` branches (`processFeedEvent`) past the ignore list, parser
  and DKIM into the same `decideAndApply` as email. Only the server sets
  `feed`, and the poller's id validation rejects `:`, so no email can pose
  as a feed line. To categorize, the shadow report, Re-read and Needs a look
  work unchanged.
- **Every line is `postedSummary`** (`lib/plaid/toAlert.ts`, PURE), exactly
  like a Wells Fargo rundown line, whose patterns it reuses: `alreadyRecorded`
  runs FIRST, so what an alert or a hand entry already recorded is a duplicate
  and only news creates anything. Bump `PLAID_MAPPER_VERSION` on any change.
- **Merchant names**: the bank's `original_description` first, then Plaid's
  `merchant_name`; the first with an existing merchant rule wins, so a line
  files under the merchant an alert taught. A mismatch between an alert's
  merchant text and the statement's is what can still double a tipped or
  gas-hold purchase — the shadow week exists to catch it.
- **Per connection**: `mode` (shadow first; `mode_at_receipt` per event, so
  live never backfills) and `start_date` (lines that POSTED before the
  connection day are never recorded — Reconcile covers the past, and a
  backfill would re-create what was dismissed there).
- **Accounts are picked, never guessed.** `plaid_accounts.financial_account_id`
  is a person's choice; until then (or after that account is deleted) its
  lines wait in `received`, and the pick processes them. `skip` = Don't import.
  **Add to Stash** (`PATCH /api/plaid/accounts/[id] { createAccount: true }`)
  is the third pick: a NEW account named after the bank account, of the
  matching kind (`lib/plaid/newAccount.ts`, pure), through the same
  `createAccount` as `POST /api/accounts`. It only ever creates. Never match
  a bank account to an existing Stash account by name. It is how a new user
  starts with Plaid and no Reconcile setup (`/guide/bank-feed`).
- **Scope vs person.** `plaid_items.user_id` is the scope; `connected_by` is
  the person who signed in to the bank, and the sync's lease requires that
  person to still resolve to this scope — someone who leaves the household
  stops feeding it with no other change.
- **Whose Plaid keys** (`lib/plaid/credentials.ts`): this deployment's serve
  only scopes whose OWNER's email is in `PLAID_ALLOWED_EMAILS` (empty = nobody;
  the Trial has 10 connections in total). Anyone else saves their own
  (`plaid_credentials`, secret encrypted); a scope with its own keys always
  uses them. A connection records which made it (`uses_own_keys`), since its
  access token only works with that client_id; keys from another Plaid
  account, or removing them, are refused while banks use them.
- **Access tokens** are AES-256-GCM under `PLAID_TOKEN_KEY`
  (`lib/plaid/tokenCrypto.ts`) and never leave the server. No route selects
  `access_token_enc` into a response, and nothing logs a Plaid body.
- **Pending lines are recorded too** (mapper v2): `purchase` + `isPending`,
  like a card alert, so an un-alerted charge reaches To categorize within
  hours. One row per charge: a posted line naming its predecessor
  (`pending_transaction_id`), or a Plaid modification (stored as
  `plaid:<id>@<cents>-<pending>`), updates the row that earlier version
  created or matched (`feedSiblingId` → `decideFeedSibling`) — Plaid's link,
  never a merchant-name guess. A removed pending line with no replacement is
  a cancelled hold: `cancelPendingLine` deletes the row it created, if still
  pending and unclaimed. Feed lines skip the tip/gas/out-of-order heuristics
  and alreadyRecorded's tip tolerance against other feed rows (a second
  coffee is not a tip); a card alert after a feed row is `recorded_by_bank_feed`
  (same account/amount/direction within `pendingFeedMatchDays`). Two lines from
  the SAME Plaid account never absorb each other in `alreadyRecorded` (each is
  its own charge) — except a posted line the bank didn't link finding its own
  pending row; the same card fed through two logins still dedupes (different
  Plaid accounts).
- **A posted line that matches a still-pending alert row updates it** to the
  posted amount and marks it posted (`decidePostedSummary` → followup), for
  Plaid and WF rundown lines alike — never lowering an amount a person
  entered, never for a claimed row.
- **Venmo accounts** (mapper v3). An account a live connection at a Venmo
  institution feeds is a Venmo account with nothing to set
  (`isVenmoAccount`: `alert_source = 'venmo'` OR that feed, loaded in
  `loadAlertAccounts`). Its lines are read like Venmo's receipts
  (`venmoLine`): `payment_sent` / `payment_received` to the person named, or
  `transfer` for a cash-out / add money, by wording only, never Plaid's
  category. They carry `ParsedAlert.venmo`. **Every Venmo rule keys on
  `fromVenmo(ctx)`** (the receipt OR that flag), never on
  `parser.id === "venmo"` alone, and the SQL sites test
  `parser_id = 'venmo' OR parsed->>'venmo' = 'true'`. So a person is never
  guessed, a payback is Other → Venmo, D6 applies, and a line on a Venmo
  account is never "a bank paying Venmo" (that would be Venmo → Venmo). A
  Venmo↔bank move seen from both ends, each knowing only its own side, fills
  the one waiting half (`waitingVenmoHalf`: within `postedSummaryMatchDays`,
  exactly one, emails too). A real Plaid Venmo line reads `Jane Doe "note"`
  in `name` and `original_description`: the quoted note is the memo, never
  part of the person (mapper v4, `splitVenmoNote`), or every note would be a
  new merchant and no rule or Income switch would reach it
  (`scripts/fix-venmo-feed-payers.ts` repaired v3's). The cash-out / add
  money wording is still unverified.
- **Bank balances are the balance** for every account a connection feeds
  (`lib/plaid/balances.ts`, migration 012). Stored on `plaid_accounts` after
  every sync (`refreshBalances`, `/accounts/get`, free) and on each Settings
  visit (`/api/plaid/balances`); pages never call Plaid. They ride to the
  client inside `/api/reconciliation/statement-balances` as `bankBalances`.
  The bank's `current` (posted), turned to Stash's sign (`toStashSign`: a
  card's or loan's is what's owed → negative). Older than
  `BANK_BALANCE_STALE_DAYS` (a connection needing sign-in) it is STILL the
  balance; Reconcile and Sync status say how old. Stash's own count is never
  shown beside it (a deliberate choice: no "$X off" warnings, the bank is
  the truth). Every read and write degrades to "no bank
  balance" if 012 isn't applied yet. Several Plaid accounts of ONE
  connection picked for one Stash account are SUMMED (a brokerage's Roth IRA +
  HSA → one "Fidelity"); the same account through two connections is the same
  money twice, so the fresher wins (`pickBankBalances`).
- **Investments** (`lib/plaid/holdings.ts`, PURE math in
  `lib/plaid/investments.ts`, migration 014). A brokerage connects with
  **Connect a brokerage** (`kind: "brokerage"`: `products: ["investments"]`,
  so brokerages without transactions are listed) or the bank button, which
  now also asks `additional_consented_products: ["investments"]` (consent
  only; hides no bank; a Plaid account that refuses it gets transactions
  alone). `plaid_items.products` (017, from `/accounts/get`; NULL = made for
  transactions, `readsTransactions`) makes a brokerage-only connection skip
  `/transactions/sync` and `/transactions/refresh`; a holdings sign-in error
  marks the connection `login_required`. Its `type = 'investment'` accounts show on Net Worth
  with holdings, gain vs cost basis and the day's change, via
  `/api/investments`. **An investment account never feeds the budget**: the
  sync skips its lines (dividends, trades, the brokerage's side of a
  contribution), and it never waits for an account pick. Holdings come from
  `/investments/holdings/get` (which adds the product to a transactions-only
  connection) hourly at most, through an atomic per-connection throttle
  (`investments_requested_at`, by last state: `HOLDINGS_RETRY_MINUTES`), from
  every sync and scheduled check, the `HOLDINGS` webhook and Sync now. Its
  failures are its own state (`investments_status`), never the connection's
  `status`; `consent_required` offers **Allow holdings** (update mode with
  `additional_consented_products`). The day's change is market movement only:
  shares × (price − the security's previous stored price,
  `plaid_security_prices`), unknown (null) until a second price date exists,
  never guessed. Net Worth counts each dollar once: an account picked for a
  Stash account is in Account Balances (liquid, as before); an unpicked one
  joins Total net worth only (`unlinkedValue`). `plaid_investment_values` keeps each account's daily
  value from now on, since Plaid has no history to backfill.
- **Live prices** (`lib/quotes/`, migration 016, optional: `ALPACA_API_KEY_ID`
  / `ALPACA_API_SECRET_KEY`, a free paper account's). `/api/investments?live=1`
  reprices held stocks and ETFs (`quotesLive`: Plaid type equity/etf, never
  mutual funds or cash) through `summarizeInvestments`' `live` input — one
  math path. Rules are PURE in `lib/quotes/live.ts`: IEX real time, the
  delayed consolidated trade when IEX's is >5 min old, never a pre-market or
  after-hours trade; "today" from the provider's PREVIOUS SESSION CLOSE (never
  Plaid's, which can lag a session); closed → the last session's close and
  move, labelled with its day, never a fake $0. **Pre-market and after-hours**
  trading is `extended`, kept APART in the data and never in price, value or
  `dayChange`, which stay at the official close so they keep matching the
  brokerage. Net Worth's "Today" folds it in on display (`todayWithExtended`:
  after hours adds to the session's move; once pre-market trading starts,
  today is only the move since the last close). It comes from the delayed consolidated feed's `minuteBar` (IEX
  barely trades outside regular hours; the bar skips the 8 PM official-close
  prints), after-hours from 4:01 PM, pre-market today from 4:00 AM. One cache
  row per scope
  (`live_quote_cache`, keyed `user_id` like every table): ≤1 Alpaca refresh a
  minute per household while open or in `extendedWindow` (4:00–9:30 AM, the
  close to 8:15 PM ET), once after the close, then every 6 h at
  most while anyone looks; failures back off and serve stale. Net Worth polls
  every 60 s only while the market is open (or `market.extended`) and the page
  visible, and adds the
  live move on display (`baseValue` vs `value`) rather than refetching the
  summary. Alpaca Basic is personal-use: one household's own Stash only.
- **Sync status** (`/sync-status`, linked from Settings): per account, alerts vs bank-feed lines over 30 days
  and who reported each transaction — both, email only, bank feed only (what
  alerts missed), and alerts the feed never confirmed after
  `POSTING_GRACE_DAYS`. A shadow event counts as what it would have done.
  Tallies are pure (`lib/syncStatus.ts`).
- **Triggers**: Plaid's webhook (public, hint-only, 30s throttle), **Sync now**,
  and the Gmail poller's heartbeat (one connection not synced in 6 h). A lease
  (`sync_started_at`, 5 min) keeps two runs from processing the same line.
- **Checking the bank more often** (`lib/plaid/refresh.ts`, migration 013).
  Bank → Plaid is the whole delay (Plaid's own 1–4 checks a day); once
  Plaid has a line its webhook reaches Stash in about a second. So Stash asks
  Plaid to check now (`/transactions/refresh`, free on the Trial) from three
  places: GitHub Actions every 15 min (`.github/workflows/plaid-tick.yml` →
  `/api/plaid/tick`, all scopes — the only clock for someone with no Gmail
  poller; Vercel Hobby's cron runs once a day), opening the app
  (`PlaidRefreshOnOpen` → `/api/plaid/refresh`, this scope, 10 min), and
  Sync now. All three go through `claimDue`, an atomic per-connection throttle
  on `refresh_requested_at` (Plaid allows 2 a minute per connection), and
  skip a connection whose `auto_refresh` is off (a paid plan bills each
  check). A bank that refuses (Capital One credit cards:
  `PRODUCTS_NOT_SUPPORTED`) gets `refresh_unsupported_at` and is retried
  weekly. Each claimed connection also refreshes its balances and
  `bank_updated_at` (Plaid's last successful update from the bank: each
  bank's real rhythm, on Sync status). The tick also syncs any connection
  not synced in 3 h.
- Rows it creates are `source = 'email'` so every alert-row behavior applies;
  the event's `feed` says where a row came from.
- **It is also Reconcile's statement** for the accounts it feeds: each posted
  line is a statement row hashed `plaid:<transaction_id>` (never through the
  frozen hashing), and a line's own row is matched to it without a saved claim
  (`feedLinked`). See "Bank feed as a statement" in `app/reconcile/CLAUDE.md`.
- Bank sign-in that leaves for the bank's own site returns to `/plaid/oauth`
  (`PLAID_REDIRECT_URI`), which re-opens Link with the link token kept in
  sessionStorage, tagged with the user id. Connect from a browser, not the
  installed PWA (its own cookie jar can't receive the return).

### Demo deployment

A second Vercel project runs this same code against a separate Neon
database of made-up data, for showing Stash to people (`docs/demo.md`). One
build-time switch, `NEXT_PUBLIC_STASH_DEMO=1` (`lib/demo.ts`), **never set on
the real deployment**:

- **Try the demo** (`/api/demo/signin`, 404 elsewhere) replaces email sign-in.
  It writes an ordinary Auth.js `sessions` row and cookie for
  `demo@stash.example`, so `requireUser()` needs no change.
- `middleware.ts` refuses (403) everything that reaches outside Stash or
  would attach something real: email sign-in, `/api/ingest/*`, all of
  `/api/plaid/*` except the plain list, and writes to push/tokens/household.
  The rule is `isDemoBlocked`, unit-tested.
- `scripts/seed-demo.ts` builds the data from `.env.demo.local` only, and
  refuses if that database has any user but the demo person, or is
  `.env.local`'s. It stores bank statements but not matches: press Re-match
  once after seeding (on an account's page). Transfers never auto-match, so it
  stores approvals for those older than 12 days, as transfer-claims would. Its fake brokerage `plaid_items` row has no real token
  and is never synced. Every person and merchant in it is invented (public
  repo); its stocks are real (AAPL, GOOG, …), priced from Alpaca at seed
  time and live on the demo when it has its own paper keys.
- `npm run dev:demo` blanks every `.env.local` variable before applying the
  demo file (Next never overrides a variable that's already set, even to ""),
  and builds into `.next-demo` (`distDir` from `NEXT_DIST_DIR`).
- **UI changes are verified headlessly against the demo on :3100**, never by
  driving the user's own browser and never against the real database.

### Navigation

Four sections plus ＋, one list (`components/navSections.ts`) shared by both
navs, so they can't disagree about where a page belongs:

- **Computer (`Sidebar`)**: one list, Add, Budget, Review, Net Worth,
  Settings. Add is styled like the sections; the open section is light gray,
  not green. Sign out and the email line stay in the account block.
- **Installed app (`BottomNav`)**, left to right: ＋, Review, Budget, Net
  Worth, Settings. Icons only; Review carries a badge.
- **＋** opens `AddEntrySheet` over the current page (`DashboardLayout` owns
  it): Expense (`ExpenseForm`) or Transfer (`TransferModal`). `/new-expense`
  is the same `ExpenseForm` as a page, kept for old links and guides.
- **Review** = Categorize (`/categorize`) + Reconcile, **Net Worth** = Net
  Worth + the Planner (`/investment-calculator`). Each page shows a two-way
  switch at the top (`ReviewTabs`, `NetWorthTabs` in
  `components/SectionTabs.tsx`); the section stays lit on both. The switch
  is centred in the page's title row (`SectionHeader`: a 1fr | auto | 1fr
  grid from xl, its own centred row above the title on narrower screens),
  so it lands in exactly the same place on every page. That holds because
  each title row is centred in the content area (full width or a page's
  `mx-auto` column), the row has a fixed minimum height, and `html` keeps a
  `scrollbar-gutter` so a long page isn't narrower than a short one. **Settings** also lights on `/rules` and
  `/sync-status`, which its cards open.
- The **Review badge** is the To categorize count (`/api/categorize?summary=1`,
  `components/useReviewCount.ts`). Every read of that route also runs the
  unattended settle, and both navs remount on every page, so the count is
  shared and fetched at most once a minute, or again after a save.
- The app opens on Budget (`manifest.ts` `start_url: "/"`).

### State Management

Six React contexts (in `contexts/`):
- `ExpensesDataContext` — caches every year's transactions, and `firstMonth`; refetches on `refreshKey`
- `AccountsContext` — accounts, `labelFor(id)`, `defaultAccount`, CSV profile presence
- `CategoriesContext` — the household's budget categories: names, colors, order,
  and the settings the tip, gas and cash-flow rules read
- `MonthContext` — the selected period: a month (`"2027-01"`) or a Full Year
  (`"2027"`), plus `thisMonth`. A page left open on the current month moves on
  when it's returned to in a new one
- `RefreshContext` — `refreshKey` + `triggerRefresh()`
- `SidebarContext` — sidebar state

Pages `useMemo`-filter the cached rows with `rowInPeriod` (`lib/period.ts`, PURE),
so month switching costs no network calls. A row's year comes from its `date`
(the household's timezone), else from its timestamp corrected by `month`,
**never from UTC**, where a Dec 31 evening is already January. Nothing names a
year, so there is nothing to edit each January.

**Every browser cache is keyed by user id** via `lib/clientCache.ts`. The PWA
service worker deliberately has `runtimeCaching: []` — its default config
cached `/api/*` including `/api/auth/session`, which on a shared device serves
one user's data into another's session. Sign-out purges localStorage and Cache
Storage before redirecting.

**Caches are read in a `useLayoutEffect`, never during render.** Pages open on
the last data shown and then update, but the server can't see localStorage: a
`useState` initializer or `useMemo` that reads it renders differently from the
server's HTML, and React throws that HTML away (a hydration mismatch on every
load). A layout effect runs after hydration and before the first paint, so
the cached numbers still appear on the first frame.

Three one-time localStorage→Neon migrations were **removed**, not scoped: they
read unscoped keys and *wrote* the result to the server, so on a shared browser
they would have pushed one user's budget or reconciliation state into another's
account.

### Accounts

Accounts are user-defined. `financial_accounts.id` (UUID) is the **immutable
internal key** written into every `account_name` column and into `match_data`
JSONB; `name` is display-only, so renaming is always safe. Render via
`labelFor(id)` — never show a raw id. `idForTx()` in the reconcile page must
keep using the raw id, not the label, or renaming detaches dismissal notes and
bulk selection.

- **`is_default`** — where an expense lands when none is given. The New Expense
  form has no account picker: the server routes accountless expenses through
  `insertTransaction` → `getDefaultAccountId`. The iOS Shortcut now picks an
  account (via `/api/ingest/accounts`), but still lands here when the user
  chooses **Default** — and when it sends an id that no longer resolves, which
  `/api/ingest` drops rather than saving as a dead reference.
- **`sort_order`** — the account order the user drags into place, and the single
  source of that order app-wide. `listAccounts` sorts on it, and every consumer
  maps straight over that result: the transfer pickers, the reconcile dropdown,
  Statement Accounts, the dashboard and net-worth balance lists (which read
  `computeAccountBalances`, seeded from `activeAccounts` in order), and the iOS
  Shortcut's picker via `/api/ingest/accounts`. **Never re-sort an account list
  at a call site** — that silently opts one screen out of the user's ordering.
  `PATCH /api/accounts` with `{ order: [...ids] }` is the only writer; it assigns
  positions from the array in one statement, so the write is atomic.
- **`deleted_at`** — deletion is soft. The row stays so past matches remain
  matched *and* correctly labeled, while the account vanishes from every picker.
  `AccountsContext.byId` therefore includes deleted accounts (for labels) while
  `accounts`/`activeAccounts` exclude them. Deleting the default promotes the
  oldest remaining account.
- Name uniqueness is a **partial unique index over live rows only** — a plain
  `UNIQUE (user_id, name)` would mean deleting "Checking" permanently reserved
  that name. Partial indexes don't appear in
  `information_schema.table_constraints`, which is why `check-schema.mjs` also
  inspects `pg_indexes`.

Managed from the **Reconcile** page via `ManageAccountsModal` (rendered in both
the empty-state and main return branches, so it's reachable before any account
exists). The one other place accounts are created or renamed is *Settings →
Bank connections*: **Add to Stash** creates one per bank account and its pencil
renames it (see "Bank feed"). Everything else about an account (CSV format,
alerts, default, delete) stays in `ManageAccountsModal`. Both creation paths
share `createAccount` (`lib/accounts.ts`), so "first live account becomes the
default" and the creator's notification opt-in can't drift. Renaming goes
through `PATCH /api/accounts/[id]`, which refuses a reserved name
(`RESERVED_ACCOUNT_NAMES`: the transfer labels Cash, Parents, Misc., Other)
just as creation does.

### Rejected matches

Disconnecting an auto-match used to do nothing visible: it deleted the claim and
the processed marker, then finished by calling `rematchAllStoredAccounts()` —
which re-ran the matcher and auto-claimed the result. `findMatches`' first branch
pairs a bank line to a logged expense on **amount and date alone** (the
description is never consulted), so with two same-amount subscriptions on one
date it re-picked the same wrong row every time. Nothing recorded the user's
decision, so nothing could consult it.

`reconciliation_rejected_matches` is that record.

- **Keyed on the pair**, never either side alone: rejecting `A→X` must leave `A`
  free to match `Y` and `X` free to match `B`. That is the entire case that goes
  wrong.
- **Fed to `findMatches` by the caller**, as `rejectedPairKey()` strings, for the
  same reason as `processedHashes` — a read inside the matcher would not be
  user-scoped (invariant 5).
- **Applied at all four candidate paths** — exact amount+date, merchant memory,
  transfer candidates, and amount-first scoring. Filtering only the first would
  just move the wrong match one branch down.
- **Cleared by claiming that pair**, inside the `/claims` and `/transfer-claims`
  POST routes rather than at the call sites — four flows create claims and one
  would eventually be missed. Auto-matching can never reach a rejected pair, so
  anything arriving there is the user overriding an earlier disconnect.
- **The client records it before the rematch, not after**, and surfaces a failure
  rather than swallowing it: a silent no-op here is the original bug.

### Balances

**The budget is built from logged entries; balances come from the bank, else
are built from statements.**
That split is the point: a card charge and a Venmo payback can both be
dismissed, staying out of the budget, while both accounts' balances still move.
Dismissal is a reconciliation decision, never a claim that money didn't move.

`computeAccountBalances` (client, pure) picks a source per account:

- **Fed by a bank connection** → what the bank says (`bankBalances`, see "Bank
  feed"), replacing everything below, stale or not. Nothing shows Stash's own
  count beside it or warns about a gap. The anchor control (Set balance) is
  hidden for such an account.
- **Has uploaded statements** → anchor-or-opening + every statement row dated
  after the anchor (matched, unmatched *and* dismissed) + logged entries dated
  after the account's latest statement row that no bank line has claimed and the
  user hasn't dismissed. Entries on or before that date are presumed covered by the
  statement: counting an unreconciled one would double it.
- **No statements** → logged entries only, exactly as before. That path keys
  anchors on the UTC timestamp and is deliberately byte-identical.

The statement side comes from `lib/statementBalances.ts` via
`/api/reconciliation/statement-balances`. It must run server-side (it parses with
`reconciliationService`) and it returns per-date nets rather than one total, so
anchors are applied in the one client function and can't disagree. It skips
redundant duplicate copies with the same rule `/dedupe` uses
(`redundantDuplicateHashes`, shared), so legacy overlap doesn't double a balance
before anyone presses Remove duplicate rows.

**Direction comes from `outflow_is_positive`, which is a guess**, and a wrong
guess runs the whole balance backwards. Each summary carries a `directionCheck`:
claimed bank lines vs the `kind` of the logged entry they're linked to (expenses
should be money out). `statementDirectionLooksReversed` turns that into a warning
in the reconcile account header with a one-click flip. The flip PATCHes
`outflowIsPositive` **on its own**, not a whole `csvProfile`, because it changes
no hash and must not clear the match cache the way a remapping does.

The reconcile page refetches the summary on a debounce keyed to the state every
reconciliation handler ends by setting (matches, processed, claims, transfer
status, dismissals, accounts), rather than threading a refetch through each
handler. Its inputs each arrive on their own request, so until all of them have
loaded it shows the balances it last settled on (`CACHE_KEYS.reconcileBalances`,
user-scoped like every cache) rather than walking through partial figures.

### Net Worth

`/net-worth`: the hero (net worth, YTD and MoM change, four buckets), Net
Worth Over Time, four tiles (assets, liabilities, investable, the month's
cash flow), Account Balances by bucket, then the Investments table. On a phone the chart comes right after the hero
(grid placement in `app/net-worth/page.tsx`; DOM order is hero, chart, tiles).

- **One bucketing function** (`lib/netWorth/items.ts`, PURE):
  `buildNetWorthItems` puts every Stash account (by `kind`, then what its bank
  says it is: `credit` / `loan` → Liabilities, `investment` or a brokerage
  feed → Investments), every unlinked brokerage account and every manual
  asset/liability in one bucket, valued as its contribution to net worth.
  The page calls it with live prices; the snapshot without. Its total is the
  old page's exactly (account balances + unlinked investments + manual assets
  − manual liabilities). A card typed in by hand AND connected counts twice,
  as before — the user chose that over a hidden rule.
- **The chart's picker** is a `GlassDropdown` (options may set `indent`):
  Net Worth, All Accounts (a line per bucket), then each bucket that has
  items — selectable, charting its total — with its items indented under it.
- **Investable** = Cash & Bank + Investments − credit card balances (Stash
  card accounts and manual "Credit Card" liabilities; not loans).
- **Daily snapshots** (`net_worth_snapshots`, migration 019): `/api/plaid/tick`
  (cron-job.org every 15 minutes; the GitHub workflow is only a backup) runs
  `snapshotDueScopes` after the Plaid step, and even when Plaid isn't
  configured or that step failed. Each household's today row is refreshed at
  most hourly, so a day keeps its last figures. `lib/netWorth/server.ts` runs
  the page's own math server-side: the `/api/transactions` rows through the
  exported `normalizeRow` / `normalizeTransferRow`, then
  `computeAccountBalances`. A load failure skips the scope rather than record
  a wrong day.
- **The rebuild** (`lib/netWorth/history.ts`, PURE) fills days with no
  snapshot by walking back from today: an account by its bank-feed lines
  (statement rows before the first line), else its statement rows plus
  pending entries, else its logged entries (`accountDailyDeltas` mirrors
  `computeAccountBalances`' choice of source); a brokerage-fed account by
  `plaid_investment_values`; a manual item counts from its acquisition date.
  Flat before an account's first known movement, at most 3 years back.
  The chart draws rebuilt and recorded days alike, one line with no "Estimated"
  mark (the user's choice; `recorded` is still on each point). A snapshot day shows the
  snapshot whole; today is always today's (live) figures.
- Cash flow and savings rate come from `summarizeCashFlow`
  (`services/netWorthService.ts`) over the month's cached rows. The tile's
  ‹ › steps the shared month (the header dropdown follows), across New Year. The savings
  rate counts money moved to investments as not saved — kept as it was.
- Manual assets and liabilities are added (+), edited and deleted (a row
  opens the modal) in their Account Balances cards; the old table is gone.
  `DELETE /api/assets?id=` / `/api/liabilities?id=` scope on `userId`; past
  snapshots keep a deleted item as that day saw it.

### CSV formats

Column mappings live per account in `account_csv_profiles`.
`lib/csvProfileDetection.ts` guesses a mapping (header-name matching, with a
value-shape fallback) but **never auto-commits**: the user confirms it in
`components/CsvMappingModal.tsx`, which previews rows through the real parser
server-side (`reconciliationService` imports `node:crypto`, so the browser
cannot run it). Saving a changed mapping invalidates that account's match cache,
because the mapping determines each transaction's hash.

`outflow_is_positive` feeds the pre-existing `outgoingIsPositive` option on
`findMatches` — it only affects how the unmatched bucket is classified, never
the parsed sign, which would change hashes. It also decides which way each
statement row moves a balance (see "Balances").

### Key Files

| File | Notes |
|------|-------|
| `lib/db.ts` | The only `neon()` call site in the app |
| `lib/period.ts`, `lib/budgets.ts` | PURE: the selected month or year; budgets per month across years |
| `lib/apiAuth.ts` | `requireUser()` — the single identity seam; splits `userId` (scope) from `actorId` (person) |
| `lib/household.ts` | Household membership, invite tokens, the `hasOwnData` join guard |
| `types/next-auth.d.ts` | Session/AdapterUser augmentation for `dataOwnerId` |
| `lib/accounts.ts` | Account + CSV profile loading; `toBankProfile()`, `getDefaultAccountId()` |
| `lib/transactions.ts` | Shared parse/insert for `/api/transactions` and `/api/ingest` |
| `lib/signInCode.ts`, `lib/signInEmail.ts` | Sign-in code generation and the email template |
| `app/page.tsx` | Main dashboard: charts, budget bars, account balances |
| `app/reconcile/page.tsx` | Bank CSV upload and matching UI (~6600 lines) — see its own CLAUDE.md |
| `components/navSections.ts`, `Sidebar.tsx`, `BottomNav.tsx`, `AddEntrySheet.tsx`, `SectionTabs.tsx` | Navigation: four sections plus ＋ (see "Navigation") |
| `components/ExpenseForm.tsx`, `app/new-expense/page.tsx` | The hand-logged expense form, in ＋ and as a page |
| `app/settings/page.tsx`, `app/settings/*/page.tsx` | The Settings cards and their pages (`components/SettingsSubpage.tsx`); `ShortcutSetupCard alwaysOpen` on `/settings/shortcut`. The PWA's only route here is the bottom bar's Settings tab |
| `app/guide/reconcile/page.tsx` | In-app user guide |
| `app/guide/bank-feed/page.tsx` | New-user guide: a free Plaid Trial of their own → connected, named accounts. Shareable link |
| `services/transactionsApi.ts` | Client transaction fetch/submit + type normalization |
| `lib/categories.ts`, `lib/categoriesDb.ts`, `lib/categoryUsage.ts` | Budget categories: PURE rules and seeds; storage, rename/delete cascades and Undo; PURE delete preview |
| `components/CategoriesPanel.tsx`, `components/DeleteCategoryDialog.tsx` | Settings → Budget Categories |
| `lib/splits.ts`, `lib/splitsDb.ts` | Category splits: PURE shares and validation; storage (migration 020) |
| `services/reconciliationService.ts` | Match algorithm and hashing — **frozen**, see above |
| `services/accountBalancesService.ts` | Balances: the bank's (via Plaid), else anchors + statements (or logged entries where there are none) |
| `lib/plaid/balances.ts` | Bank balances: stored per sync, signed for Stash, stale after 3 days |
| `lib/plaid/refresh.ts`, `.github/workflows/plaid-tick.yml` | Checking each bank every 15 min and on app open; the per-connection throttle |
| `lib/plaid/holdings.ts`, `lib/plaid/investments.ts` | Brokerage holdings: fetch/store/load; PURE day's change, gain and labels |
| `components/InvestmentsSection.tsx`, `app/api/investments/route.ts` | Net Worth → Investments |
| `lib/quotes/live.ts`, `lib/quotes/service.ts`, `lib/quotes/alpaca.ts` | Live prices: PURE rules; the household cache; the Alpaca calls |
| `app/sync-status/page.tsx`, `lib/syncStatus.ts` | Sync status: email vs bank feed, per account |
| `lib/plaid/statementLines.ts`, `lib/plaid/statementFeed.ts` | The bank feed as Reconcile's statement: PURE line mapping; the scoped reads |
| `lib/statementBalances.ts` | Server-side statement summaries for balances; shared duplicate rule with `/dedupe` |
| `app/net-worth/page.tsx`, `components/netWorth/` | Net Worth: hero, chart, tiles, Account Balances cards |
| `lib/netWorth/items.ts`, `lib/netWorth/history.ts`, `lib/netWorth/chart.ts` | PURE: buckets and totals; the history rebuild and snapshot merge; ranges and changes |
| `lib/netWorth/server.ts`, `app/api/net-worth/history/route.ts` | Today's figures server-side, the daily snapshot (from `/api/plaid/tick`), the history |
| `docs/neon-setup.sql` | The schema. Single source of truth |
| `docs/migrations/` | Ordered ALTERs for databases created from an older schema |
| `app/api/reconciliation/rejected-matches/route.ts` | Disconnected pairs — see "Rejected matches" |
| `docs/reconciliation-guide.md` | User-facing guide (in-app at `/guide/reconcile`) |
| `docs/ios-shortcut-setup.md` | One-time authoring of the shareable Shortcut |
| `docs/email-sync-plan.md` | Email transaction sync — plan of record and rationale (conflicts C1–C27, decisions D1–D6) |
| `docs/email-sync-setup.md`, `apps-script/` | Email sync setup checklist and the Gmail poller (in-app at `/guide/email-sync`) |
| `lib/email/pipeline.ts` | One stored email through route → DKIM → parse → account → decide → apply → notify |
| `lib/email/decide.ts` | PURE: every dedupe, follow-up, money-in (D1) and Venmo (D4) rule. Unit-tested |
| `lib/email/apply.ts` | A plan → one `sql.transaction` |
| `lib/email/merchantKey.ts` | Near-frozen merchant normalizer (invariant 7) |
| `lib/email/parsers/`, `lib/email/registry.ts` | Per-sender parsers + fixtures; `_template.ts` for new banks |
| `lib/email/csvSuggest.ts` | Reconcile's "Correct to $X & link" — outside `findMatches` |
| `lib/retention.ts` | 90-day raw email purge plus expired sessions/sign-in tokens, run from the heartbeat |
| `lib/logError.ts` | `errorMessage(err)`: all a route logs about a caught error |
| `docs/security.md` | Where secrets live, how to rotate each one, open dependency advisories |
| `components/PullToRefresh.tsx` | Installed PWA only: pull down at the top to reload (new data and a new deploy). Ignores pulls inside fixed or scrolled elements |
| `lib/push.ts`, `worker/index.ts` | Web push fan-out and the service-worker push handlers |
| `app/categorize/`, `components/CategorizeQueue.tsx` | To categorize — the Review section's first page, beside Reconcile |
| `app/rules/page.tsx` | Merchant rules |
| `docs/plaid-setup.md` | Bank feed through Plaid — Dashboard steps, env vars, shadow week |
| `lib/plaid/sync.ts`, `lib/plaid/toAlert.ts` | Bank feed: `/transactions/sync` → stored events; PURE line mapping |
| `lib/plaid/client.ts`, `lib/plaid/tokenCrypto.ts` | Plaid REST calls; access tokens encrypted at rest |
| `components/BankConnectionsPanel.tsx`, `app/plaid/oauth/page.tsx` | Settings → Bank connections; the OAuth return page |

`HANDOFF.md` describes the **pre-migration single-user app** and is retained
only as history — it carries a staleness banner. Do not treat it as current.

### Budget Logic

- Monthly budgets stored as `Record<monthKey, Record<categoryName, amount>>`.
  **Keys `"1"`–`"12"` are 2026, permanently**; every other year is `"2027-01"`.
  They were never rewritten, so there is nothing to migrate. All of it goes
  through `lib/budgets.ts` (PURE); never index the store by hand
- A month with no budget inherits (carry-forward) from the last one before it,
  across years. 2026 alone also wraps round to its own December, as it did
  before budgets had years
- Full Year is the sum of what its 12 months show, carried-forward and future
  ones included, less the months before the first transaction
- **A save sends one month** and the server merges it in (`PATCH`, one
  statement), so it can't wipe another. Editing a past year also pins the next
  January at what it was inheriting (only if it has no budget), so the edit
  can't move it. `PUT` answers 409: only a page from before budgets had years
  sends it, and it would drop the other years
- The Budget table is the ring's legend. `components/BudgetHighlight.tsx` holds
  the one highlighted category (by name) that lights both; `BudgetPie.tsx` draws
  the ring. On a computer the page fills one screen and nothing may grow past
  it: Account Balances and Income / Transfers scroll in their cards, and the
  Spending & Income chart takes what the ring leaves. On a phone the table
  comes first
- Category names normalize through `budgetCategoryMigration.ts`

### Budget categories

Each household has its own (migration 021, `budget_categories`), shared by
everyone in it and edited under Settings → Budget Categories. **Income is not
one**: it's a kind, and reserved.

- **The NAME is still the stored key** everywhere (`transactions.category`,
  split lines, merchant rules, `budget_store.data`, merchant memory, the copy
  inside cached matches). `budget_categories` says which names exist and how
  each behaves. So a rename or delete rewrites every copy in **one**
  `sql.transaction`, each statement filtered on `user_id`. A new place that
  stores a category name must be added to `rowStatements` (and, if a delete
  can't be reversed from the rows, the Undo snapshot) in `lib/categoriesDb.ts`.
- **Never compare against a literal name.** What a category does is a column:
  `tips` and `gas_holds` (the email and bank-feed amount rules), `cash_flow`
  (Net Worth's tile: spending, investing, none). Pages read
  `useCategories()`, routes `loadCategories()` / `loadActiveCategoryNames()`.
  The one exception is `STARTER_GUESSES`: a guess whose category the household
  has renamed or removed is simply not made.
- **Seeded on first read**: the old 16 for a household that already has
  transactions, a budget or merchant rules (plus, archived, any other name its
  rows use), a short generic set for a new one. Seeding also settles the old
  alias Beauty → Personal Care in the stored data, so a household can then
  make its own Beauty; the alias applies on read only until then.
- **Delete** shows what's tied to it and needs somewhere for it to go: another
  category or a new one, its budgets added in (default) or dropped. One
  **Undo** per household, for an hour, from a snapshot (`budget_category_undo`);
  it subtracts what it added, so a budget edited since keeps the edit.
- **Archive** keeps history: gone from pickers and from budgets from its month
  on, still in earlier months, and listed later only where it has spending. A
  merchant rule naming it isn't followed; the purchase is asked about.
- The **Shortcut**'s own list can't know: an expense with a name the household
  doesn't have is saved to To categorize, never refused or filed under it.
- Until 021 runs, everyone has the 16, read-only (`editable: false`).

### Category splits

One purchase across several categories (a Target run: Groceries + Personal
Care), migration 020. **The transaction is never split**: it keeps its one
amount, so alert dedupe, follow-ups, the bank feed, Reconcile and balances
see exactly what they always did — splitting into separate rows would have
broken every rule that finds "the row" by amount. `transaction_splits` only
carves pieces out for the budget, and the row's own `category` keeps the
**rest**, so a tip or posted amount lands in the main category with no code
of its own. If the amount later drops to or below the lines, the budget
scales them to fit (`categoryShares`), never a negative.

- Rules are PURE in `lib/splits.ts`; storage in `lib/splitsDb.ts`, which
  degrades to "no splits" until 020 runs (saving a split is refused, 503).
- Only an expense's lines count. Income, transfers and an uncategorized row
  count whole whatever is stored; becoming Income or a transfer (Don't
  categorize) clears them.
- `/api/transactions` adds `splits` to split rows only (others are
  byte-identical). Category math goes through `expandSplits` — the
  dashboard's totals, ring and category list, and `summarizeCashFlow`.
  Anything that moves money keeps the real rows.
- Edited on `/categorize/[id]` (where a notification lands): saved with the
  pick (`POST /api/categorize/[id]`, guarded like the pick itself), or by
  `PATCH /api/transactions/[id] { splits }` once filed. A dashboard piece
  links there ("split of $X"). A merchant rule never learns a split.

### Transactions

`/api/transactions` returns rows already aliased to the camelCase field names
`services/transactionsApi.ts` normalizes (`rowId`, `expenseType`,
`transferRowId`, …), so its alias table passes them through untouched. Keeping
that shape is what let the Sheets→Neon move avoid touching nine consumers.

Three deliberate choices in the GET query:
- `timestamp` is UTC-ISO with a trailing `Z`, matching what Apps Script emitted;
  a local-looking string would be parsed as local and read back as UTC.
- `month` is derived in the user's timezone (`users.timezone`) via `FMMM` → `"3"`,
  not `"03"`. Deriving in UTC would push evening transactions into the next month.
- Ordering is `created_at`, not `occurred_at` — Sheets returned append order and
  some client code assumes newest-last.

`date` used to be undefined on every row and the matcher prefers
`date ?? timestamp`, so emitting a real local date **changes auto-match
scoring**. `TRANSACTIONS_EMIT_DATE=false` reverts to the old behavior.

### Neon DB Access Pattern

Raw SQL via `@neondatabase/serverless`, no ORM, one cached client from
`lib/db.ts`. Bulk inserts use per-row transactions chunked at 15 to stay within
the HTTP driver's limits (`CSV_SAVE_CHUNK_SIZE`, `NEON_SAVE_CHUNK_SIZE`).

`reconciliation_csv_rows.seq` is load-bearing: `disambiguateHashes` appends
`-2`/`-3` by array order, and `created_at` alone is ambiguous because it is
transaction time (a whole chunk shares one value). Both read sites order by
`(created_at, seq)`.

### Styling

Tailwind CSS, custom dark theme — charcoal (`#1A1A1A`) background, green
(`#50C878`) accent. Alternating tile rows use `#2C2C2C`. Tokens in
`tailwind.config.ts`.

**Never a native `<select>` or `<input type="date">`.** Their popups are
browser chrome and can't be themed, so they look pasted-in. Every dropdown is
`GlassDropdown` (`size="md"` beside a `px-3 py-2` input; `placeholder` for a
"Choose…" prompt; `value=""` + `placeholder` for an action menu like "Merge
into…"), every date `DateField`. `lib/styleGuide.test.ts` fails `npm test` on
either, so a new one can't slip in.
