import { NextRequest, NextResponse } from "next/server";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import { errorMessage } from "@/lib/logError";
import {
  buildActivityLogInsert,
  parseActivityGroupingIds,
  type ActivityActor,
} from "@/lib/activityLog";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type ClaimRow = {
  bank_hash: string;
  account_name: string | null;
  sheet_name: string;
  sheet_row_id: string;
  amount_cents: number;
  created_at: string;
};

type ClaimRequestBody = {
  bankTransaction?: {
    hash?: unknown;
    accountName?: unknown;
    amount?: unknown;
    date?: unknown;
    description?: unknown;
  };
  links?: Array<{
    sheetName?: unknown;
    sheetRowId?: unknown;
    amount?: unknown;
  }>;
  actor?: unknown;
  csvUploadId?: unknown;
  bulkActionId?: unknown;
  parentActionId?: unknown;
};

function normalizeActor(value: unknown): ActivityActor {
  if (value === "auto_match" || value === "memory_match") return value;
  return "user";
}

function toCents(value: number): number {
  return Math.round(value * 100);
}

export async function GET() {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;

  try {
    const rows = (await sql`
      SELECT bank_hash, account_name, sheet_name, sheet_row_id, amount_cents, created_at
      FROM reconciliation_claim_links
      WHERE user_id = ${userId}
      ORDER BY created_at DESC
    `) as ClaimRow[];

    return NextResponse.json({
      claims: rows.map((row) => ({
        bankHash: row.bank_hash,
        accountName: row.account_name ?? undefined,
        sheetName: row.sheet_name,
        sheetRowId: row.sheet_row_id,
        amountCents: Number(row.amount_cents ?? 0),
        createdAt: row.created_at,
      })),
      claimedRowIds: rows.map((row) => `${row.sheet_name}:${row.sheet_row_id}`),
    });
  } catch (err) {
    console.error("Reconciliation claims GET error:", errorMessage(err));
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to fetch reconciliation claims" },
      { status: 502 },
    );
  }
}

export async function POST(request: NextRequest) {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;

  let body: ClaimRequestBody;
  try {
    body = (await request.json()) as ClaimRequestBody;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const bankHash = typeof body.bankTransaction?.hash === "string"
    ? body.bankTransaction.hash.trim()
    : "";
  const accountName = typeof body.bankTransaction?.accountName === "string"
    ? body.bankTransaction.accountName.trim()
    : "";
  const bankAmount = Number(body.bankTransaction?.amount);
  const links = Array.isArray(body.links) ? body.links : [];

  if (!bankHash) {
    return NextResponse.json({ error: "bankTransaction.hash is required" }, { status: 400 });
  }
  if (!Number.isFinite(bankAmount)) {
    return NextResponse.json({ error: "bankTransaction.amount must be numeric" }, { status: 400 });
  }
  if (links.length === 0) {
    return NextResponse.json({ error: "At least one link is required" }, { status: 400 });
  }

  const normalizedLinks = links.map((link) => ({
    sheetName: typeof link.sheetName === "string" ? link.sheetName.trim() || "Expenses" : "Expenses",
    sheetRowId: typeof link.sheetRowId === "string" ? link.sheetRowId.trim() : "",
    amountCents: toCents(Math.abs(Number(link.amount))),
  }));

  const invalidLink = normalizedLinks.find((link) => !link.sheetRowId || link.amountCents <= 0);
  if (invalidLink) {
    return NextResponse.json(
      { error: "Each link must include sheetRowId and a positive amount" },
      { status: 400 },
    );
  }

  const uniqueKeySet = new Set(normalizedLinks.map((link) => `${link.sheetName}:${link.sheetRowId}`));
  if (uniqueKeySet.size !== normalizedLinks.length) {
    return NextResponse.json(
      { error: "Duplicate sheet row selected in request" },
      { status: 400 },
    );
  }

  const targetCents = toCents(Math.abs(bankAmount));
  const enteredCents = normalizedLinks.reduce((sum, link) => sum + link.amountCents, 0);
  if (targetCents !== enteredCents) {
    return NextResponse.json(
      { error: "Linked amounts must equal the absolute bank transaction amount" },
      { status: 422 },
    );
  }

  const actor = normalizeActor(body.actor);
  const grouping = parseActivityGroupingIds(body);

  try {
    const sheetNames = normalizedLinks.map((link) => link.sheetName);
    const sheetRowIds = normalizedLinks.map((link) => link.sheetRowId);
    const amountCents = normalizedLinks.map((link) => link.amountCents);

    const { id: actionId, query: logInsert } = buildActivityLogInsert(sql, {
      userId,
      actionType: "claim_create",
      actor,
      payload: {
        bankHash,
        accountName: accountName || null,
        bankAmount,
        bankDate: typeof body.bankTransaction?.date === "string" ? body.bankTransaction.date : null,
        bankDescription:
          typeof body.bankTransaction?.description === "string" ? body.bankTransaction.description : null,
        links: normalizedLinks,
      },
      csvUploadId: grouping.csvUploadId,
      bulkActionId: grouping.bulkActionId,
      parentActionId: grouping.parentActionId,
    });

    await sql.transaction([
      sql`
        INSERT INTO reconciliation_claim_links (
          user_id,
          bank_hash,
          account_name,
          sheet_name,
          sheet_row_id,
          amount_cents
        )
        SELECT
          ${userId}::uuid,
          ${bankHash},
          ${accountName || null},
          links.sheet_name,
          links.sheet_row_id,
          links.amount_cents
        FROM unnest(
          ${sheetNames}::text[],
          ${sheetRowIds}::text[],
          ${amountCents}::integer[]
        ) AS links(sheet_name, sheet_row_id, amount_cents)
      `,
      sql`
        INSERT INTO processed_transactions (user_id, hash, account_name)
        VALUES (${userId}::uuid, ${bankHash}, ${accountName || null})
        ON CONFLICT (user_id, hash) DO UPDATE SET account_name = EXCLUDED.account_name
      `,
      // Claiming a pair clears any rejection on it, so Disconnect stays "redo
      // this link" rather than a one-way door. It lives here rather than at the
      // call sites because four different flows create claims and one of them
      // would eventually be missed. Auto-matching can never reach a rejected
      // pair (findMatches filters them out), so anything arriving here is the
      // user deliberately overriding an earlier disconnect.
      sql`
        DELETE FROM reconciliation_rejected_matches
        WHERE user_id = ${userId}
          AND bank_hash = ${bankHash}
          AND (sheet_name, sheet_row_id) IN (
            SELECT link.sheet_name, link.sheet_row_id
            FROM unnest(${sheetNames}::text[], ${sheetRowIds}::text[])
              AS link(sheet_name, sheet_row_id)
          )
      `,
      logInsert,
    ]);

    return NextResponse.json({
      success: true,
      bankHash,
      linkedCount: normalizedLinks.length,
      actionId,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to save reconciliation claim";
    const isConflict = message.toLowerCase().includes("unique");
    return NextResponse.json({ error: message }, { status: isConflict ? 409 : 502 });
  }
}

export async function DELETE(request: NextRequest) {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;

  let body: {
    bankTransaction?: {
      hash?: unknown;
      accountName?: unknown;
    };
    actor?: unknown;
    csvUploadId?: unknown;
    bulkActionId?: unknown;
    parentActionId?: unknown;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const bankHash = typeof body.bankTransaction?.hash === "string"
    ? body.bankTransaction.hash.trim()
    : "";
  const accountName = typeof body.bankTransaction?.accountName === "string"
    ? body.bankTransaction.accountName.trim()
    : "";

  if (!bankHash) {
    return NextResponse.json({ error: "bankTransaction.hash is required" }, { status: 400 });
  }

  const actor = normalizeActor(body.actor);
  const grouping = parseActivityGroupingIds(body);

  try {
    const existing = accountName
      ? ((await sql`
          SELECT bank_hash, account_name, sheet_name, sheet_row_id, amount_cents
          FROM reconciliation_claim_links
          WHERE user_id = ${userId} AND bank_hash = ${bankHash} AND account_name = ${accountName}
        `) as ClaimRow[])
      : ((await sql`
          SELECT bank_hash, account_name, sheet_name, sheet_row_id, amount_cents
          FROM reconciliation_claim_links
          WHERE user_id = ${userId} AND bank_hash = ${bankHash}
        `) as ClaimRow[]);

    const { id: actionId, query: logInsert } = buildActivityLogInsert(sql, {
      userId,
      actionType: "claim_delete",
      actor,
      payload: {
        bankHash,
        accountName: accountName || null,
        deletedLinks: existing.map((row) => ({
          sheetName: row.sheet_name,
          sheetRowId: row.sheet_row_id,
          amountCents: Number(row.amount_cents ?? 0),
        })),
      },
      csvUploadId: grouping.csvUploadId,
      bulkActionId: grouping.bulkActionId,
      parentActionId: grouping.parentActionId,
    });

    const deleteQuery = accountName
      ? sql`
          DELETE FROM reconciliation_claim_links
          WHERE user_id = ${userId} AND bank_hash = ${bankHash} AND account_name = ${accountName}
        `
      : sql`
          DELETE FROM reconciliation_claim_links
          WHERE user_id = ${userId} AND bank_hash = ${bankHash}
        `;

    await sql.transaction([deleteQuery, logInsert]);

    return NextResponse.json({
      success: true,
      bankHash,
      deleted: existing.length,
      // The caller records these as rejected pairs. Reporting what was actually
      // unlinked beats having the client infer it from its own render state,
      // which can be stale or hold a match restored from a claim link.
      deletedLinks: existing.map((row) => ({
        sheetName: row.sheet_name,
        sheetRowId: row.sheet_row_id,
        accountName: row.account_name ?? null,
      })),
      actionId,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to remove reconciliation claim links" },
      { status: 502 },
    );
  }
}
