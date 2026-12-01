# Bank feed through Plaid — setup

Email alerts are instant but incomplete: card refunds, pay-at-pump gas,
interest, fees and many debit and recurring charges send no email at all. The
bank feed fills those gaps with each bank's transactions, pulled through
[Plaid](https://plaid.com). They usually arrive within hours, while still
pending, and are updated when they post.

Every line runs through the same pipeline as a Wells Fargo "Your account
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
   wait rather than guess. **Add all to Stash** (or "+ Add to Stash as a new
   account" in one account's list) creates a Stash account for each one
   instead: named after the bank and the account, of the matching kind
   (`lib/plaid/newAccount.ts`), renamed with the pencil. A new user needs
   no accounts set up in Reconcile first; CSV formats only matter for
   uploading statements. Its balance needs no setting up either: a fed
   account shows the bank's own (see "Balances").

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

Someone for whom Plaid is the only source (no email sync, nothing logged by
hand) has nothing for the shadow report to compare against. For them a
Shadow week only loses that week, so the user guide tells them to switch to
Live right away.

## Other people on this Stash

Anyone not in `PLAID_ALLOWED_EMAILS` sees step-by-step instructions under
*Settings → Bank connections* instead of a Connect button. To send someone
the whole walkthrough, from a Plaid sign-up to renamed accounts and starting
balances, give them **`/guide/bank-feed`** on your deployment (they sign in to
Stash first, then land on it):

1. Sign up at [dashboard.plaid.com/signup](https://dashboard.plaid.com/signup)
   (use: **Personal**, not App user; the team name is any label, since Link
   shows `client_name` "Stash") and apply for the free Trial plan at
   [dashboard.plaid.com/trial-plan](https://dashboard.plaid.com/trial-plan).
   Plaid offers it to new teams in the US and Canada. For the link it asks
   for, the deployment's own address works; the use-case sentence and
   "Transactions" as the product are in `lib/plaidSignup.ts`. Most
   applications are approved right after identity verification, and the
   rest within 2–3 business days.
2. Add this Stash's `/plaid/oauth` address (shown, with a Copy button) under
   [Developers → API](https://dashboard.plaid.com/developers/api) → *Allowed
   redirect URIs* in **their** Plaid Dashboard.
3. Paste their client ID and Production secret from
   [Developers → Keys](https://dashboard.plaid.com/developers/keys), then
   **Check and save**.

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

- **Purchase → pending at the bank:** at once. A card alert email arrives
  within minutes, so it's still the fastest notice.
- **Bank → Plaid:** this is the delay. On its own, Plaid checks each bank
  1–4 times a day. Stash asks it to check **now** every 15 minutes, whenever
  Stash is opened, and on **Sync now** (`/transactions/refresh`, free on the
  Trial plan). What Plaid finds arrives a minute or two later.
  - Some banks refuse these checks. **Capital One credit cards** do, so they
    update only on Plaid's own schedule; keep Capital One's alert emails on
    for those.
  - *Settings → Bank connections* shows each bank's state, and *Sync status*
    shows when Plaid last actually got data from each bank.
  - The switch is **Check the bank every 15 minutes**, on each connection.
    Turn it off only on a Plaid plan that bills each check.
- **Plaid → Stash:** about a second. Plaid's webhook triggers a sync. The
  15-minute schedule also syncs any connection quiet for 3 hours, and so
  does the Gmail poller's check-in for one quiet 6 hours.
- **Pending → posted:** 1–5 business days.

So a charge no alert email covers reaches To categorize, and your phone,
within hours, **while it's still pending**. It doesn't wait days to post.
Some banks don't send pending data at all; for those, lines arrive when they
post.

**One row per charge, kept up to date.** A pending line is recorded like a
card alert at the swipe. Plaid never edits a pending line: when the charge
posts, Plaid adds a new posted line that names the pending one it replaces.
Stash follows that link:

- **Posted:** the same row is updated to the posted amount, with a history
  line if it changed (a tip, a gas fill-up), and marked posted. Never a
  second row.
- **Changed while pending:** Plaid reports the update; the row follows it.
- **Cancelled** (a released hold that never posts): the row that pending
  line created is deleted, if it's still pending and not reconciled.
- **A card alert as well:** whichever arrives second is recognized as the
  same charge: same account, same amount, within a day, however each
  words the merchant. When the charge posts, the alert's row is the one
  that's updated.
- **Never seen pending:** the posted line goes through the usual "already
  recorded?" check. A pre-tip card alert is updated to the posted total,
  and a gas hold to the fill-up.
- **Reconciled rows** keep their statement amount; nothing overrides it.

Two charges of the same amount on one account within a day, where only one
had an alert, can be taken for one. Reconcile shows the second as unmatched.

## Venmo

If Venmo appears in Plaid's bank search, connect it like a bank. Stash
knows the account is Venmo from the connection itself, so there's nothing to
set on the Stash account, and one made with **Add to Stash** works too. Its
lines follow the same rules as Venmo's receipt emails:

- A payment to a person asks for a category with nothing pre-filled, every
  time. "Always file <name> this way" still works.
- Money someone sends you is a transfer from "Other" into that Venmo
  account. It counts as a payback, not Income.
- A cash-out or "add money" is a transfer between Venmo and the bank. Venmo's
  line and the bank's deposit can arrive up to 5 days apart, and whichever
  comes second completes the one transfer.
- A card charge that paid for a Venmo payment is a transfer from the card to
  Venmo. With two Venmo accounts, the Venmo payment fills in which one.
- Money between the names under *Settings → Email sync → Venmo and Zelle
  names that mean "us"* is ignored.
- If Venmo's receipt emails also come in for that account, nothing doubles:
  whichever arrives second is a duplicate.

Plaid lines don't carry the note you typed, so the description reads
"Venmo to <name>". Plaid doesn't publish how it words Venmo lines, so keep
the connection in Shadow for the first week and watch for two signs the
wording differs: a cash-out that asks for a category, or a payment named by
its note instead of the person. If you see either, send one line from the
Shadow report.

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

## Balances

For every account a bank connection feeds, **the bank's balance is Stash's
balance**, on the dashboard, Reconcile and Net worth alike. It's the bank's
**current** (posted) balance, as Plaid last saw it, refreshed on every sync.
A card's shows as what you owe. "Available" also subtracts pending holds and
isn't used.

Reconcile shows Stash's own count next to the bank's figure. A gap between
them is usually a pending charge the bank hasn't posted yet, or something
missing or logged twice. **Sync status** helps find which. If a connection
stops updating for 3 days (it needs you to sign in again), that account goes
back to Stash's own count until you reconnect, and Reconcile says so.

Accounts with no bank connection (cash, an account Plaid doesn't cover) keep
working exactly as before: statements and logged entries.

When several accounts from **one** bank login feed the same Stash account,
their balances are added together. A single "Fidelity" account in Stash can
take a Roth IRA, an HSA and a brokerage account this way. The same account
seen through **two** logins is the same money twice, so only the fresher
figure counts.

## Investments (brokerages)

A brokerage connects with **Connect a brokerage** (investments only), or
with **Connect a bank** if Plaid also has transactions for it (Fidelity
does). Plaid lists an institution only if it has every product asked for,
so Robinhood, Schwab, Vanguard and other brokerages without transactions
appear only under Connect a brokerage. Some brokerages need turning on in
the Plaid Dashboard first (*OAuth institutions*); Plaid says Schwab is
enabled automatically, which can take up to 5 business days. Either way the
accounts (IRA, Roth IRA, HSA, brokerage, …) show on **Net worth →
Investments**:

- each account's value (the brokerage's own figure, like any bank balance);
- its holdings: ticker, shares, price, value, and gain against cost basis
  where the brokerage reports one;
- **the day's change**: per holding, shares × (today's price − the previous
  close), the way brokerages count "today". It's market movement only, so
  money paid in or taken out isn't counted as a gain. From Plaid alone this is
  the last full session's move: Plaid updates holdings at least once each
  market day, mostly overnight. With live prices (below) it's today's.

### Live prices (optional)

With Alpaca keys set (`ALPACA_API_KEY_ID`, `ALPACA_API_SECRET_KEY`: a free
paper-trading account's), Net Worth prices **stocks and ETFs** live while
it's open and the market is, checking every minute (lib/quotes/). The price
is IEX's real-time trade, or every exchange's 15-minute-delayed trade when
IEX's is over 5 minutes old; "today" is measured from the official previous
close. Mutual funds have no live price anywhere (one NAV a day, after the
close) and money markets stay $1.00, so both keep the brokerage's price.
Shares and cost basis still come from Plaid daily, so a trade made today
shows tomorrow.

**Pre-market (4:00–9:30 AM ET) and after-hours (4:00–8:00 PM ET)** trading
shows on a line of its own ("After hours −$12.40 (−0.05%)") for each holding,
account and the total. It's every exchange's trading, 15 minutes delayed (the
free real-time IEX feed barely trades then). Like a brokerage's, it is not
added to Value or "today", which stay at the official close. The page keeps
checking every minute during those hours too. On the few early-close days,
after-hours shows from 4:01 PM.

One cache row per household (`live_quote_cache`, migration 016): both
people share one fetch a minute, and nothing is fetched while the market is
closed or nobody is looking. Account Balances and the net worth totals on
that page move with the live prices; elsewhere balances stay the
brokerage's daily figure. Check the keys and feeds with
`node --env-file=.env.local scripts/verify-alpaca.mjs`. Alpaca's free data is
for the account holder's personal use: fine for one household's own Stash,
not for serving other people.

Holdings are fetched hourly at most (lib/plaid/holdings.ts), on Plaid's
`HOLDINGS` webhook and on **Sync now**. A connection made for transactions
gains Plaid's Investments product the first time Stash asks; Connect a bank
asks for that consent up front, so a brokerage connected that way shares
holdings at once. If Plaid answers that the person never agreed to share
holdings (a connection made before that),
*Settings → Bank connections* shows **Allow holdings**, a one-time sign-in
that asks for exactly that.

**An investment account never touches the budget.** Its dividends, trades
and contributions as the brokerage sees them are skipped by the sync. The
checking side of a contribution still arrives like any other line. Pick a
Stash account for it or not:

- **Net Worth only** (the default): its value is added to Total net worth.
  It isn't added to Liquid net worth, because a retirement account isn't cash
  on hand.
- **A Stash account** (say, one you log transfers into): that account's
  balance becomes the brokerage's figure, summed over every account picked
  for it, and Net worth counts it there, once. Reconcile and Sync status
  don't compare it with Stash's own count, because the gap would just be
  market movement.

## Sync status

*Settings → Sync status* shows, for the last 30 days:

- **Alert emails**: whether the Gmail poller is checking in, and any emails
  that couldn't be read.
- **Bank feed**: each connection's state and last sync.
- **Per account**: how many alerts and bank-feed lines arrived and what each
  became. It also shows who reported each transaction: **both** (they
  agree), **email only**, or **bank feed only**, meaning what alerts missed.
  An alert the bank never posted after 5 days is flagged. It's usually a
  cancelled hold, something recorded twice, or a line the feed missed.
- **Latest activity**: every email and bank line as it arrives, with what
  happened to it. In Shadow, it shows what *would* have happened.

### The 15-minute schedule

Vercel's free plan runs a scheduled job only once a day, so the schedule is
a GitHub Actions workflow in this repository (`.github/workflows/plaid-tick.yml`,
"Bank feed check"). It calls `https://stash-gold.vercel.app/api/plaid/tick`;
a copy deployed elsewhere sets the repository **variable** `STASH_URL`.

- It needs nothing else to run. The endpoint takes nothing from the request
  and checks each connection at most once per 14 minutes, however often it's
  called.
- To accept only this job, put the same random value in the repository
  **secret** `PLAID_TICK_SECRET` and in Vercel's `PLAID_TICK_SECRET`.
- GitHub can start a scheduled run several minutes late. It pauses the
  schedule after 60 days without a commit; re-enable it under
  *Actions → Bank feed check*.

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
| "N waiting" on an account | Pick its Stash account, add it to Stash, or Don't import. |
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
- Pending → posted, modifications and cancellations follow Plaid's own links
  (see "Timing and pending charges"). A removed POSTED line (a rare reversal)
  is counted, not applied.
