# Demo deployment

A second copy of Stash for showing people how it works. It runs the same code
against a separate database of made-up data. Visitors press **Try the demo**
instead of signing in by email.

It's the real app, not a mock. Every page, the matcher and the budget run the
code that runs in production, so the demo can't drift from what Stash
actually does.

## What demo mode changes

Demo mode is one variable, `NEXT_PUBLIC_STASH_DEMO=1` (`lib/demo.ts`). It is
inlined at build time, so a deployment either is the demo or isn't. **Never
set it on the real deployment.**

- **Sign-in:** the email form is replaced by **Try the demo**
  (`/api/demo/signin`), which signs the visitor in as `demo@stash.example`. The
  route answers 404 on any deployment that isn't the demo.
- **Refused routes** (403, in `middleware.ts` before any other rule):
  - email sign-in
  - `/api/ingest/*`
  - all of `/api/plaid/*` except the plain connection list
  - writes to `/api/push`, `/api/tokens` and `/api/household`

  Nothing in the demo reaches Plaid, Gmail or a phone, and no one can attach
  a real bank or key to it.
- **A "Demo · made-up data" badge** shows on every page.
- **Everything else works,** including editing. Every visitor shares the one
  demo person and sees the others' changes until the next reset.

The demo deployment holds no real secrets: no Plaid keys, no Gmail password,
no real `DATABASE_URL`. Even a bug in the demo can't reach real data.

## One-time setup

1. **Demo database.** Create a new, free Neon project, and copy its
   connection string (Neon console → Connect).
2. **Local file.** Paste the string into `.env.demo.local` as `DATABASE_URL`.
   The file is git-ignored and already holds `NEXT_PUBLIC_STASH_DEMO=1` and a
   demo-only `AUTH_SECRET`.
3. **Fill it.** Run `npm run demo:seed`. On an empty database it first applies
   `docs/neon-setup.sql`.
4. **Prime Reconcile.**
   1. Run `npm run dev:demo`.
   2. Open http://localhost:3100 and press **Try the demo**.
   3. Open any account in Reconcile and press **Re-match** once. It is on an
      account's own page, not the All view, and it matches every account.

   The seed stores bank statements, not matches, so the real matcher does the
   linking. Its results are saved in the database, so this one step serves
   the hosted demo too.

   Transfers are the exception. They never auto-match: a person approves
   each leg. So the seed stores the approvals for transfers older than 12
   days, in the same shape `/api/reconciliation/transfer-claims` writes them.
   The most recent ones stay open, so there's something to approve.
5. **Vercel.** An unused project can be re-pointed; nothing about it has to
   be new.
   - **Git:** Settings → Git → disconnect the old repository, then connect
     `Stash-Gold`, production branch `main`.
   - **Framework:** Settings → Build and Deployment → Framework Preset
     **Next.js**. Clear any custom Root Directory, Build Command or Output
     Directory left over from the old app.
   - **Environment variables:** delete every variable from the old app. Then
     add, for Production:
     - `DATABASE_URL`: the demo connection string
     - `AUTH_SECRET`: a new random string (`npx auth secret`, or any 32+
       random characters), not the real deployment's
     - `NEXT_PUBLIC_STASH_DEMO`: `1`

     - Optional, for live stock prices: `ALPACA_API_KEY_ID` and
       `ALPACA_API_SECRET_KEY`, from a separate paper account (see the end
       of this page)

     Nothing else. No `AUTH_URL` is needed, because Vercel supplies the host.
   - **Deployment Protection:** turn off Vercel Authentication if people
     without a Vercel login should be able to open it.
   - **Deploy:** Deployments → Redeploy, or push to `main`. Every push to
     `main` now deploys both projects.

## Resetting

Run `npm run demo:seed`, then repeat the Re-match step above. The seed deletes
the demo person and builds them again, which signs every visitor out. Dates
are relative to the day it runs, so a reset also brings the demo up to date.

## Safety rails in the seed

`scripts/seed-demo.ts` reads `.env.demo.local` only, never `.env.local`. It
refuses to run when:

- `NEXT_PUBLIC_STASH_DEMO=1` isn't set in that file,
- its `DATABASE_URL` is the same database as `.env.local`'s, or
- the database has any user besides `demo@stash.example`.

The last check is the real guard. The demo lets no one else sign in, so
another user means this isn't the demo database.

## Running it locally

`npm run dev:demo` serves http://localhost:3100 beside the real `npm run dev`
on :3000. It builds into `.next-demo`, and it blanks every variable in
`.env.local` before applying `.env.demo.local`. Next never overrides a
variable that is already set, even to an empty string, so none of the real
keys reach the demo server.

This is also how UI changes are checked headlessly: a headless browser signs
in with Try the demo and takes screenshots. No real account and no emailed
code are involved.

## Every name is invented, except the stocks

The repo is public. The merchants, people and employer in the seed are
fictional; keep it that way when adding data.

The brokerage holds real stocks: AAPL, GOOG, NVDA, HD, TSLA and SPCX. They are
public companies, not anyone's data.

- **At seed time:** with `ALPACA_API_KEY_ID` / `ALPACA_API_SECRET_KEY` in
  `.env.demo.local`, the seed stores today's real prices and the previous
  close. Without them, built-in prices from early December 2026 stand.
- **Live:** with the same two variables on the demo Vercel project, Net
  Worth reprices the stocks live like any household's (`lib/quotes/`).

Use a **separate** Alpaca paper account for the demo, so its keys can be
revoked without touching the real Stash. Alpaca's free data is meant for
personal use. Showing the demo to a few people is the intended use; a widely
posted link is a reason to leave the keys off.
