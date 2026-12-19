/**
 * One-time: undo what bank-feed mapper v3 did to Venmo people.
 *
 *   npm run email:fix-venmo-feed-payers             # dry run: what would change
 *   npm run email:fix-venmo-feed-payers -- --apply  # write it
 *
 * Real Plaid Venmo lines read `Jane Doe "the note"`. Mapper v3 took that whole
 * string as the person, so every note became a new merchant: "Always file
 * <name> this way" and "Record their Venmo payments as Income" never reached
 * a feed line. Mapper v4 (lib/plaid/toAlert.ts `splitVenmoNote`) reads the
 * name alone. This brings the past into line, per person:
 *
 *   1. Merchants: every per-note merchant is merged into the person's
 *      merchant — the one their plain name already belongs to (e.g. from
 *      Venmo's email), else the oldest per-note one, which takes the plain
 *      name and, if nobody renamed it, the person's name. The merge is the
 *      same three statements as Rules → Merge (POST /api/merchants).
 *      A per-note merchant with a rule of its own that differs from the
 *      person's is NOT merged, only reported.
 *   2. Events: parsed.merchantRaw / counterparty become the name and the
 *      note becomes parsed.memo — what v4 reads from the same line.
 *   3. Rows those lines created: a description still reading
 *      `Venmo from <name "note>` becomes the note, as v4 writes it.
 *   4. A person switched to Income: their Venmo paybacks (Other → Venmo) from
 *      these lines become Income, named by the merchant — what decideIncome
 *      writes. A row matched in Reconcile is left alone and reported.
 *
 * Amounts, dates, accounts and reconciliation never change. Every statement
 * filters on user_id (invariant 1). Re-running finds nothing left to do.
 */
import { readFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";
import { cleanName } from "@/lib/email/parsers/util";
import { MERCHANT_KEY_VERSION, displayNameFromRaw, merchantKey } from "@/lib/email/merchantKey";
import { PLAID_MAPPER_VERSION, splitVenmoNote } from "@/lib/plaid/toAlert";

function databaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  for (const file of [".env.local", ".env"]) {
    try {
      const m = readFileSync(file, "utf8").match(/^DATABASE_URL[ \t]*=[ \t]*(.*)$/m);
      if (m?.[1].trim()) return m[1].trim().replace(/^["']|["']$/g, "");
    } catch {
      /* next */
    }
  }
  throw new Error("DATABASE_URL is not set");
}

const apply = process.argv.slice(2).includes("--apply");
const sql = neon(databaseUrl());

type EventRow = {
  user_id: string;
  id: string;
  received_at: string | Date;
  kind: string;
  merchant_raw: string;
  memo: string | null;
  tx_id: string | null;
  tx_kind: string | null;
  tx_description: string | null;
};

// Venmo lines from the bank feed whose stored person still carries a note.
const events = (await sql`
  SELECT e.user_id, e.id, e.received_at,
         e.parsed ->> 'kind' AS kind,
         e.parsed ->> 'merchantRaw' AS merchant_raw,
         e.parsed ->> 'memo' AS memo,
         t.id AS tx_id, t.kind AS tx_kind, t.description AS tx_description
    FROM email_events e
    LEFT JOIN transactions t ON t.user_id = e.user_id AND t.email_event_id = e.id
   WHERE e.feed = 'plaid'
     AND e.parsed ->> 'venmo' = 'true'
     AND e.parsed ->> 'kind' IN ('payment_received', 'payment_sent')
     AND e.parsed ->> 'merchantRaw' ~ '["“]'
   ORDER BY e.received_at ASC
`) as EventRow[];

type Fixed = EventRow & { person: string; note: string | null; oldKey: string; newKey: string };
const fixed: Fixed[] = [];
for (const e of events) {
  const { name, note } = splitVenmoNote(e.merchant_raw);
  const person = cleanName(name);
  const newKey = merchantKey(person);
  if (!person || !newKey) continue;
  fixed.push({ ...e, person, note, oldKey: merchantKey(e.merchant_raw), newKey });
}
console.log(`${fixed.length} Venmo bank-feed line(s) carry a note in the person's name.\n`);

type MerchantRow = {
  id: string;
  display_name: string;
  mode: string;
  category: string | null;
  default_category: string | null;
  shortlist: string[];
  money_in_as_income: boolean;
  created_at: string | Date;
};
async function merchantFor(userId: string, key: string): Promise<(MerchantRow & { example_raw: string }) | null> {
  const rows = (await sql`
    SELECT m.id, m.display_name, m.mode, m.category, m.default_category, m.shortlist,
           COALESCE((to_jsonb(m) ->> 'money_in_as_income')::boolean, false) AS money_in_as_income,
           m.created_at, a.example_raw
      FROM merchant_aliases a
      JOIN merchants m ON m.user_id = a.user_id AND m.id = a.merchant_id
     WHERE a.user_id = ${userId}::uuid AND a.normalized_key = ${key}
  `) as Array<MerchantRow & { example_raw: string }>;
  return rows[0] ?? null;
}

/** A rule a person set: anything but the untouched default. */
function hasRule(m: MerchantRow): boolean {
  return m.mode !== "ask_all" || !!m.category || !!m.default_category || m.shortlist.length > 0 || m.money_in_as_income;
}
function sameRule(a: MerchantRow, b: MerchantRow): boolean {
  return (
    a.mode === b.mode &&
    a.category === b.category &&
    a.default_category === b.default_category &&
    a.money_in_as_income === b.money_in_as_income &&
    [...a.shortlist].sort().join("|") === [...b.shortlist].sort().join("|")
  );
}

// ---- 1. merchants, per person --------------------------------------------------
const people = new Map<string, Fixed[]>();
for (const f of fixed) {
  const id = `${f.user_id}|${f.newKey}`;
  people.set(id, [...(people.get(id) ?? []), f]);
}

const incomeTargets: Array<{ userId: string; merchantId: string; name: string; eventIds: string[] }> = [];
let merged = 0;
let skippedRules = 0;

for (const lines of people.values()) {
  const userId = lines[0].user_id;
  const person = lines[0].person;
  const newKey = lines[0].newKey;

  const sources = new Map<string, MerchantRow & { example_raw: string }>();
  for (const k of new Set(lines.map((l) => l.oldKey))) {
    const m = await merchantFor(userId, k);
    if (m) sources.set(m.id, m);
  }
  let target = await merchantFor(userId, newKey);
  const takesPlainName = !target;
  if (target) sources.delete(target.id);
  if (!target) {
    // The oldest per-note merchant becomes the person's.
    const oldest = [...sources.values()].sort((a, b) => new Date(String(a.created_at)).getTime() - new Date(String(b.created_at)).getTime())[0] ?? null;
    if (!oldest) {
      console.log(`${person}: ${lines.length} line(s), no merchant yet — events only.`);
    } else {
      target = oldest;
      sources.delete(oldest.id);
    }
  }

  const rename =
    takesPlainName && target && target.display_name === displayNameFromRaw(target.example_raw)
      ? displayNameFromRaw(person)
      : null;
  const label = rename ?? target?.display_name ?? person;
  console.log(
    `${label}: ${lines.length} line(s)` +
      (target ? `, into merchant "${target.display_name}"${takesPlainName ? " (takes the plain name)" : ""}` : "") +
      (rename ? `, renamed to "${rename}"` : "") +
      (target?.money_in_as_income ? " — Record as Income is ON" : ""),
  );

  const toMerge: string[] = [];
  for (const s of sources.values()) {
    if (target && hasRule(s) && !sameRule(s, target)) {
      console.log(`    NOT merging "${s.display_name}": it has a rule of its own (mode ${s.mode}). Merge it under Rules by hand.`);
      skippedRules++;
      continue;
    }
    console.log(`    merge "${s.display_name}"`);
    toMerge.push(s.id);
  }

  if (target?.money_in_as_income) {
    incomeTargets.push({ userId, merchantId: target.id, name: label, eventIds: lines.map((l) => l.id) });
  }
  merged += toMerge.length;
  if (!apply || !target) continue;

  const statements = [];
  if (takesPlainName) {
    statements.push(sql`
      INSERT INTO merchant_aliases (user_id, normalized_key, key_version, merchant_id, example_raw, last_seen_at)
      VALUES (${userId}::uuid, ${newKey}, ${MERCHANT_KEY_VERSION}, ${target.id}::uuid, ${person.slice(0, 300)}, now())
      ON CONFLICT (user_id, normalized_key) DO NOTHING
    `);
  }
  if (rename) {
    statements.push(sql`UPDATE merchants SET display_name = ${rename} WHERE user_id = ${userId}::uuid AND id = ${target.id}::uuid`);
  }
  for (const from of toMerge) {
    statements.push(
      sql`UPDATE merchant_aliases SET merchant_id = ${target.id}::uuid WHERE user_id = ${userId}::uuid AND merchant_id = ${from}::uuid`,
      sql`UPDATE transactions SET merchant_id = ${target.id}::uuid WHERE user_id = ${userId}::uuid AND merchant_id = ${from}::uuid`,
      sql`DELETE FROM merchants WHERE user_id = ${userId}::uuid AND id = ${from}::uuid`,
    );
  }
  if (statements.length) await sql.transaction(statements);
}

// ---- 2 + 3. events and the rows they created -------------------------------------
let descriptions = 0;
for (const f of fixed) {
  const oldAuto = new Set([`Venmo from ${f.merchant_raw}`, `Venmo to ${f.merchant_raw}`]);
  const newDescription = f.note ?? (f.kind === "payment_received" ? `Venmo from ${f.person}` : `Venmo to ${f.person}`);
  const rewrite = f.tx_id && f.tx_kind !== "income" && f.tx_description !== null && oldAuto.has(f.tx_description);
  if (rewrite) descriptions++;
  if (!apply) continue;

  const statements = [
    sql`
      UPDATE email_events
         SET parsed = parsed || jsonb_build_object('merchantRaw', ${f.person}::text, 'counterparty', ${f.person}::text)
                    || CASE WHEN ${f.note}::text IS NOT NULL AND parsed ->> 'memo' IS NULL
                            THEN jsonb_build_object('memo', ${f.note}::text) ELSE '{}'::jsonb END,
             parser_version = ${PLAID_MAPPER_VERSION}
       WHERE user_id = ${f.user_id}::uuid AND id = ${f.id}::uuid
    `,
  ];
  if (rewrite) {
    statements.push(sql`
      UPDATE transactions SET description = ${newDescription}, updated_at = now()
       WHERE user_id = ${f.user_id}::uuid AND id = ${f.tx_id} AND description = ${f.tx_description}
    `);
  }
  await sql.transaction(statements);
}
console.log(`\n${descriptions} row description(s) become the note typed in Venmo.`);

// ---- 4. Record as Income ---------------------------------------------------------
for (const t of incomeTargets) {
  const rows = (await sql`
    SELECT t.id, t.amount, t.occurred_at,
           EXISTS (SELECT 1 FROM reconciliation_transfer_claim_links tc
                    WHERE tc.user_id = t.user_id AND tc.transfer_sheet_row_id = t.id) AS claimed
      FROM transactions t
     WHERE t.user_id = ${t.userId}::uuid AND t.email_event_id = ANY(${t.eventIds}::uuid[])
       AND t.kind = 'transfer' AND t.transfer_from = 'Other' AND t.transfer_to IS NOT NULL
  `) as Array<{ id: string; amount: string; occurred_at: string | Date; claimed: boolean }>;
  for (const r of rows) {
    const day = new Date(String(r.occurred_at)).toISOString().slice(0, 10);
    console.log(`${t.name}: $${r.amount} on ${day} → Income${r.claimed ? " — SKIPPED, matched in Reconcile" : ""}`);
  }
  const ids = rows.filter((r) => !r.claimed).map((r) => r.id);
  if (!apply || ids.length === 0) continue;
  // Same shape as POST /api/merchants/[id]/venmo-income; the WHERE repeats the
  // row's current shape so a row that changed since the read is skipped.
  await sql`
    UPDATE transactions
       SET kind = 'income', account = transfer_to, transfer_from = NULL, transfer_to = NULL,
           category = 'Income', categorized_by = 'user', review_status = 'confirmed',
           description = ${t.name}, updated_at = now()
     WHERE user_id = ${t.userId}::uuid AND merchant_id = ${t.merchantId}::uuid AND id = ANY(${ids}::text[])
       AND kind = 'transfer' AND transfer_from = 'Other' AND transfer_to IS NOT NULL
  `;
}

console.log(
  `\n${apply ? "Done" : "Dry run — nothing written"}: ${apply ? "merged" : "would merge"} ${merged} per-note merchant(s)` +
    `${skippedRules ? `, ${skippedRules} left for you (own rule)` : ""}.` +
    (apply ? "" : " Add --apply to write it."),
);
