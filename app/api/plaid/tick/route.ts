import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getSql } from "@/lib/db";
import { errorMessage } from "@/lib/logError";
import { tokenKeyConfigured } from "@/lib/plaid/credentials";
import { refreshDue } from "@/lib/plaid/refresh";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * The scheduler's tick (.github/workflows/plaid-tick.yml, every 15 minutes):
 * ask Plaid to check every due bank now, and sync any connection the webhook
 * has left alone too long. Stash has no cron of its own (Vercel Hobby's runs
 * once a day), and this is also the only safety net for someone who uses the
 * bank feed without the Gmail poller.
 *
 * PUBLIC — middleware lets /api/plaid/tick through — and a hint, like the
 * webhook: nothing is taken from the request. The work is throttled per
 * connection in the database (lib/plaid/refresh.ts `claimDue`), so however
 * often this is called, a connection is checked at most once per 14 minutes,
 * and never once its owner switched checks off. With `PLAID_TICK_SECRET` set
 * (and the same value as the workflow's secret), a request must also carry
 * it as `Authorization: Bearer <secret>`.
 *
 * Answers only `{ ok }`: what it did is logged, never returned.
 */
function authorized(request: NextRequest): boolean {
  const secret = process.env.PLAID_TICK_SECRET ?? "";
  if (!secret) return true;
  const given = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function tick(request: NextRequest) {
  if (!authorized(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!process.env.DATABASE_URL || !tokenKeyConfigured()) {
    return NextResponse.json({ error: "Not configured" }, { status: 503 });
  }
  try {
    const report = await refreshDue(getSql());
    console.log("plaid: tick", JSON.stringify(report));
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("plaid: tick failed", errorMessage(err));
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  return tick(request);
}
