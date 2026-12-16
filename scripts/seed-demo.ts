/**
 * Fills the DEMO database with made-up data: accounts, about seven months of
 * transactions, budgets, merchant rules, a To categorize queue, bank
 * statements for Reconcile, and brokerage holdings for Net Worth.
 *
 *   npm run demo:seed
 *
 * Reads `.env.demo.local` and nothing else — never `.env.local` — and refuses
 * to run when:
 *   - that file doesn't set NEXT_PUBLIC_STASH_DEMO=1,
 *   - its DATABASE_URL is the same database as `.env.local`'s, or
 *   - the database has any user other than the demo person (DEMO_EMAIL).
 * The last one is the real guard: the demo deployment lets no one else sign
 * in (lib/demo.ts), so another user means this is not the demo database.
 *
 * A fresh, empty database gets docs/neon-setup.sql first. Each run deletes the
 * demo person (every table cascades from users) and builds them again, so it
 * is also the reset. Dates are relative to today; amounts come from a fixed
 * seed, so two runs on one day produce the same data.
 *
 * Every person, merchant and employer here is invented: the repo is public.
 * The brokerage holds real, well-known stocks (public companies, no one's data).
 *
 * Reconcile's matches are not stored here. After seeding, open Reconcile on
 * the demo and press Re-match once: the real matcher links the statements and
 * saves its results (docs/demo.md).
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Pool, neon, neonConfig } from "@neondatabase/serverless";
import { budgetKey } from "@/lib/budgets";
import { DEMO_EMAIL } from "@/lib/demo";
import { MERCHANT_KEY_VERSION, merchantKey } from "@/lib/email/merchantKey";
import { monthOf } from "@/lib/period";
import { computeCsvIdentityKeys, type BankProfile } from "@/services/reconciliationService";

// ---------------------------------------------------------------------------
// Environment: the demo file only.

function readEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return out;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    out[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

/** host + database name, so the same database reached through a pooler URL still counts as the same. */
function databaseIdentity(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname.replace("-pooler", "")}/${u.pathname.replace(/^\//, "")}`;
  } catch {
    return url;
  }
}

function fail(message: string): never {
  console.error(`\nseed-demo: ${message}\n`);
  process.exit(1);
}

const demoEnv = readEnvFile(".env.demo.local");
const DATABASE_URL = demoEnv.DATABASE_URL ?? "";
if (!DATABASE_URL) fail(".env.demo.local has no DATABASE_URL. Paste the demo Neon project's connection string there.");
if (demoEnv.NEXT_PUBLIC_STASH_DEMO !== "1") fail(".env.demo.local must set NEXT_PUBLIC_STASH_DEMO=1.");
const realUrl = readEnvFile(".env.local").DATABASE_URL ?? "";
if (realUrl && databaseIdentity(realUrl) === databaseIdentity(DATABASE_URL)) {
  fail("DATABASE_URL in .env.demo.local is the same database as .env.local. Refusing to touch real data.");
}

const sql = neon(DATABASE_URL);

// ---------------------------------------------------------------------------
// Schema and guard.

const hasSchema = ((await sql`SELECT to_regclass('public.users') IS NOT NULL AS ok`) as Array<{ ok: boolean }>)[0].ok;
if (!hasSchema) {
  console.log("Empty database: applying docs/neon-setup.sql …");
  neonConfig.webSocketConstructor = WebSocket;
  const pool = new Pool({ connectionString: DATABASE_URL });
  try {
    await pool.query(readFileSync("docs/neon-setup.sql", "utf8"));
  } finally {
    await pool.end();
  }
}

const others = ((await sql`SELECT count(*)::int AS n FROM users WHERE email IS DISTINCT FROM ${DEMO_EMAIL}`) as Array<{
  n: number;
}>)[0].n;
if (others > 0) {
  fail(`this database has ${others} user(s) besides ${DEMO_EMAIL}. It is not the demo database; refusing.`);
}

// ---------------------------------------------------------------------------
// Deterministic randomness and dates.

let seed = 20261204;
function rand(): number {
  // mulberry32
  seed = (seed + 0x6d2b79f5) | 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const between = (lo: number, hi: number) => Math.round((lo + rand() * (hi - lo)) * 100) / 100;
const pick = <T,>(items: readonly T[]): T => items[Math.floor(rand() * items.length)];
const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));

const TIMEZONE = "America/Denver";
const today = new Intl.DateTimeFormat("en-CA", { timeZone: TIMEZONE }).format(new Date()); // YYYY-MM-DD

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function ymd(year: number, month: number, day: number): string {
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, "0")}-${String(Math.min(day, last)).padStart(2, "0")}`;
}
/** Late morning in Denver, so the local date is the date given. */
const at = (date: string) => `${date}T18:00:00Z`;
const mmddyyyy = (date: string) => `${date.slice(5, 7)}/${date.slice(8, 10)}/${date.slice(0, 4)}`;

const [ty, tm] = today.split("-").map(Number);
const months: Array<{ year: number; month: number }> = [];
for (let back = 6; back >= 0; back--) {
  const d = new Date(Date.UTC(ty, tm - 1 - back, 1));
  months.push({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 });
}

// ---------------------------------------------------------------------------
// People, accounts, merchants.

const userId = randomUUID();
const acct = {
  checking: randomUUID(),
  card: randomUUID(),
  savings: randomUUID(),
  venmo: randomUUID(),
};

type MerchantSeed = {
  key: string;
  name: string;
  raw: string;
  mode: "auto" | "ask_shortlist" | "ask_all" | "skip";
  category?: string;
  shortlist?: string[];
};
const MERCHANTS: MerchantSeed[] = [
  { key: "fresh", name: "Fresh Market", raw: "FRESH MARKET #112", mode: "auto", category: "Groceries" },
  { key: "basket", name: "Green Basket Grocery", raw: "GREEN BASKET GROCERY 0457", mode: "auto", category: "Groceries" },
  { key: "fuel", name: "Summit Fuel", raw: "SUMMIT FUEL 2231", mode: "auto", category: "Gas" },
  { key: "stream", name: "StreamBox", raw: "STREAMBOX.COM", mode: "auto", category: "Subscriptions" },
  { key: "cloud", name: "Cloud Locker", raw: "CLOUD LOCKER STORAGE", mode: "auto", category: "Subscriptions" },
  { key: "gym", name: "Gym Plus", raw: "GYM PLUS MEMBERSHIP", mode: "auto", category: "Subscriptions" },
  { key: "fern", name: "Blue Fern Café", raw: "BLUE FERN CAFE", mode: "ask_shortlist", shortlist: ["Eating Out", "Dates"] },
  { key: "taco", name: "Corner Taco", raw: "CORNER TACO CO", mode: "auto", category: "Eating Out" },
  { key: "pizza", name: "Pizza Pilot", raw: "PIZZA PILOT 18", mode: "ask_shortlist", shortlist: ["Eating Out", "Dates"] },
  { key: "arcade", name: "Pixel Arcade", raw: "PIXEL ARCADE", mode: "ask_all" },
  { key: "cinema", name: "Starlight Cinema", raw: "STARLIGHT CINEMA 8", mode: "ask_shortlist", shortlist: ["Entertainment", "Dates"] },
  { key: "outfit", name: "Thread & Co", raw: "THREAD AND CO", mode: "auto", category: "Clothing" },
  { key: "gift", name: "Paper Lantern Gifts", raw: "PAPER LANTERN GIFTS", mode: "auto", category: "Gifts" },
  { key: "barber", name: "Fade Barbershop", raw: "FADE BARBERSHOP", mode: "auto", category: "Personal Care" },
  { key: "hardware", name: "Hardware Haven", raw: "HARDWARE HAVEN #22", mode: "ask_all" },
  { key: "payroll", name: "Northwind Labs", raw: "NORTHWIND LABS PAYROLL", mode: "ask_all" },
  { key: "jordan", name: "Jordan Lee", raw: "Jordan Lee", mode: "ask_all" },
  { key: "sam", name: "Sam Rivera", raw: "Sam Rivera", mode: "ask_all" },
];
const merchantId: Record<string, string> = Object.fromEntries(MERCHANTS.map((m) => [m.key, randomUUID()]));
const merchantRaw: Record<string, string> = Object.fromEntries(MERCHANTS.map((m) => [m.key, m.raw]));

// ---------------------------------------------------------------------------
// Transactions. Each knows the bank line it would appear as, if any.

type Tx = {
  id: string;
  kind: "expense" | "income" | "transfer";
  date: string;
  amount: number;
  category: string | null;
  description: string;
  account: string | null;
  from?: string;
  to?: string;
  source: "manual" | "shortcut" | "email";
  merchant?: string;
  reviewStatus?: "needs_review" | "confirmed";
  categorizedBy?: "user" | "rule" | "guess" | null;
  /** Statement lines this entry shows up as: [account id, bank date offset, description, signed amount]. */
  bank?: Array<{ account: string; lag: number; text: string; amount: number }>;
};
const txs: Tx[] = [];

function expense(
  date: string,
  amount: number,
  category: string,
  description: string,
  account: string,
  opts: Partial<Tx> & { bankText?: string } = {},
): Tx {
  const tx: Tx = {
    id: randomUUID(),
    kind: "expense",
    date,
    amount,
    category,
    description,
    account,
    source: opts.source ?? pick(["manual", "shortcut", "email", "email"] as const),
    merchant: opts.merchant,
    reviewStatus: opts.reviewStatus,
    categorizedBy: opts.categorizedBy,
  };
  const text = opts.bankText ?? (opts.merchant ? merchantRaw[opts.merchant] : description.toUpperCase());
  if (account === acct.card) tx.bank = [{ account, lag: int(0, 1), text, amount }];
  if (account === acct.checking) tx.bank = [{ account, lag: int(0, 1), text: `PURCHASE ${text}`, amount: -amount }];
  if (account === acct.venmo) tx.bank = [{ account, lag: 0, text: `PAYMENT TO ${text.toUpperCase()}`, amount: -amount }];
  txs.push(tx);
  return tx;
}

function transfer(date: string, amount: number, from: string, to: string, description: string, source: Tx["source"] = "manual"): Tx {
  const tx: Tx = { id: randomUUID(), kind: "transfer", date, amount, category: null, description, account: null, from, to, source };
  txs.push(tx);
  return tx;
}

const cardSpendByMonth = new Map<string, number>();
const monthKey = (date: string) => date.slice(0, 7);
const addCardSpend = (tx: Tx) => {
  if (tx.account === acct.card) cardSpendByMonth.set(monthKey(tx.date), (cardSpendByMonth.get(monthKey(tx.date)) ?? 0) + tx.amount);
};

for (const { year, month } of months) {
  const d = (day: number) => ymd(year, month, day);
  const inRange = (date: string) => date <= today;
  const prevMonth = monthKey(addDays(d(1), -1));

  // Pay, twice a month, into checking.
  for (const day of [1, 15]) {
    if (!inRange(d(day))) continue;
    txs.push({
      id: randomUUID(),
      kind: "income",
      date: d(day),
      amount: 2150,
      category: "Income",
      description: "Northwind Labs",
      account: acct.checking,
      source: "email",
      merchant: "payroll",
      bank: [{ account: acct.checking, lag: 0, text: "NORTHWIND LABS PAYROLL DIRECT DEP", amount: 2150 }],
    });
  }

  if (inRange(d(1))) expense(d(1), 1650, "Rent", "Rent", acct.checking, { source: "manual", bankText: "MAPLE COURT APTS RENT" });
  if (inRange(d(2))) expense(d(2), 430, "Tithing", "Tithing", acct.checking, { source: "manual", bankText: "ONLINE DONATION" });
  if (inRange(d(3))) {
    const t = transfer(d(3), 400, acct.checking, acct.savings, "Monthly savings");
    t.bank = [
      { account: acct.checking, lag: 0, text: "ONLINE TRANSFER TO SAVINGS", amount: -400 },
      { account: acct.savings, lag: 0, text: "ONLINE TRANSFER FROM CHECKING", amount: 400 },
    ];
  }
  if (inRange(d(5))) expense(d(5), 250, "Investments", "Brokerage contribution", acct.checking, { source: "manual", bankText: "BROKERAGE ACH CONTRIB" });

  // Subscriptions on the card, same day each month.
  for (const [day, key, amount] of [
    [7, "stream", 15.49],
    [12, "cloud", 2.99],
    [20, "gym", 29.99],
  ] as const) {
    if (!inRange(d(day))) continue;
    addCardSpend(expense(d(day), amount, "Subscriptions", MERCHANTS.find((m) => m.key === key)!.name, acct.card, { source: "email", merchant: key }));
  }

  // Groceries about weekly.
  for (let day = int(1, 4); day <= 28; day += int(6, 8)) {
    if (!inRange(d(day))) continue;
    const key = pick(["fresh", "fresh", "basket"]);
    addCardSpend(expense(d(day), between(42, 148), "Groceries", MERCHANTS.find((m) => m.key === key)!.name, acct.card, { source: "email", merchant: key }));
  }

  for (let i = 0; i < 7; i++) {
    const day = int(1, 28);
    if (!inRange(d(day))) continue;
    const key = pick(["taco", "pizza", "fern"]);
    addCardSpend(expense(d(day), between(8, 42), "Eating Out", MERCHANTS.find((m) => m.key === key)!.name, acct.card, { source: "email", merchant: key }));
  }
  for (let i = 0; i < 3; i++) {
    const day = int(1, 28);
    if (inRange(d(day))) addCardSpend(expense(d(day), between(34, 58), "Gas", "Summit Fuel", acct.card, { source: "email", merchant: "fuel" }));
  }
  for (let i = 0; i < 2; i++) {
    const day = int(1, 28);
    if (inRange(d(day))) addCardSpend(expense(d(day), between(28, 85), "Dates", pick(["Dinner out", "Bowling night", "Picnic supplies"]), acct.card));
  }
  if (inRange(d(17))) addCardSpend(expense(d(17), between(12, 60), "Entertainment", "Starlight Cinema", acct.card, { source: "email", merchant: "cinema" }));
  if (inRange(d(9))) expense(d(9), between(18, 40), "Personal Care", "Fade Barbershop", acct.checking, { source: "email", merchant: "barber" });
  if (month % 2 === 0 && inRange(d(22))) addCardSpend(expense(d(22), between(40, 120), "Clothing", "Thread & Co", acct.card, { source: "email", merchant: "outfit" }));
  const gifts = month === 12 ? 3 : month % 3 === 0 ? 1 : 0;
  for (let i = 0; i < gifts; i++) {
    const day = int(1, 20);
    if (inRange(d(day))) addCardSpend(expense(d(day), between(20, 75), "Gifts", "Paper Lantern Gifts", acct.card, { source: "email", merchant: "gift" }));
  }
  for (let i = 0; i < 2; i++) {
    const day = int(1, 28);
    if (inRange(d(day))) addCardSpend(expense(d(day), between(9, 38), "Misc.", pick(["Phone charger", "Car wash", "Postage", "Hardware"]), acct.card));
  }
  if (month === 8 && inRange(d(24))) addCardSpend(expense(d(24), 124.5, "Education", "Textbook", acct.card, { bankText: "CAMPUS BOOKSTORE" }));
  if (month === 10 && inRange(d(10))) {
    addCardSpend(expense(d(10), 386, "Travel", "Flights home", acct.card, { bankText: "SKYLINE AIR 0161" }));
    addCardSpend(expense(d(12), 218.4, "Travel", "Lakeside Inn", acct.card, { bankText: "LAKESIDE INN" }));
  }
  if (inRange(d(19))) expense(d(19), 25, "Donation", "Food bank", acct.checking, { source: "manual", bankText: "COMMUNITY FOOD BANK" });

  // Venmo: a friend pays you back; you pay someone; a cash-out now and then.
  if (inRange(d(11))) {
    const back = transfer(d(11), between(18, 40), "Other", acct.venmo, "Jordan Lee · pizza night", "email");
    back.merchant = "jordan";
    back.bank = [{ account: acct.venmo, lag: 0, text: "PAYMENT FROM JORDAN LEE", amount: back.amount }];
  }
  if (inRange(d(14))) expense(d(14), between(15, 32), "Eating Out", "Sam Rivera · tacos", acct.venmo, { source: "email", merchant: "sam" });
  if (month % 2 === 1 && inRange(d(26))) {
    const t = transfer(d(26), 60, acct.venmo, acct.checking, "Venmo cash out", "email");
    t.bank = [
      { account: acct.venmo, lag: 0, text: "STANDARD TRANSFER", amount: -60 },
      { account: acct.checking, lag: 1, text: "VENMO CASHOUT", amount: 60 },
    ];
  }

  // Card payment from checking on the 25th: last month's card spend.
  if (inRange(d(25))) {
    const owed = Math.round((cardSpendByMonth.get(prevMonth) ?? 640) * 100) / 100;
    const t = transfer(d(25), owed, acct.checking, acct.card, "Card payment");
    t.bank = [
      { account: acct.checking, lag: 0, text: "CASHBACK CARD AUTOPAY", amount: -owed },
      { account: acct.card, lag: 1, text: "PAYMENT - THANK YOU", amount: -owed },
    ];
  }
}

// Reconcile's teaching cases, near today.
const cashOnly = expense(addDays(today, -9), 18, "Groceries", "Farmers market (cash)", acct.checking, { source: "manual" });
delete cashOnly.bank; // never on a statement: "Keep entry without a match"
const late = expense(addDays(today, -13), 23.4, "Misc.", "Hardware run", acct.card, { source: "manual" });
late.bank = [{ account: acct.card, lag: 4, text: "HARDWARE HAVEN #22", amount: 23.4 }]; // posted late: a suggestion

// To categorize: the last few days, from alerts, waiting on a person.
const waiting: Array<Partial<Tx> & { date: string; amount: number; key: string; account: string; guess: string | null }> = [
  { date: addDays(today, -1), amount: 14.25, key: "fern", account: acct.card, guess: "Eating Out" },
  { date: addDays(today, -1), amount: 22, key: "arcade", account: acct.card, guess: null },
  { date: addDays(today, -2), amount: 41.8, key: "fuel", account: acct.card, guess: "Gas" },
  { date: addDays(today, 0), amount: 45, key: "sam", account: acct.venmo, guess: null },
];
for (const w of waiting) {
  const m = MERCHANTS.find((x) => x.key === w.key)!;
  txs.push({
    id: randomUUID(),
    kind: "expense",
    date: w.date,
    amount: w.amount,
    category: w.guess,
    description: w.key === "sam" ? "Sam Rivera · concert tickets" : m.name,
    account: w.account,
    source: "email",
    merchant: w.key,
    reviewStatus: "needs_review",
    categorizedBy: w.guess ? "guess" : null,
  });
}

// ---------------------------------------------------------------------------
// Statements for every account, from the first seeded month to two days ago:
// in a real Stash the past is reconciled, so only the recent cases stay open.

const statementStart = ymd(months[0].year, months[0].month, 1);
const statementEnd = addDays(today, -2);

type Line = { date: string; text: string; amount: number; transfer?: Tx };
const lines: Record<string, Line[]> = { [acct.checking]: [], [acct.card]: [], [acct.savings]: [], [acct.venmo]: [] };
for (const tx of txs) {
  for (const b of tx.bank ?? []) {
    const date = addDays(tx.date, b.lag);
    if (date < statementStart || date > statementEnd) continue;
    lines[b.account]?.push({ date, text: b.text, amount: b.amount, transfer: tx.kind === "transfer" ? tx : undefined });
  }
}
// Bank lines nobody recorded: "Needs an expense" and the like.
const extra = (account: string, date: string, text: string, amount: number) => {
  if (date >= statementStart && date <= statementEnd) lines[account].push({ date, text, amount });
};
extra(acct.card, addDays(today, -8), "SUNNYSIDE BAKERY", 11.75);
extra(acct.checking, ymd(months[months.length - 2].year, months[months.length - 2].month, 28), "MONTHLY SERVICE FEE", -5);
extra(acct.checking, ymd(months[months.length - 2].year, months[months.length - 2].month, 30), "INTEREST PAYMENT", 0.42);

const fmtAmount = (n: number) => n.toFixed(2);
/** The statement as a CSV, header first, with the Line behind each row (null for the header). */
function csvRows(account: string): { rows: string[][]; sources: Array<Line | null> } {
  const sorted = [...lines[account]].sort((a, b) => a.date.localeCompare(b.date));
  return {
    rows: [["Date", "Description", "Amount"], ...sorted.map((l) => [mmddyyyy(l.date), l.text, fmtAmount(l.amount)])],
    sources: [null, ...sorted],
  };
}

/**
 * Transfers are never auto-matched; a person approves each leg. Older ones
 * are stored as approved (what /api/reconciliation/transfer-claims writes:
 * a claim link per leg plus its processed marker), so the past reads as
 * reconciled. The last ~12 days stay open, so there is something to approve.
 */
const transferClaimCutoff = addDays(today, -12);
const isTrackedAccount = (id: string | undefined) => !!id && (Object.values(acct) as string[]).includes(id);

// Money out is negative, except on the card: charges positive, payments negative.
const PROFILES: Record<string, { outflowIsPositive: boolean }> = {
  [acct.checking]: { outflowIsPositive: false },
  [acct.card]: { outflowIsPositive: true },
  [acct.savings]: { outflowIsPositive: false },
  [acct.venmo]: { outflowIsPositive: false },
};
const bankProfile: BankProfile = { dateIndex: 0, descriptionIndex: 1, amountIndex: 2, debitIndex: null, creditIndex: null };

// ---------------------------------------------------------------------------
// Writes. One JSON parameter per table, unpacked with jsonb_to_recordset.

type Col = [name: string, type: string];
async function insertRows(table: string, cols: Col[], rows: Array<Record<string, unknown>>): Promise<void> {
  if (rows.length === 0) return;
  const names = cols.map(([n]) => n).join(", ");
  const defs = cols.map(([n, t]) => `${n} ${t}`).join(", ");
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    await sql(`INSERT INTO ${table} (${names}) SELECT ${names} FROM jsonb_to_recordset($1::jsonb) AS x(${defs})`, [
      JSON.stringify(chunk),
    ]);
  }
}

console.log(`Seeding the demo for ${today} …`);
await sql`DELETE FROM users WHERE email = ${DEMO_EMAIL}`;

await sql`
  INSERT INTO users (id, name, email, "emailVerified", timezone)
  VALUES (${userId}::uuid, 'Alex', ${DEMO_EMAIL}, now(), ${TIMEZONE})
`;

await insertRows(
  "financial_accounts",
  [
    ["id", "uuid"],
    ["user_id", "uuid"],
    ["name", "text"],
    ["kind", "text"],
    ["opening_balance", "numeric"],
    ["is_default", "boolean"],
    ["sort_order", "int"],
    ["created_at", "timestamptz"],
  ],
  [
    { id: acct.checking, name: "Everyday Checking", kind: "checking", opening_balance: 1800, is_default: true, sort_order: 0 },
    { id: acct.card, name: "Cashback Card", kind: "credit_card", opening_balance: 0, is_default: false, sort_order: 1 },
    { id: acct.savings, name: "Savings", kind: "savings", opening_balance: 8400, is_default: false, sort_order: 2 },
    { id: acct.venmo, name: "Venmo", kind: "other", opening_balance: 300, is_default: false, sort_order: 3 },
  ].map((a) => ({ ...a, user_id: userId, created_at: at(addDays(statementStart, -200)) })),
);

await insertRows(
  "account_csv_profiles",
  [
    ["account_id", "uuid"],
    ["user_id", "uuid"],
    ["has_header", "boolean"],
    ["header_row_index", "int"],
    ["date_index", "int"],
    ["amount_index", "int"],
    ["description_index", "int"],
    ["outflow_is_positive", "boolean"],
    ["sample_headers", "jsonb"],
  ],
  Object.entries(PROFILES).map(([account, p]) => ({
    account_id: account,
    user_id: userId,
    has_header: true,
    header_row_index: 0,
    date_index: 0,
    amount_index: 2,
    description_index: 1,
    outflow_is_positive: p.outflowIsPositive,
    sample_headers: ["Date", "Description", "Amount"],
  })),
);

await insertRows(
  "merchants",
  [
    ["user_id", "uuid"],
    ["id", "uuid"],
    ["display_name", "text"],
    ["mode", "text"],
    ["category", "text"],
    ["shortlist", "text[]"],
    ["last_seen_at", "timestamptz"],
  ],
  MERCHANTS.map((m) => ({
    user_id: userId,
    id: merchantId[m.key],
    display_name: m.name,
    mode: m.mode,
    category: m.category ?? null,
    shortlist: m.shortlist ?? [],
    last_seen_at: at(addDays(today, -int(0, 20))),
  })),
);

await insertRows(
  "merchant_aliases",
  [
    ["user_id", "uuid"],
    ["normalized_key", "text"],
    ["key_version", "int"],
    ["merchant_id", "uuid"],
    ["example_raw", "text"],
  ],
  MERCHANTS.map((m) => ({
    user_id: userId,
    normalized_key: merchantKey(m.raw),
    key_version: MERCHANT_KEY_VERSION,
    merchant_id: merchantId[m.key],
    example_raw: m.raw,
  })),
);

txs.sort((a, b) => a.date.localeCompare(b.date));
await insertRows(
  "transactions",
  [
    ["id", "text"],
    ["user_id", "uuid"],
    ["entered_by", "uuid"],
    ["kind", "text"],
    ["occurred_at", "timestamptz"],
    ["amount", "numeric"],
    ["category", "text"],
    ["description", "text"],
    ["account", "text"],
    ["transfer_from", "text"],
    ["transfer_to", "text"],
    ["created_at", "timestamptz"],
    ["source", "text"],
    ["review_status", "text"],
    ["categorized_by", "text"],
    ["merchant_id", "uuid"],
  ],
  txs.map((t, i) => ({
    id: t.id,
    user_id: userId,
    entered_by: userId,
    kind: t.kind,
    occurred_at: at(t.date),
    amount: t.amount,
    category: t.category,
    description: t.description,
    account: t.account,
    transfer_from: t.from ?? null,
    transfer_to: t.to ?? null,
    // Append order follows the date (reads sort on created_at).
    created_at: new Date(Date.parse(at(t.date)) + i).toISOString(),
    source: t.source,
    review_status: t.reviewStatus ?? "confirmed",
    categorized_by:
      t.kind === "transfer"
        ? null
        : t.reviewStatus === "needs_review"
          ? t.categorizedBy ?? null
          : t.source === "email" && t.merchant
            ? "rule"
            : null,
    merchant_id: t.merchant ? merchantId[t.merchant] : null,
  })),
);

// Budget: one month's numbers carry forward; December gets more for gifts, January goes back.
const BUDGET: Record<string, number> = {
  Rent: 1650,
  Tithing: 430,
  Groceries: 450,
  "Eating Out": 200,
  Gas: 150,
  Dates: 120,
  Entertainment: 60,
  "Personal Care": 40,
  Clothing: 75,
  Gifts: 60,
  "Misc.": 60,
  Subscriptions: 50,
  Investments: 250,
  Education: 25,
  Travel: 100,
  Donation: 25,
};
const budgets = { [budgetKey(monthOf(months[0].year, 1))]: BUDGET };
for (const { year, month } of months) {
  if (month === 1) budgets[budgetKey(monthOf(year, 1))] = BUDGET;
  if (month === 12) budgets[budgetKey(monthOf(year, 12))] = { ...BUDGET, Gifts: 250 };
}
await sql`
  INSERT INTO budget_store (user_id, data)
  VALUES (${userId}::uuid, ${JSON.stringify(budgets)}::jsonb)
`;

await sql`INSERT INTO email_sync_settings (user_id, mode) VALUES (${userId}::uuid, 'off')`;

// Statements, stored the way an upload stores them (identity keys from the real parser).
let csvCount = 0;
const transferClaims: Array<Record<string, unknown> & { bank_hash: string; bank_account_name: string }> = [];
for (const account of Object.keys(PROFILES)) {
  const { rows, sources } = csvRows(account);
  const keys = computeCsvIdentityKeys(account, rows, bankProfile);
  sources.forEach((line, i) => {
    const tx = line?.transfer;
    if (!tx || tx.date >= transferClaimCutoff || !keys[i].startsWith("id:")) return;
    transferClaims.push({
      user_id: userId,
      transfer_sheet_row_id: tx.id,
      bank_hash: keys[i].slice(3),
      bank_account_name: account,
      bank_amount_cents: Math.round(line.amount * 100),
      expected_legs: isTrackedAccount(tx.from) && isTrackedAccount(tx.to) ? 2 : 1,
    });
  });
  await insertRows(
    "reconciliation_csv_rows",
    [
      ["user_id", "uuid"],
      ["account_name", "text"],
      ["dedupe_key", "text"],
      ["cells", "jsonb"],
    ],
    rows.map((cells, i) => ({ user_id: userId, account_name: account, dedupe_key: keys[i], cells })),
  );
  const hashes = keys.filter((k) => k.startsWith("id:")).map((k) => k.slice(3));
  const file = { [acct.checking]: "checking", [acct.card]: "card", [acct.savings]: "savings", [acct.venmo]: "venmo" }[account] + "-statement.csv";
  await sql`
    INSERT INTO reconciliation_uploaded_files (user_id, account_name, file_name, bank_hashes)
    VALUES (${userId}::uuid, ${account}, ${file}, ${JSON.stringify(hashes)}::jsonb)
  `;
  csvCount += rows.length - 1;
}

await insertRows(
  "reconciliation_transfer_claim_links",
  [
    ["user_id", "uuid"],
    ["transfer_sheet_row_id", "text"],
    ["bank_hash", "text"],
    ["bank_account_name", "text"],
    ["bank_amount_cents", "int"],
    ["expected_legs", "int"],
  ],
  transferClaims,
);
await insertRows(
  "processed_transactions",
  [
    ["user_id", "uuid"],
    ["hash", "text"],
    ["account_name", "text"],
  ],
  transferClaims.map((c) => ({ user_id: userId, hash: c.bank_hash, account_name: c.bank_account_name })),
);

// ---------------------------------------------------------------------------
// Net Worth: a car and its loan, and a brokerage with two accounts.

await insertRows(
  "manual_assets",
  [
    ["user_id", "uuid"],
    ["id", "text"],
    ["name", "text"],
    ["value", "numeric"],
    ["category", "text"],
    ["acquisition_date", "date"],
  ],
  [{ user_id: userId, id: "demo-car", name: "2019 Hatchback", value: 14500, category: "Vehicle", acquisition_date: "2022-06-01" }],
);
await insertRows(
  "manual_liabilities",
  [
    ["user_id", "uuid"],
    ["id", "text"],
    ["name", "text"],
    ["value", "numeric"],
    ["category", "text"],
    ["acquisition_date", "date"],
  ],
  [{ user_id: userId, id: "demo-car-loan", name: "Car loan", value: 6200, category: "Loan", acquisition_date: "2022-06-01" }],
);

const itemId = randomUUID();
// A stand-in connection: no real access token and no Plaid keys on the demo,
// and the demo refuses every Plaid call (lib/demo.ts), so it is never synced.
await sql`
  INSERT INTO plaid_items (user_id, id, item_id, access_token_enc, institution_name, connected_by, mode,
                           start_date, status, auto_refresh, investments_status, investments_synced_at, products)
  VALUES (${userId}::uuid, ${itemId}::uuid, 'demo-brokerage', 'demo', 'Sample Brokerage', ${userId}::uuid, 'shadow',
          ${today}::date, 'ok', false, 'ok', now(), ARRAY['investments'])
`;

// Real, well-known stocks. Prices: Alpaca's latest snapshot when
// .env.demo.local has ALPACA_* keys (the same free feed lib/quotes uses), so
// the demo opens at today's real prices; with those keys on the demo
// deployment, Net Worth then reprices them live like any household's. Without
// keys, the fallbacks below (early December 2026) stand.
type Security = {
  id: string;
  ticker: string | null;
  name: string;
  type: string;
  price: number;
  prev: number;
  priceDate: string;
  prevDate: string;
};
const STOCKS: Array<{ ticker: string; name: string; fallback: number; fallbackPrev: number }> = [
  { ticker: "AAPL", name: "Apple Inc.", fallback: 344.7, fallbackPrev: 346.83 },
  { ticker: "GOOG", name: "Alphabet Inc. Class C", fallback: 280.6, fallbackPrev: 287.76 },
  { ticker: "NVDA", name: "NVIDIA Corporation", fallback: 137.8, fallbackPrev: 150.5 },
  { ticker: "HD", name: "The Home Depot, Inc.", fallback: 357.2, fallbackPrev: 354.96 },
  { ticker: "TSLA", name: "Tesla, Inc.", fallback: 410.1, fallbackPrev: 424.72 },
  { ticker: "SPCX", name: "SPCX", fallback: 131.7, fallbackPrev: 138.82 },
];

async function alpacaSnapshots(symbols: string[]): Promise<Record<string, { price: number; prev: number; priceDate: string; prevDate: string; name?: string }> | null> {
  const key = demoEnv.ALPACA_API_KEY_ID;
  const secret = demoEnv.ALPACA_API_SECRET_KEY;
  if (!key || !secret) return null;
  const headers = { "APCA-API-KEY-ID": key, "APCA-API-SECRET-KEY": secret, Accept: "application/json" };
  try {
    const res = await fetch(
      `https://data.alpaca.markets/v2/stocks/snapshots?symbols=${symbols.join(",")}&feed=iex`,
      { headers },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as Record<
      string,
      { latestTrade?: { p?: number }; dailyBar?: { c?: number; t?: string }; prevDailyBar?: { c?: number; t?: string } }
    >;
    const out: Record<string, { price: number; prev: number; priceDate: string; prevDate: string; name?: string }> = {};
    for (const s of symbols) {
      const snap = body[s];
      const price = snap?.latestTrade?.p ?? snap?.dailyBar?.c;
      const prev = snap?.prevDailyBar?.c;
      if (!price || !prev || !snap?.dailyBar?.t || !snap.prevDailyBar?.t) continue;
      out[s] = { price, prev, priceDate: snap.dailyBar.t.slice(0, 10), prevDate: snap.prevDailyBar.t.slice(0, 10) };
      // The company name, from Alpaca's asset list (paper keys work there).
      const asset = await fetch(`https://paper-api.alpaca.markets/v2/assets/${s}`, { headers }).catch(() => null);
      if (asset?.ok) out[s].name = ((await asset.json()) as { name?: string }).name;
    }
    return out;
  } catch (err) {
    console.warn(`Alpaca prices unavailable (${err instanceof Error ? err.message : String(err)}); using fallbacks.`);
    return null;
  }
}

const snapshots = await alpacaSnapshots(STOCKS.map((s) => s.ticker));
const SECURITIES: Security[] = [
  ...STOCKS.map((s) => {
    const live = snapshots?.[s.ticker];
    return {
      id: `demo-${s.ticker.toLowerCase()}`,
      ticker: s.ticker,
      name: live?.name ?? s.name,
      type: "equity",
      price: Math.round((live?.price ?? s.fallback) * 100) / 100,
      prev: live?.prev ?? s.fallbackPrev,
      priceDate: live?.priceDate ?? addDays(today, -1),
      prevDate: live?.prevDate ?? addDays(today, -2),
    };
  }),
  { id: "demo-cash", ticker: null, name: "Cash", type: "cash", price: 1, prev: 1, priceDate: addDays(today, -1), prevDate: addDays(today, -2) },
];
console.log(snapshots ? "Stock prices: Alpaca, today's." : "Stock prices: built-in fallbacks (no ALPACA_* in .env.demo.local).");

const HOLDINGS = [
  { account: "demo-roth", security: "demo-aapl", qty: 18, cost: 3900 },
  { account: "demo-roth", security: "demo-nvda", qty: 40, cost: 2800 },
  { account: "demo-roth", security: "demo-spcx", qty: 15, cost: 1700 },
  { account: "demo-roth", security: "demo-cash", qty: 212.37, cost: 212.37 },
  { account: "demo-taxable", security: "demo-goog", qty: 12, cost: 2050 },
  { account: "demo-taxable", security: "demo-tsla", qty: 6, cost: 1500 },
  { account: "demo-taxable", security: "demo-hd", qty: 8, cost: 2600 },
];
const priceOf = Object.fromEntries(SECURITIES.map((s) => [s.id, s.price]));
const securityById = Object.fromEntries(SECURITIES.map((s) => [s.id, s]));
const valueOf = (account: string) =>
  Math.round(HOLDINGS.filter((h) => h.account === account).reduce((s, h) => s + h.qty * priceOf[h.security], 0) * 100) / 100;

await insertRows(
  "plaid_accounts",
  [
    ["user_id", "uuid"],
    ["account_id", "text"],
    ["plaid_item_id", "uuid"],
    ["name", "text"],
    ["mask", "text"],
    ["type", "text"],
    ["subtype", "text"],
    ["balance_current", "numeric"],
    ["balance_currency", "text"],
    ["balance_as_of", "timestamptz"],
  ],
  [
    { account_id: "demo-roth", name: "Roth IRA", mask: "4821", subtype: "roth" },
    { account_id: "demo-taxable", name: "Individual Brokerage", mask: "7730", subtype: "brokerage" },
  ].map((a) => ({
    ...a,
    user_id: userId,
    plaid_item_id: itemId,
    type: "investment",
    balance_current: valueOf(a.account_id),
    balance_currency: "USD",
    balance_as_of: new Date().toISOString(),
  })),
);

await insertRows(
  "plaid_securities",
  [
    ["user_id", "uuid"],
    ["security_id", "text"],
    ["ticker", "text"],
    ["name", "text"],
    ["type", "text"],
    ["is_cash", "boolean"],
    ["close_price", "numeric"],
    ["close_price_as_of", "date"],
    ["currency", "text"],
  ],
  SECURITIES.map((s) => ({
    user_id: userId,
    security_id: s.id,
    ticker: s.ticker,
    name: s.name,
    type: s.type,
    is_cash: s.type === "cash",
    close_price: s.price,
    close_price_as_of: s.priceDate,
    currency: "USD",
  })),
);

await insertRows(
  "plaid_security_prices",
  [
    ["user_id", "uuid"],
    ["security_id", "text"],
    ["price_date", "date"],
    ["price", "numeric"],
  ],
  SECURITIES.flatMap((s) => [
    { user_id: userId, security_id: s.id, price_date: s.prevDate, price: s.prev },
    { user_id: userId, security_id: s.id, price_date: s.priceDate, price: s.price },
  ]),
);

await insertRows(
  "plaid_holdings",
  [
    ["user_id", "uuid"],
    ["account_id", "text"],
    ["security_id", "text"],
    ["quantity", "numeric"],
    ["price", "numeric"],
    ["price_date", "date"],
    ["value", "numeric"],
    ["cost_basis", "numeric"],
    ["currency", "text"],
  ],
  HOLDINGS.map((h) => ({
    user_id: userId,
    account_id: h.account,
    security_id: h.security,
    quantity: h.qty,
    price: priceOf[h.security],
    price_date: securityById[h.security].priceDate,
    value: Math.round(h.qty * priceOf[h.security] * 100) / 100,
    cost_basis: h.cost,
    currency: "USD",
  })),
);

// Ninety days of account values, drifting up to today's.
const values: Array<Record<string, unknown>> = [];
for (const account of ["demo-roth", "demo-taxable"]) {
  const end = valueOf(account);
  for (let back = 90; back >= 0; back--) {
    const drift = 1 - back * 0.0009 + Math.sin(back / 6) * 0.008;
    values.push({ user_id: userId, account_id: account, value_date: addDays(today, -back), value: Math.round(end * drift * 100) / 100 });
  }
}
await insertRows(
  "plaid_investment_values",
  [
    ["user_id", "uuid"],
    ["account_id", "text"],
    ["value_date", "date"],
    ["value", "numeric"],
  ],
  values,
);

console.log(
  [
    `Done. ${txs.length} transactions over ${months.length} months, ${MERCHANTS.length} merchants,`,
    `${csvCount} statement lines (all four accounts, ${statementStart} to ${statementEnd}),`,
    `${waiting.length} waiting in To categorize, and a two-account brokerage.`,
    "",
    "Next: sign in to the demo, open any account in Reconcile and press Re-match once (docs/demo.md).",
  ].join("\n"),
);
