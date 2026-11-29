# Bank feed through Plaid — setup

Email alerts are instant but incomplete: card refunds, pay-at-pump gas,
interest, fees and many debit and recurring charges send no email at all. The
bank feed fills those gaps with each bank's **posted** transactions, pulled
through [Plaid](https://plaid.com). They usually arrive the next day.

Every posted line runs through the same pipeline as a Wells Fargo "Your account
update is here" line (`lib/email/pipeline.ts`). Stash first checks whether
anything already shows it: same amount, same direction, same account, within a
few days. A purchase that an alert or a hand entry already recorded is a
duplicate and adds nothing. Only lines nothing covers become transactions, and
those wait in **To categorize** like any alert.

## What you need

- A Plaid account on the **Trial** plan (free, real bank data, up to 10
  connections in total; removing one does not free its slot) or a paid plan.
- Access to the Vercel project's environment variables and to the Neon
  database.

## 1. Plaid Dashboard

1. **Keys** — *Developers → Keys*. Copy the `client_id` and the
   **Production** secret. The Trial plan uses the production environment.
2. **Redirect URI** — *Developers → API → Allowed redirect URIs*. Add
   `https://<your production domain>/plaid/oauth` exactly, with https and no
   trailing slash. Banks such as Wells Fargo and Chase sign you in on their own
   site and send you back to this address.
3. **App display info** — if the Dashboard asks for an application name or
   logo for bank sign-in screens, use "Stash". Some banks show it on their
   consent page.
4. **Bank access** — Plaid says Trial accounts can reach almost all banks that
   use their own sign-in pages without extra registration. If the Dashboard
   lists a pending step for one of your banks, finish it before connecting
   that bank.

You don't register a webhook in the Dashboard. Stash sends its own
(`/api/plaid/webhook` on the deployment) each time it opens Plaid's sign-in
window.

## 2. Environment variables (Vercel → Project → Settings → Environment Variables)

| Variable | Value |
|---|---|
| `PLAID_CLIENT_ID` | from step 1.1 |
| `PLAID_SECRET` | the Production secret from step 1.1 |
| `PLAID_ENV` | `production` (or `sandbox` to try it with Plaid's fake bank) |
| `PLAID_TOKEN_KEY` | 32 random bytes, base64: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"` |
| `PLAID_REDIRECT_URI` | the exact URI from step 1.2 |
| `PLAID_ALLOWED_EMAILS` | the sign-in email(s) whose Stash may use **these** keys, comma-separated |

Mark the secret and the token key **Sensitive**. All five are server-side
only, so changing them needs a redeploy, not a rebuild. **Never swap
`PLAID_TOKEN_KEY` once banks are connected.** It encrypts every stored Plaid
access token, so a new key alone makes them all unreadable. To rotate it,
re-encrypt with `scripts/rotate-plaid-token-key.mjs`; the steps are in
`docs/security.md`.

For local development, put the same variables in `.env.local`. Plaid can't
deliver webhooks to `localhost`, so locally new lines arrive only through
**Sync now**.

**Who uses your Plaid account.** Stash lets anyone sign up, and the Trial plan
allows 10 connections in total, so this deployment's keys serve only the
people in `PLAID_ALLOWED_EMAILS`. The check is on the **owner** of a Stash, so
someone sharing your Stash through Settings → Sharing is covered without being
listed. Empty or unset means nobody can use them. Everyone else brings their
own keys; see "Other people on this Stash" below. Only `PLAID_TOKEN_KEY` is
required for the feature to exist at all; the deployment's own keys are
optional.

## 3. Database

Run `docs/migrations/011-plaid-bank-feed.sql` once against the Neon database,
then `node scripts/check-schema.mjs`. It should report no problems.

## 4. Deploy

Push to `main` (Vercel deploys production). Settings now has a **Bank
connections** section.

## 5. Connect a bank

Do this **in a computer's browser, not the Home Screen app**. A bank that signs
you in on its own site returns you to `/plaid/oauth`, and the installed app
can't receive that return trip.

1. *Settings → Bank connections → Connect a bank*. Plaid's window opens; pick
   the bank and sign in. Your bank password goes to Plaid and the bank, never
   to Stash.
2. Choose which of that login's accounts to share.
3. Back in Settings, set each account's **Stash account**, or **Don't
   import** for one you don't track. Until you pick, that account's lines
   wait rather than guess.

Each connection starts in **Shadow** and records only lines that post **from
that day on**. Earlier lines are history that Reconcile already covers, and
recording them would re-create things you dismissed there.

## 6. A week in Shadow, then Live

In Shadow every line is read and decided, but nothing is written. The
**Shadow report** tab (*Settings → Email sync → Email activity*, or the
"Shadow report →" link on the connection) lists what each line would have
done, next to what you logged by hand. Look for:

- **"Would be created" lines you already have.** That's a double, usually a
  merchant named differently in the alert and on the statement. Note the
  example before going live.
- **Card payments and transfers.** Each should complete or join the one
  already recorded, not appear as a second transfer.

When a week looks right, switch that bank to **Live**. Lines that arrived in
Shadow stay Shadow; nothing is backfilled.

## Other people on this Stash

Anyone not in `PLAID_ALLOWED_EMAILS` sees step-by-step instructions under
*Settings → Bank connections* instead of a Connect button:

1. Sign up at [dashboard.plaid.com](https://dashboard.plaid.com/signup) and
   request the free Trial plan.
2. Add this Stash's `/plaid/oauth` address (shown, with a Copy button) under
   *Developers → API → Allowed redirect URIs* in **their** Plaid Dashboard.
3. Paste their client ID and Production secret, then **Check and save**.

Stash checks the keys with Plaid by making a Link token, which creates
nothing and uses no connection, before saving. That also catches a
missing redirect URI. The secret is stored encrypted under `PLAID_TOKEN_KEY`
(`plaid_credentials`) and never returned. Their connections count against
their plan, not yours. The form says plainly that whoever runs the server
could technically decrypt their secret.

Each connection records which keys made it (`plaid_items.uses_own_keys`),
because an access token only works with the client ID that created it.
Replacing keys with another Plaid account's, or removing them, is refused
while banks are still connected with them.

## Timing and pending charges

- **Purchase → posted:** a charge is *pending* at the bank first, then
  posts 1–5 business days later. Weekends and holidays add to that.
- **Bank → Plaid:** Plaid checks each bank 1–4 times a day, depending on
  the bank. **Sync now** also asks Plaid to check the bank right away
  (`/transactions/refresh`, included in the Trial plan); what it finds
  arrives a few minutes later.
- **Plaid → Stash:** seconds. Plaid's webhook triggers a sync, and the Gmail
  poller's check-in catches any connection quiet for 6 hours.

Stash **never records a pending line from Plaid.** Pending lines change
amount (tips, gas holds) or vanish (cancelled holds), and Plaid replaces
each one with a new posted line. The email alert covers the pending window
instead: it shows as "pending" in To categorize. When the posted line
arrives:

- **Same amount:** the alert's row is marked posted. It's no longer
  pending, so a later purchase at the same place can't be merged into it
  as a "tip".
- **Different amount, same merchant name:** the row's amount is updated,
  with a history line.
- **Different amount and the merchant named differently:** this can
  double. Check the shadow report for it.
- **Never posts** (a cancelled hold): the alert's row stays. Reconcile's
  **From alerts** chip lists alert rows with no statement line yet.

## Keeping something out of the budget

Use **Don't categorize** on the To categorize screen for a purchase that
isn't really yours, such as a meal you covered and were paid back for. It
becomes a transfer from that account to "Other". That's the mirror of a
Venmo payback, a transfer from "Other" into Venmo, so the two cancel out:
neither touches the budget, and both balances move. It has an Undo.

Don't **delete** instead. The row is what tells the next alert or bank-feed
line "already recorded". Delete an alert's row while it's still pending,
and the posted line adds it right back a day or two later. Deleting also
takes it out of the balance until the next statement upload.

## Checking balances

*Settings → Bank connections* shows what each bank says, fetched from Plaid
on each visit and never stored. Compare the bank's **current** balance with
Stash's on the dashboard. "Available" also subtracts pending holds, which
Stash doesn't count.

## Day to day

- New lines arrive on their own. Plaid tells Stash through the webhook, and
  the Gmail poller's 15-minute check-in also syncs any connection that hasn't
  synced in 6 hours. **Sync now** forces a check.
- When a bank asks you to sign in again (about every few months, or after a
  password change), the connection shows **Sign in again**.
- **Disconnect** tells Plaid to stop reading the bank. Transactions it already
  added stay. Reconnecting uses another of the Trial's 10 slots.
- If the person who connected a bank leaves the household, its sync stops on
  its own. Disconnect it.

## Troubleshooting

| Symptom | Cause |
|---|---|
| "Bank connections aren't set up on this deployment" | One of the variables in step 2 is missing; redeploy after adding it. |
| `INVALID_FIELD` / redirect URI error from Plaid | `PLAID_REDIRECT_URI` doesn't exactly match the one allowed in the Dashboard. |
| Connected, but no lines | Plaid's first pull takes minutes to a few hours. Lines from before the connection day are never recorded. |
| "N waiting" on an account | Pick its Stash account (or Don't import). |
| `token_key_invalid` | `PLAID_TOKEN_KEY` isn't 32 base64 bytes, or it changed without re-encrypting. Put the old key back, or follow the rotation steps in `docs/security.md`. |

## How it works (for maintainers)

- `lib/plaid/client.ts` — the Plaid REST calls (no SDK).
  `lib/plaid/tokenCrypto.ts` — AES-256-GCM for access tokens at rest.
- `lib/plaid/sync.ts` — `/transactions/sync` with a cursor and a per-connection
  lease. Store, then process: each posted line becomes an `email_events` row,
  `plaid:<transaction_id>` with `feed = 'plaid'`, holding the Plaid
  transaction in `raw_text`, which no route selects. The poller can't create
  one: its id validation rejects `:`, and only the server sets `feed`.
- `lib/plaid/toAlert.ts` — PURE mapping to a `postedSummary` ParsedAlert,
  reusing the Wells Fargo rundown's line patterns. `PLAID_MAPPER_VERSION` is
  stored per event.
- `lib/email/pipeline.ts` — `processFeedEvent` branches before the ignore
  list, parser and DKIM, then shares `decideAndApply` with email alerts.
- `/api/plaid/webhook` is public and is only a **hint**. It takes Plaid's
  `item_id` from the request, and the data then comes from Plaid with Stash's
  own secret. A forged webhook can at most trigger a throttled pull.
- Rows the feed creates have `source = 'email'`, so every alert-row behavior
  (To categorize, the "From alerts" chip, hand-entry absorbs) applies. The
  event's `feed` column says where a row came from.
- Not applied (counted only): Plaid's `removed` and `modified` lines. A posted
  line is rarely either.
