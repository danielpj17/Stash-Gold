import { NextRequest, NextResponse } from "next/server";
import { isErrorResponse, requireUser } from "@/lib/apiAuth";
import {
  MAX_ACCOUNT_NAME_LENGTH,
  getAccount,
  isReservedAccountName,
  listAccounts,
  normalizeAccountKind,
} from "@/lib/accounts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function toNullableInt(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/**
 * Update an account and/or its CSV parsing profile.
 *
 * `name` is display-only — the account's UUID is what every reconciliation row
 * references — so renaming is always safe and never orphans anything.
 */
export async function PATCH(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;

  const accountId = String((await context.params).id ?? "").trim();
  if (!accountId) {
    return NextResponse.json({ error: "id is required" }, { status: 400 });
  }

  let body: {
    name?: unknown;
    kind?: unknown;
    openingBalance?: unknown;
    isActive?: unknown;
    isDefault?: unknown;
    csvProfile?: Record<string, unknown> | null;
    /** Flip just this flag, leaving the mapping and match cache alone. */
    outflowIsPositive?: unknown;
    /** Email sync routing. Send null to clear. */
    alertSource?: unknown;
    alertLast4?: unknown;
    alertForwardedFrom?: unknown;
    /** This account pays the source's alerts that name no account (Bill Pay). */
    alertUnnumbered?: unknown;
    /** Credit cards: the account this card's payments come from. null clears. */
    paymentsFromAccountId?: unknown;
    unattendedAction?: unknown;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  try {
    const existing = await getAccount(sql, userId, accountId);
    if (!existing) {
      return NextResponse.json({ error: "Account not found" }, { status: 404 });
    }

    const name = typeof body.name === "string" ? body.name.trim() : existing.name;
    if (!name) {
      return NextResponse.json({ error: "name cannot be empty" }, { status: 400 });
    }
    // The same rules as creating one (POST /api/accounts). Only a CHANGED name
    // is checked, so an older account saved before a rule existed still saves.
    if (name !== existing.name) {
      if (isReservedAccountName(name)) {
        return NextResponse.json(
          { error: `"${name}" is reserved for transfers in and out of your accounts.` },
          { status: 400 },
        );
      }
      if (name.length > MAX_ACCOUNT_NAME_LENGTH) {
        return NextResponse.json(
          { error: `name must be ${MAX_ACCOUNT_NAME_LENGTH} characters or fewer` },
          { status: 400 },
        );
      }
    }
    const kind = body.kind === undefined ? existing.kind : normalizeAccountKind(body.kind);
    const openingBalance =
      body.openingBalance === undefined ? existing.openingBalance : Number(body.openingBalance);
    if (!Number.isFinite(openingBalance)) {
      return NextResponse.json({ error: "openingBalance must be numeric" }, { status: 400 });
    }
    const isActive = body.isActive === undefined ? existing.isActive : body.isActive !== false;

    await sql`
      UPDATE financial_accounts
         SET name = ${name},
             kind = ${kind},
             opening_balance = ${openingBalance},
             is_active = ${isActive}
       WHERE user_id = ${userId} AND id = ${accountId}::uuid
    `;

    // Only one default per user (enforced by a partial unique index), so clear
    // the old one in the same transaction as setting the new one.
    if (body.isDefault === true) {
      await sql.transaction([
        sql`
          UPDATE financial_accounts SET is_default = false
           WHERE user_id = ${userId} AND is_default AND id <> ${accountId}::uuid
        `,
        sql`
          UPDATE financial_accounts SET is_default = true
           WHERE user_id = ${userId} AND id = ${accountId}::uuid AND deleted_at IS NULL
        `,
      ]);
    }

    // Email alert routing (plan §5.4). Changing it touches no reconciliation
    // state: it only decides which future alerts land here. A clash with
    // another live account surfaces as a 409 from the partial unique index.
    if (
      body.alertSource !== undefined ||
      body.alertLast4 !== undefined ||
      body.alertForwardedFrom !== undefined ||
      body.alertUnnumbered !== undefined
    ) {
      const text = (value: unknown, fallback: string | null) =>
        value === undefined ? fallback : typeof value === "string" && value.trim() ? value.trim() : null;
      const alertSource = text(body.alertSource, existing.alertSource);
      const alertLast4 = text(body.alertLast4, existing.alertLast4);
      const forwarded = text(body.alertForwardedFrom, existing.alertForwardedFrom);
      if (alertLast4 !== null && !/^\d{4}$/.test(alertLast4)) {
        return NextResponse.json({ error: "Last 4 must be exactly four digits." }, { status: 400 });
      }
      if (alertSource !== null && !/^[a-z0-9_]{1,40}$/.test(alertSource)) {
        return NextResponse.json({ error: "Unknown alert source." }, { status: 400 });
      }
      // The Bill Pay role belongs to one bank: switching the source drops it
      // unless this same request sets it again.
      const unnumbered =
        alertSource !== null &&
        (typeof body.alertUnnumbered === "boolean"
          ? body.alertUnnumbered
          : alertSource === existing.alertSource && existing.alertUnnumbered);
      await sql`
        UPDATE financial_accounts
           SET alert_source = ${alertSource},
               alert_last4 = ${alertSource ? alertLast4 : null},
               alert_forwarded_from = ${alertSource && forwarded ? forwarded.toLowerCase() : null},
               alert_unnumbered = ${unnumbered}
         WHERE user_id = ${userId} AND id = ${accountId}::uuid
      `;
    }

    // Where a card's payments come from (009). The card's "payment received"
    // email never names the payer; this is the stated answer. Only a credit
    // card, and only another live account in this scope — never one read from
    // the body unchecked (invariant 1).
    if (body.paymentsFromAccountId !== undefined) {
      const fromId = typeof body.paymentsFromAccountId === "string" ? body.paymentsFromAccountId.trim() : "";
      if (fromId) {
        if (kind !== "credit_card") {
          return NextResponse.json({ error: "Only a credit card's payments come from another account." }, { status: 400 });
        }
        const from = fromId === accountId ? null : await getAccount(sql, userId, fromId);
        if (!from || from.isDeleted) {
          return NextResponse.json({ error: "Pick another of your accounts." }, { status: 400 });
        }
      }
      await sql`
        UPDATE financial_accounts SET payments_from_account_id = ${fromId || null}::uuid
         WHERE user_id = ${userId} AND id = ${accountId}::uuid
      `;
    }

    if (body.unattendedAction === "keep_in_review" || body.unattendedAction === "auto_guess") {
      await sql`
        UPDATE financial_accounts SET unattended_action = ${body.unattendedAction}
         WHERE user_id = ${userId} AND id = ${accountId}::uuid
      `;
    }

    // Unlike a remapping, this flag changes no hash (the parsed sign is never
    // touched), so the match cache stays valid. It decides which way statement
    // rows move the balance, and how unmatched lines are bucketed.
    if (typeof body.outflowIsPositive === "boolean" && body.csvProfile === undefined) {
      if (!existing.csvProfile) {
        return NextResponse.json(
          { error: "This account has no CSV mapping yet." },
          { status: 400 },
        );
      }
      await sql`
        UPDATE account_csv_profiles
           SET outflow_is_positive = ${body.outflowIsPositive}, updated_at = now()
         WHERE user_id = ${userId} AND account_id = ${accountId}::uuid
      `;
    }

    if (body.csvProfile !== undefined) {
      if (body.csvProfile === null) {
        await sql`
          DELETE FROM account_csv_profiles
          WHERE user_id = ${userId} AND account_id = ${accountId}::uuid
        `;
      } else {
        const p = body.csvProfile;
        const dateIndex = toNullableInt(p.dateIndex);
        const descriptionIndex = toNullableInt(p.descriptionIndex);
        const amountIndex = toNullableInt(p.amountIndex);
        const debitIndex = toNullableInt(p.debitIndex);
        const creditIndex = toNullableInt(p.creditIndex);

        // Reject a mapping the parser could never use, rather than storing one
        // that silently yields zero transactions on every upload.
        const usableAmount = amountIndex !== null || (debitIndex !== null && creditIndex !== null);
        if (dateIndex === null || descriptionIndex === null || !usableAmount) {
          return NextResponse.json(
            {
              error:
                "A CSV mapping needs a date column, a description column, and either an amount column or both debit and credit columns.",
            },
            { status: 400 },
          );
        }

        await sql`
          INSERT INTO account_csv_profiles (
            account_id, user_id, has_header, header_row_index,
            date_index, amount_index, description_index, debit_index, credit_index,
            outflow_is_positive, derive_date_from_description,
            detected_automatically, sample_headers, updated_at
          )
          VALUES (
            ${accountId}::uuid, ${userId}::uuid,
            ${p.hasHeader !== false}, ${toNullableInt(p.headerRowIndex) ?? 0},
            ${dateIndex}, ${amountIndex}, ${descriptionIndex}, ${debitIndex}, ${creditIndex},
            ${p.outflowIsPositive === true}, ${p.deriveDateFromDescription === true},
            ${p.detectedAutomatically === true},
            ${JSON.stringify(Array.isArray(p.sampleHeaders) ? p.sampleHeaders : [])}::jsonb,
            now()
          )
          ON CONFLICT (account_id) DO UPDATE SET
            has_header = EXCLUDED.has_header,
            header_row_index = EXCLUDED.header_row_index,
            date_index = EXCLUDED.date_index,
            amount_index = EXCLUDED.amount_index,
            description_index = EXCLUDED.description_index,
            debit_index = EXCLUDED.debit_index,
            credit_index = EXCLUDED.credit_index,
            outflow_is_positive = EXCLUDED.outflow_is_positive,
            derive_date_from_description = EXCLUDED.derive_date_from_description,
            detected_automatically = EXCLUDED.detected_automatically,
            sample_headers = EXCLUDED.sample_headers,
            updated_at = now()
        `;

        // A changed mapping produces different hashes, so cached match results
        // for this account are meaningless. Drop them; the user re-uploads or
        // re-matches to rebuild.
        await sql`
          DELETE FROM reconciliation_match_cache
          WHERE user_id = ${userId} AND account_name = ${accountId}
        `;
      }
    }

    const accounts = await listAccounts(sql, userId);
    return NextResponse.json({
      account: accounts.find((a) => a.id === accountId) ?? null,
      accounts,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to update account";
    const isConflict = message.toLowerCase().includes("unique");
    // Several partial unique indexes guard this row; name the one that fired.
    const conflictMessage = message.includes("alert_unnumbered")
      ? "Another account already receives those alerts (only one can)."
      : /alert_last4|alert_fwd/.test(message)
        ? "Another account already receives those alerts."
        : "You already have an account with that name.";
    return NextResponse.json(
      { error: isConflict ? conflictMessage : message },
      { status: isConflict ? 409 : 502 },
    );
  }
}

/**
 * Delete an account — SOFT.
 *
 * Reconciliation history references accounts by id: claim links, processed
 * hashes, dismissals, the match cache, anchors and merchant memory all carry
 * the account id in `account_name`. Hard-deleting the row would leave all of
 * that intact but unable to resolve a name, so past matches would render as
 * raw UUIDs — and deleting the history instead would silently throw away
 * months of reconciling.
 *
 * So the row stays, flagged deleted. It vanishes from every picker and list,
 * while everything ever matched against it stays matched and correctly labeled.
 * Transactions that referenced it keep their history too; they simply stop
 * contributing to any balance, because the account is no longer in the live
 * set that `computeAccountBalances` seeds from.
 */
export async function DELETE(_request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const ctx = await requireUser();
  if (isErrorResponse(ctx)) return ctx;
  const { sql, userId } = ctx;

  const accountId = String((await context.params).id ?? "").trim();
  if (!accountId) {
    return NextResponse.json({ error: "id is required" }, { status: 400 });
  }

  try {
    const existing = await getAccount(sql, userId, accountId);
    if (!existing) {
      return NextResponse.json({ error: "Account not found" }, { status: 404 });
    }
    if (existing.isDeleted) {
      return NextResponse.json({ success: true, accounts: await listAccounts(sql, userId) });
    }

    await sql.transaction([
      sql`
        UPDATE financial_accounts
           SET deleted_at = now(), is_active = false, is_default = false
         WHERE user_id = ${userId} AND id = ${accountId}::uuid
      `,
      // If this was the default, promote the oldest remaining live account so
      // Shortcut-logged expenses still have somewhere to land.
      sql`
        UPDATE financial_accounts
           SET is_default = true
         WHERE id = (
           SELECT id FROM financial_accounts
            WHERE user_id = ${userId}::uuid
              AND deleted_at IS NULL
              AND id <> ${accountId}::uuid
            ORDER BY sort_order ASC, created_at ASC
            LIMIT 1
         )
           AND NOT EXISTS (
             SELECT 1 FROM financial_accounts
              WHERE user_id = ${userId}::uuid AND is_default AND deleted_at IS NULL
           )
      `,
    ]);

    return NextResponse.json({ success: true, accounts: await listAccounts(sql, userId) });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to delete account" },
      { status: 502 },
    );
  }
}
