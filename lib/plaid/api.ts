import { NextResponse, type NextRequest } from "next/server";
import { absoluteBaseUrl } from "@/lib/baseUrl";
import { PlaidApiError } from "@/lib/plaid/client";
import { tokenKeyConfigured } from "@/lib/plaid/credentials";

/** Shared bits of the /api/plaid routes. Server-only. */

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 503 when this deployment has no PLAID_TOKEN_KEY — the panel explains the setup. */
export function notConfigured(): NextResponse | null {
  if (tokenKeyConfigured()) return null;
  return NextResponse.json(
    { error: "Bank connections aren't set up on this deployment. See docs/plaid-setup.md.", notConfigured: true },
    { status: 503 },
  );
}

/** 403 for a scope with no keys it may use: it needs its own (Settings → Bank connections). */
export function needsOwnKeys(): NextResponse {
  return NextResponse.json(
    { error: "Add your own Plaid keys first (Settings → Bank connections).", needsOwnKeys: true },
    { status: 403 },
  );
}

/**
 * Where Plaid should send webhooks: this deployment's own route. Plaid needs a
 * public https URL, so a local dev server registers none ("Sync now" and the
 * heartbeat still work there).
 */
export function webhookUrl(req: NextRequest): string | null {
  const configured = (process.env.PLAID_WEBHOOK_URL ?? "").trim();
  if (configured) return configured;
  const base = absoluteBaseUrl(req);
  return base.startsWith("https://") ? `${base}/api/plaid/webhook` : null;
}

export function redirectUri(): string | null {
  const v = (process.env.PLAID_REDIRECT_URI ?? "").trim();
  return v || null;
}

/**
 * A Plaid failure as a response: its code only, never a body. A SETUP call
 * (`showPlaidMessage`, opening Link) also shows Plaid's own sentence: it names
 * the setting to fix, and that request carries no bank data. It is never logged.
 */
export function plaidErrorResponse(err: unknown, fallback: string, opts: { showPlaidMessage?: boolean } = {}): NextResponse {
  if (err instanceof PlaidApiError) {
    console.error("plaid:", fallback, err.errorCode, err.requestId);
    const said = opts.showPlaidMessage && err.plaidMessage ? ` Plaid says: "${err.plaidMessage}"` : "";
    const redirect = redirectUri();
    const hint =
      said && redirect && /redirect/i.test(err.plaidMessage ?? "")
        ? ` Check that ${redirect} is under Developers → API → Allowed redirect URIs in the Plaid Dashboard, saved.`
        : "";
    return NextResponse.json(
      { error: `${fallback} (${err.errorCode ?? `HTTP ${err.status}`}).${said}${hint}`, code: err.errorCode },
      { status: 502 },
    );
  }
  console.error("plaid:", fallback, err instanceof Error ? err.message : "unknown error");
  return NextResponse.json({ error: fallback }, { status: 500 });
}
