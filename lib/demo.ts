/**
 * Demo mode: the same app on a database of made-up data, for showing Stash to
 * people without showing anyone's real money. See docs/demo.md.
 *
 * One switch, `NEXT_PUBLIC_STASH_DEMO=1`, read by the server, the middleware
 * and the sign-in page alike. It is NEXT_PUBLIC_ so the client can see it, and
 * it is inlined at build time: a deployment either is the demo or it isn't.
 * Never set it on the real deployment.
 *
 * PURE apart from reading that variable: no imports, so the Edge middleware
 * can use it.
 */

/** The one demo person. `.example` is reserved (RFC 2606): it can't be a real inbox. */
export const DEMO_EMAIL = "demo@stash.example";

export function isDemo(): boolean {
  return process.env.NEXT_PUBLIC_STASH_DEMO === "1";
}

/** What a blocked request is told. */
export const DEMO_BLOCKED_MESSAGE = "Not available in the demo.";

/**
 * Requests the demo refuses: everything that reaches outside Stash (Plaid, the
 * Gmail poller, push, invite email) or would let a visitor attach something
 * real to a database anyone can open (their own Plaid keys, a Shortcut token).
 * Reading and changing the made-up data stays allowed; that is the demo.
 *
 * - `/api/auth/signin`, `/api/auth/callback`: email sign-in. The demo's only
 *   way in is /api/demo/signin, and it sends no email.
 * - `/api/ingest`: the Shortcut and the Gmail poller, bearer-only.
 * - `/api/plaid`: all of it except the plain connection list (GET /api/plaid).
 *   Even GET /api/plaid/balances calls Plaid.
 * - Writes to `/api/push`, `/api/tokens`, `/api/household`: devices, tokens and
 *   invites belong to real people.
 */
export function isDemoBlocked(pathname: string, method: string): boolean {
  const m = method.toUpperCase();
  const write = m !== "GET" && m !== "HEAD";
  const under = (prefix: string) => pathname === prefix || pathname.startsWith(`${prefix}/`);

  if (under("/api/auth/signin") || under("/api/auth/callback")) return true;
  if (under("/api/ingest")) return true;
  if (under("/api/plaid")) return !(pathname === "/api/plaid" && !write);
  if (write && (under("/api/push") || under("/api/tokens") || under("/api/household"))) return true;
  return false;
}
