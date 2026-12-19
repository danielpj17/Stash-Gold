import { NextRequest, NextResponse } from "next/server";
import { listAccounts } from "@/lib/accounts";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import { entryCategoryKnown, insertOrLinkTransaction, insertTransaction, parseTransactionInput } from "@/lib/transactions";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Cheap abuse guard without Redis: count recent Shortcut inserts in this data
 * scope. Household-wide rather than per-person, because it protects the
 * database rather than arbitrating between two spouses — and `user_id` is the
 * indexed column. 30/min is far above two people's real usage either way.
 *
 * Only `source = 'shortcut'` rows count: email sync can write a burst after an
 * outage, and that must not 429 the Shortcut.
 */
const MAX_PER_MINUTE = 30;

/**
 * Log a transaction from the iOS Shortcut — no login, no cookie.
 *
 * A Shortcut is a fixed HTTP request: there's no browser to run an OAuth
 * redirect and no way to prompt for a password, so a long-lived per-user bearer
 * token is the only mechanism that can identify the user with zero interaction.
 *
 * Deliberately token-only: a stolen session cookie can't reach this endpoint,
 * and an ingest token can't be used to mint more tokens (see /api/tokens, which
 * is session-only). The body accepts the aliases the existing Shortcut already
 * sends, so migrating it means changing the URL and adding one header.
 */
export async function POST(request: NextRequest) {
  const ctx = await requireUser(request, { bearerPurpose: "shortcut" });
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId, actorId, via } = ctx;

  if (via !== "token") {
    return NextResponse.json(
      { error: "Send an ingest token: Authorization: Bearer stsh_…" },
      { status: 401 },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = parseTransactionInput(body);
  if ("error" in parsed) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }

  try {
    const recent = (await sql`
      SELECT count(*)::int AS n
      FROM transactions
      WHERE user_id = ${userId} AND source = 'shortcut' AND created_at > now() - interval '1 minute'
    `) as Array<{ n: number }>;
    if (Number(recent[0]?.n ?? 0) >= MAX_PER_MINUTE) {
      return NextResponse.json(
        { error: "Too many transactions in the last minute. Try again shortly." },
        { status: 429 },
      );
    }

    // An `account` this scope doesn't own is worse than none at all: the row
    // saves, shows up in lists and counts against budget, but
    // `computeAccountBalances` skips unrecognised keys (that's how transfers to
    // "Cash"/"Parents" move only one side), so the balance silently never
    // moves. The Shortcut's picker can hand us a stale id — an account
    // soft-deleted between the fetch and the post — so drop anything that
    // doesn't resolve and let insertTransaction fall back to the default.
    //
    // Scoped to this route on purpose: `insertTransaction` is shared with the
    // web form, where the account comes from a live picker and is already good.
    if (parsed.kind !== "transfer" && parsed.account) {
      const live = await listAccounts(sql, userId);
      const known = live.some((a) => !a.isDeleted && a.isActive && a.id === parsed.account);
      if (!known) parsed.account = null;
    }

    // actorId is the token's owner, so in a shared household each spouse's
    // Shortcut attributes to them without the Shortcut sending anything extra.
    //
    // When email sync is live and a card alert already recorded this purchase,
    // the Shortcut entry answers it instead of adding a second row (plan §5.7).
    // A category this household doesn't have — the Shortcut's list is typed
    // into it, so it can still offer one since renamed or deleted — is not
    // refused (the person logged real money) and not saved under a dead
    // name: the expense waits in To categorize for a category.
    const result = (await entryCategoryKnown(sql, userId, parsed))
      ? await insertOrLinkTransaction(sql, userId, parsed, actorId, { source: "shortcut" })
      : {
          row: await insertTransaction(sql, userId, parsed, actorId, { source: "shortcut", needsCategory: true }),
          absorbed: null,
          possibleDuplicateOf: null,
        };
    const row = result.row;
    return NextResponse.json(
      {
        id: row.rowId ?? row.transferRowId ?? null,
        kind: parsed.kind,
        amount: parsed.amount,
        occurredAt: parsed.occurredAt,
        matchedCardAlert: result.absorbed !== null,
        possibleDuplicate: result.possibleDuplicateOf !== null,
      },
      // Always 201, even when it answered a card alert: the existing Shortcut
      // may key on the status code, and from its side the log succeeded.
      { status: 201 },
    );
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to save transaction" },
      { status: 502 },
    );
  }
}
