/**
 * One-time: link past Venmo payments you RECEIVED to their sender's merchant
 * row, so each sender appears under Rules → Money in (with the "Record their
 * Venmo payments as Income" switch) without waiting for their next payment.
 *
 *   npm run email:link-venmo-payers             # dry run: who and how many
 *   npm run email:link-venmo-payers -- --apply  # write the links
 *
 * Until migration 018 the pipeline never attached a merchant to these rows
 * (decideVenmoReceived's attachMerchant was false). This sets
 * `transactions.merchant_id` on them, and creates the sender's merchant +
 * alias when none exists — exactly what the pipeline now does for a new
 * payment (same merchantKey, same alias row).
 *
 * It changes NOTHING else: every row stays a transfer from "Other", with its
 * amount, date, description and reconciliation untouched. Rows that already
 * carry a merchant are left alone, so re-running is a no-op. Every statement
 * is scoped on user_id (invariant 1).
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";
import { MERCHANT_KEY_VERSION, displayNameFromRaw, merchantKey } from "@/lib/email/merchantKey";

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

// A Venmo payment received: Venmo's receipt, or a line from a Venmo account
// through the bank feed (the same test decide.ts's fromVenmo uses), recorded
// as Other → Venmo, with no merchant yet.
const rows = (await sql`
  SELECT t.user_id, t.id, t.occurred_at, e.parsed ->> 'merchantRaw' AS merchant_raw
    FROM transactions t
    JOIN email_events e ON e.user_id = t.user_id AND e.id = t.email_event_id
   WHERE t.kind = 'transfer'
     AND t.transfer_from = 'Other'
     AND t.merchant_id IS NULL
     AND e.parsed ->> 'kind' = 'payment_received'
     AND (e.parser_id = 'venmo' OR e.parsed ->> 'venmo' = 'true')
   ORDER BY t.occurred_at ASC
`) as Array<{ user_id: string; id: string; occurred_at: string | Date; merchant_raw: string | null }>;

type Payer = { userId: string; key: string; raw: string; ids: string[]; lastSeen: string };
const payers = new Map<string, Payer>();
let unnamed = 0;
for (const r of rows) {
  const raw = (r.merchant_raw ?? "").trim();
  const key = merchantKey(raw);
  if (!raw || !key) {
    unnamed++;
    continue;
  }
  const id = `${r.user_id}|${key}`;
  const at = new Date(String(r.occurred_at)).toISOString();
  const p = payers.get(id) ?? { userId: r.user_id, key, raw, ids: [], lastSeen: at };
  p.ids.push(r.id);
  if (at > p.lastSeen) p.lastSeen = at;
  payers.set(id, p);
}

console.log(`${rows.length} received Venmo payment(s) with no sender linked; ${payers.size} sender(s).`);
if (unnamed) console.log(`${unnamed} name no sender (e.g. a bank-feed line without one) and are skipped.`);

for (const p of payers.values()) {
  const existing = (await sql`
    SELECT m.id, m.display_name
      FROM merchant_aliases a
      JOIN merchants m ON m.user_id = a.user_id AND m.id = a.merchant_id
     WHERE a.user_id = ${p.userId}::uuid AND a.normalized_key = ${p.key}
  `) as Array<{ id: string; display_name: string }>;
  const label = existing[0]?.display_name ?? displayNameFromRaw(p.raw);
  console.log(`  ${label}: ${p.ids.length} payment(s)${existing[0] ? "" : " (new merchant)"}`);
  if (!apply) continue;

  let merchantId = existing[0]?.id;
  if (!merchantId) {
    const fresh = randomUUID();
    // A person: no default category, ever (rules.ts "PEOPLE").
    await sql.transaction([
      sql`
        INSERT INTO merchants (user_id, id, display_name, mode, default_category, last_seen_at)
        VALUES (${p.userId}::uuid, ${fresh}::uuid, ${displayNameFromRaw(p.raw)}, 'ask_all', NULL, ${p.lastSeen}::timestamptz)
      `,
      sql`
        INSERT INTO merchant_aliases (user_id, normalized_key, key_version, merchant_id, example_raw, last_seen_at)
        VALUES (${p.userId}::uuid, ${p.key}, ${MERCHANT_KEY_VERSION}, ${fresh}::uuid, ${p.raw.slice(0, 300)}, ${p.lastSeen}::timestamptz)
        ON CONFLICT (user_id, normalized_key) DO NOTHING
      `,
      // Lost a race with the pipeline for this alias: drop the orphan.
      sql`
        DELETE FROM merchants m
         WHERE m.user_id = ${p.userId}::uuid AND m.id = ${fresh}::uuid
           AND NOT EXISTS (SELECT 1 FROM merchant_aliases a WHERE a.user_id = m.user_id AND a.merchant_id = m.id)
      `,
    ]);
    const now = (await sql`
      SELECT merchant_id FROM merchant_aliases WHERE user_id = ${p.userId}::uuid AND normalized_key = ${p.key}
    `) as Array<{ merchant_id: string }>;
    merchantId = now[0]?.merchant_id;
    if (!merchantId) {
      console.log(`    skipped: could not create the merchant`);
      continue;
    }
  }

  const linked = (await sql`
    UPDATE transactions SET merchant_id = ${merchantId}::uuid, updated_at = now()
     WHERE user_id = ${p.userId}::uuid AND id = ANY(${p.ids}::text[]) AND merchant_id IS NULL
    RETURNING id
  `) as Array<{ id: string }>;
  console.log(`    linked ${linked.length}`);
}

console.log(apply ? "Done." : "Dry run — nothing written. Add --apply to link them.");
