import { NextRequest, NextResponse } from "next/server";
import { getSql } from "@/lib/db";
import { tokenKeyConfigured } from "@/lib/plaid/credentials";
import { refreshHoldingsForWebhook } from "@/lib/plaid/holdings";
import { handleWebhookForItem } from "@/lib/plaid/sync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Plaid's webhook. PUBLIC: no session, no bearer token (middleware lets
 * /api/plaid/webhook through).
 *
 * Treated as a HINT, never as data. The only thing taken from the request is
 * Plaid's item_id, used to find which connection to look at; the transactions
 * and any error state are then fetched from Plaid with Stash's own secret. So
 * a forged webhook can at most make Stash ask Plaid for news (throttled to
 * once per 30 seconds per connection) — it can't add, change or attribute a
 * transaction. That is why it needs no signature check, and why invariant 2
 * (identity never from a request body) holds: the scope comes from Stash's
 * own row for that item.
 *
 * Always 200 for anything well-formed, so Plaid doesn't retry. Never logs the body.
 */

const SYNC_CODES = new Set([
  "SYNC_UPDATES_AVAILABLE",
  // Legacy transactions webhooks, still sent to some integrations.
  "INITIAL_UPDATE",
  "HISTORICAL_UPDATE",
  "DEFAULT_UPDATE",
  "TRANSACTIONS_REMOVED",
]);
const STATUS_CODES = new Set(["ERROR", "PENDING_EXPIRATION", "PENDING_DISCONNECT", "USER_PERMISSION_REVOKED", "LOGIN_REPAIRED"]);

export async function POST(request: NextRequest) {
  if (!process.env.DATABASE_URL || !tokenKeyConfigured()) {
    return NextResponse.json({ error: "Not configured" }, { status: 503 });
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const type = typeof body.webhook_type === "string" ? body.webhook_type : "";
  const code = typeof body.webhook_code === "string" ? body.webhook_code : "";
  const itemId = typeof body.item_id === "string" ? body.item_id.trim() : "";
  if (!itemId || itemId.length > 200) return NextResponse.json({ ok: true, ignored: "no_item" });

  const kind =
    type === "TRANSACTIONS" && SYNC_CODES.has(code)
      ? "sync"
      : type === "ITEM" && STATUS_CODES.has(code)
        ? "status"
        : type === "HOLDINGS" && code === "DEFAULT_UPDATE"
          ? "holdings"
          : null;
  if (!kind) return NextResponse.json({ ok: true, ignored: "not_handled" });

  try {
    // Holdings changed (lib/plaid/holdings.ts): re-read them from Plaid, the
    // same hint-only way, throttled per connection.
    if (kind === "holdings") await refreshHoldingsForWebhook(getSql(), itemId);
    else await handleWebhookForItem(getSql(), itemId, kind);
  } catch (err) {
    console.error("plaid: webhook handling failed", type, code, err instanceof Error ? err.message : "unknown error");
  }
  return NextResponse.json({ ok: true });
}
