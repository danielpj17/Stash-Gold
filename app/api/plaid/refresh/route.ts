import { NextResponse } from "next/server";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import { errorMessage } from "@/lib/logError";
import { notConfigured } from "@/lib/plaid/api";
import { REFRESH_ON_OPEN_MINUTES, refreshDue } from "@/lib/plaid/refresh";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * POST — someone opened Stash: ask Plaid to check this scope's banks that
 * haven't been checked in the last 10 minutes (components/PlaidRefreshOnOpen).
 * What Plaid finds arrives a minute or two later through the webhook, with a
 * push for anything to categorize. Session only, scoped on `userId`; the
 * throttle is per connection, shared with the scheduler (lib/plaid/refresh.ts).
 */
export async function POST() {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;
  const off = notConfigured();
  if (off) return off;
  try {
    const report = await refreshDue(sql, { userId, minutes: REFRESH_ON_OPEN_MINUTES, max: 10, safetySyncMax: 1 });
    return NextResponse.json({ ok: true, checked: report.claimed });
  } catch (err) {
    console.error("plaid: refresh on open failed", errorMessage(err));
    return NextResponse.json({ ok: false }, { status: 502 });
  }
}
