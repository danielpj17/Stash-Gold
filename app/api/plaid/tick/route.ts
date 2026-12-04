import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getSql } from "@/lib/db";
import { errorMessage } from "@/lib/logError";
import { tokenKeyConfigured } from "@/lib/plaid/credentials";
import { refreshDue } from "@/lib/plaid/refresh";
import { snapshotDueScopes } from "@/lib/netWorth/server";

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
 * It also keeps Net Worth's daily snapshot (lib/netWorth/server.ts): each
 * household's today row, refreshed at most hourly, so a day keeps its last
 * figures. That runs whether or not Plaid is configured or its part failed.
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
  if (!process.env.DATABASE_URL) {
    return NextResponse.json({ error: "Not configured" }, { status: 503 });
  }
  const sql = getSql();
  let ok = true;
  if (tokenKeyConfigured()) {
    try {
      const report = await refreshDue(sql);
      console.log("plaid: tick", JSON.stringify(report));
    } catch (err) {
      ok = false;
      console.error("plaid: tick failed", errorMessage(err));
    }
  }
  try {
    const report = await snapshotDueScopes(sql);
    if (report.due > 0 || report.missingTable) console.log("net-worth: snapshots", JSON.stringify(report));
  } catch (err) {
    ok = false;
    console.error("net-worth: snapshots failed", errorMessage(err));
  }
  return ok ? NextResponse.json({ ok: true }) : NextResponse.json({ ok: false }, { status: 500 });
}

export async function POST(request: NextRequest) {
  return tick(request);
}
