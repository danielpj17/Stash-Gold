import { NextRequest, NextResponse } from "next/server";
import type { Sql } from "@/lib/db";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import { createAccount, isUniqueViolation } from "@/lib/accounts";
import { errorMessage } from "@/lib/logError";
import { UUID_RE } from "@/lib/plaid/api";
import { stashKindForPlaid, suggestAccountName } from "@/lib/plaid/newAccount";
import { processWaitingForAccount } from "@/lib/plaid/sync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * PATCH — which Stash account a bank account feeds.
 *
 *   { financialAccountId: "<uuid>" }   record its lines into that account
 *   { createAccount: true }            "Add to Stash": a NEW Stash account for it
 *   { skip: true }                     don't import it (e.g. an account you don't track)
 *   { financialAccountId: null }       undecided again: new lines wait
 *
 * `[id]` is Plaid's account_id. Lines that were waiting are processed now.
 *
 * `createAccount` is how someone starting with Plaid gets accounts without
 * creating each one in Reconcile first. It is still a person's pick: it only
 * ever creates, never matches a bank account to an existing Stash account.
 */
export async function PATCH(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId, actorId } = ctx;

  const plaidAccountId = String((await context.params).id ?? "").trim();
  if (!plaidAccountId || plaidAccountId.length > 200) {
    return NextResponse.json({ error: "id is invalid" }, { status: 400 });
  }
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  if (body.createAccount === true) return createAndLink(sql, userId, actorId, plaidAccountId);

  const skip = body.skip === true;
  let financialAccountId: string | null = null;
  if (!skip && body.financialAccountId !== null && body.financialAccountId !== undefined) {
    financialAccountId = String(body.financialAccountId);
    if (!UUID_RE.test(financialAccountId)) {
      return NextResponse.json({ error: "financialAccountId is invalid" }, { status: 400 });
    }
    // A live account in THIS scope — never an id from elsewhere.
    const owned = (await sql`
      SELECT 1 FROM financial_accounts
       WHERE user_id = ${userId} AND id = ${financialAccountId}::uuid AND deleted_at IS NULL
    `) as unknown[];
    if (owned.length === 0) return NextResponse.json({ error: "Account not found" }, { status: 404 });
  }

  const rows = (await sql`
    UPDATE plaid_accounts
       SET financial_account_id = ${financialAccountId}::uuid, skip = ${skip}, updated_at = now()
     WHERE user_id = ${userId} AND account_id = ${plaidAccountId}
    RETURNING account_id
  `) as Array<{ account_id: string }>;
  if (!rows[0]) return NextResponse.json({ error: "Bank account not found" }, { status: 404 });

  const processed = skip || financialAccountId ? await processWaiting(sql, userId, plaidAccountId) : 0;
  return NextResponse.json({ ok: true, processed });
}

async function processWaiting(sql: Sql, userId: string, plaidAccountId: string): Promise<number | "busy"> {
  try {
    return await processWaitingForAccount(sql, userId, plaidAccountId);
  } catch (err) {
    console.error("plaid: processing waiting lines failed", errorMessage(err));
    return 0;
  }
}

/**
 * "Add to Stash": create a Stash account named after the bank account (the
 * bank's name plus its own, renamed freely later) with the matching kind, and
 * point the bank account at it. Only for a connection that is still live.
 */
async function createAndLink(sql: Sql, userId: string, actorId: string, plaidAccountId: string) {
  const rows = (await sql`
    SELECT pa.name, pa.official_name, pa.mask, pa.type, pa.subtype, i.institution_name
      FROM plaid_accounts pa
      JOIN plaid_items i ON i.user_id = pa.user_id AND i.id = pa.plaid_item_id AND i.removed_at IS NULL
     WHERE pa.user_id = ${userId} AND pa.account_id = ${plaidAccountId}
  `) as Array<{
    name: string | null;
    official_name: string | null;
    mask: string | null;
    type: string | null;
    subtype: string | null;
    institution_name: string | null;
  }>;
  const row = rows[0];
  if (!row) return NextResponse.json({ error: "Bank account not found" }, { status: 404 });

  const info = {
    institutionName: row.institution_name,
    name: row.name,
    officialName: row.official_name,
    mask: row.mask,
    type: row.type,
    subtype: row.subtype,
  };
  const kind = stashKindForPlaid(row.type, row.subtype);

  let account: { id: string; name: string } | null = null;
  try {
    const taken = new Set(
      (
        (await sql`
          SELECT name FROM financial_accounts WHERE user_id = ${userId} AND deleted_at IS NULL
        `) as Array<{ name: string }>
      ).map((r) => r.name),
    );
    // A name can be taken between the read and the insert (the other person
    // in a household adding one); the next suggestion is tried then.
    for (let attempt = 0; attempt < 3 && !account; attempt += 1) {
      const name = suggestAccountName(info, taken);
      try {
        account = { id: await createAccount(sql, { userId, actorId }, { name, kind }), name };
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        taken.add(name);
      }
    }
    if (!account) return NextResponse.json({ error: "Couldn't find a free name for the account" }, { status: 409 });

    await sql`
      UPDATE plaid_accounts
         SET financial_account_id = ${account.id}::uuid, skip = false, updated_at = now()
       WHERE user_id = ${userId} AND account_id = ${plaidAccountId}
    `;
  } catch (err) {
    console.error("plaid: add to Stash failed", errorMessage(err));
    return NextResponse.json({ error: "Couldn't add the account to Stash" }, { status: 500 });
  }

  const processed = await processWaiting(sql, userId, plaidAccountId);
  return NextResponse.json({ ok: true, processed, account });
}
