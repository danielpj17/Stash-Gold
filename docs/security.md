# Security

Where Stash's secrets live, how to rotate each one, and the controls the code
relies on, so a later change doesn't quietly undo one.

## Where secrets live

| Secret | Where it lives | What it does |
|---|---|---|
| `DATABASE_URL` | Vercel env, `.env.local` | Neon connection; the role password is inside the URL |
| `AUTH_SECRET` | Vercel env, `.env.local` | Auth.js CSRF tokens; hashes sign-in links and codes |
| `EMAIL_SERVER_PASSWORD` | Vercel env, `.env.local` | Gmail App Password for sign-in and invite email |
| `VAPID_PRIVATE_KEY` / `VAPID_PUBLIC_KEY` | Vercel env, `.env.local` | Signs web push |
| Ingest tokens (`stsh_…`) | iOS Shortcut; Apps Script → Script Properties → `STASH_TOKEN` | Bearer auth for `/api/ingest*`. Only the SHA-256 is stored (`user_tokens`) |
| `PLAID_SECRET` (with `PLAID_CLIENT_ID`) | Vercel env, `.env.local` | Authenticates every Plaid API call (bank feed, `docs/plaid-setup.md`) |
| `PLAID_TOKEN_KEY` | Vercel env, `.env.local` | AES-256-GCM key for Plaid access tokens at rest (`plaid_items.access_token_enc`) |
| Plaid access tokens | Neon, encrypted under `PLAID_TOKEN_KEY` | Read one bank login's transactions. Useless without the client ID + secret that made them; never sent to a browser |
| Other people's own Plaid secrets | Neon (`plaid_credentials`), encrypted under `PLAID_TOKEN_KEY` | Bring-your-own Plaid keys for users not in `PLAID_ALLOWED_EMAILS`. Never returned by any route |
| `PLAID_TICK_SECRET` (optional) | Vercel env + GitHub repository secret | When set, the only caller `/api/plaid/tick` accepts. Unset, the endpoint is public but can do no more than the schedule does: each connection is checked at most once per 14 minutes, never one switched off |

`NEXT_PUBLIC_SHORTCUT_ICLOUD_URL` is public by design and isn't a secret.

Never commit a secret. `.env.*` is gitignored except `.env.example`, which
holds only blanks. GitHub secret scanning and push protection are on for this
repo. Mark every Vercel env var above as **Sensitive**, so it can't be read
back from the dashboard.

## Rotating a secret

Rotate when a secret was pasted somewhere it shouldn't be (a chat, a
screenshot, an issue, a log), was committed even briefly, or a device holding
it was lost. Rotate **first**. This repo is public, so a pushed secret is
exposed the moment it's pushed, and rewriting history doesn't take it back.

**`DATABASE_URL`.** Neon console → your branch → Roles → reset the password,
then put the new URL into Vercel (Production and Preview) and `.env.local`, and
redeploy. The old URL stops working at once, so the app is down from the reset
until the redeploy is live.

**`AUTH_SECRET`.** Generate a new one (`npx auth secret`), update Vercel and
`.env.local`, and redeploy. Nobody is signed out: with database sessions the
cookie is a lookup key, not something signed with this secret. Sign-in links
and codes already sent stop working; request a new one.

**`EMAIL_SERVER_PASSWORD`.** Google Account → Security → App passwords. Create a
new one, update the env var, redeploy, then revoke the old one. Changing the
Google account's password revokes every App Password, so sign-in email stops
until the new one is deployed.

**VAPID keys.** Run `npx web-push generate-vapid-keys`, update both keys, and
redeploy. No rebuild is needed, because the browser fetches the public key at
runtime. Existing subscriptions were made with the old key and push services
reject them with a 403, which `lib/push.ts` doesn't prune. On each device, turn
notifications off and back on in Settings → Notifications.

**Ingest tokens.** For the Shortcut: New Expense → iOS Shortcut → issue a new
token, paste it into the Shortcut, and revoke the old one. For email sync:
Settings → Email sync → new key, update `STASH_TOKEN` in the Apps Script's
Script Properties, then revoke the old one. Tokens belong to a person, so
revoking yours never touches a household member's.

**`PLAID_SECRET`.** Plaid Dashboard → Developers → Keys: create a new
Production secret, put it in Vercel and `.env.local`, redeploy, then delete the
old secret. Bank connections are unaffected: access tokens belong to the
`client_id`, not to the secret.

**`PLAID_TOKEN_KEY`.** Re-encrypt; don't just swap it. A new key alone makes
every stored access token unreadable. Syncs fail with `token_key_invalid`, and
even Disconnect can't tell Plaid to revoke a token it can't read. Recovering
would mean reconnecting every bank, and each reconnect uses one of the Trial
plan's 10 connections. Instead:

1. Generate a new key:
   `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`
2. `PLAID_TOKEN_KEY_OLD=<current> PLAID_TOKEN_KEY_NEW=<new> node scripts/rotate-plaid-token-key.mjs`
   is a dry run that checks every access token and every saved own-key secret
   decrypts. Run it again with `--apply`.
3. Set `PLAID_TOKEN_KEY` to the new key in Vercel and `.env.local`, and
   redeploy. Syncs between steps 2 and 3 fail, then retry on their own.

The key alone exposes nothing: it only matters together with a copy of the
database **and** `PLAID_SECRET`. If all three leaked, rotate `PLAID_SECRET`
first. That alone makes the copied tokens unusable. Then disconnect and
reconnect each bank for fresh tokens.

**Sessions.** Signing out ends that device's session. To end every session at
once, run `DELETE FROM sessions;`. For one person, add
`WHERE "userId" = '<their users.id>'`. Rotating `AUTH_SECRET` does **not** do
this.

## Controls the code relies on

- **HTTPS.** Vercel redirects http to https and sends HSTS (two years,
  `preload`). The Apps Script poller refuses a non-https `STASH_URL`, and SMTP
  runs over TLS on port 465.
- **Security headers** (`next.config.js`): framing refused
  (`X-Frame-Options` and `frame-ancestors`), `nosniff`, Referrer-Policy and
  Permissions-Policy are set, and `X-Powered-By` is off. The CSP is
  `frame-ancestors` **only**. A script policy needs nonces for Next's inline
  scripts and allowances for any third-party script, so treat it as its own
  change. Don't add `Cross-Origin-Opener-Policy: same-origin` without checking
  that third-party popups still work.
- **Sign-in.** A magic link plus an 8-character code (about 1.1 × 10¹² values),
  single-use, valid 15 minutes, hashed at rest. There's no attempt lockout;
  the code's size is the defence (`lib/signInCode.ts`). Stash has no
  passwords, so the email account's MFA is the app's MFA.
- **Bearer tokens.** 256 random bits, SHA-256 at rest, limited to one purpose
  (`shortcut` or `email`), revocable, and capped at 30 writes a minute per scope
  (`lib/apiAuth.ts`).
- **Logs.** Routes log `errorMessage(err)` (`lib/logError.ts`): the message and
  SQLSTATE, never the error object, whose `detail` quotes row values. No route
  logs a request body or selects `raw_text`/`raw_html`.
- **At rest.** Neon encrypts storage and backups. Ingest tokens, invite tokens
  and sign-in codes are stored hashed. Session tokens are stored as-is, which
  is the Auth.js adapter's default.
- **Retention** (`lib/retention.ts`, run by the poller's heartbeat every 15
  minutes): raw bank email bodies are cleared 90 days after Stash stores them,
  and expired sessions and sign-in tokens are deleted. Each run covers one data
  scope, so a Stash without the poller set up is never swept. An email past
  the window can no longer be re-read; Re-read, Unknown account and
  `email:reparse` all skip it.

## Dependencies

Run `npm audit` now and then. Turn on Dependabot alerts under the repo's
Settings → Code security.

Next.js is on 15.5.29 (React 19), the first release with every advisory open
against 14.x fixed, and `npm audit` is clean. Next 16 is the next step, but it
builds with Turbopack by default and next-pwa is a webpack plugin, so the
service worker (and push) needs a plan first. Defence in depth that stays
regardless of version:

- **Image optimizer** (the RCEs via SVG/AVIF, disk growth, DoS): Stash uses no
  `next/image`, and `images.unoptimized` in `next.config.js` turns
  `/_next/image` into a 404.
- **Server Actions, rewrites, WebSocket upgrades, i18n, CSP nonces,
  `beforeInteractive`, custom servers**: none used.
- **Dev server**: production is Vercel (Linux); the one Windows server is
  local `next dev`, and `npm run dev` binds it to localhost (`-H localhost`)
  so nothing else on the network can reach it.
- **Middleware/cache poisoning**: middleware is a cookie check only
  (`requireUser()` is the real gate), and every API response is per-user.

Build tooling is pinned past its advisories through `overrides` in
`package.json`: `serialize-javascript` ^7 (workbox-build's minifier, via
next-pwa) and `postcss` (Next 15.5 still pins its own 8.4.31; 16 doesn't). ESLint and
eslint-config-next were removed — no config was ever checked in, so they never
ran, and they were the only source of the vulnerable glob/minimatch. Drop
the overrides once Next 16 and a newer next-pwa make them unnecessary.

## Accounts (outside the code)

Turn on MFA for GitHub, Vercel and Neon, the Gmail that sends sign-in email,
and the Gmail inbox that receives bank alerts. Keep their passwords in a
password manager.
