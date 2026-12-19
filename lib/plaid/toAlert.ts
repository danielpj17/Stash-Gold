import { isVenmoKey, merchantKey } from "@/lib/email/merchantKey";
import { BROKERAGE, CARD_PAYMENT, MASKED, ONLINE_TRANSFER, REWARDS, ZELLE_LINE } from "@/lib/email/parsers/wellsfargo";
import { cleanName } from "@/lib/email/parsers/util";
import type { ParsedAlert } from "@/lib/email/types";

/**
 * One POSTED Plaid transaction → the ParsedAlert shape decide() already reads.
 * PURE: no database, no network (lib/email/types.ts explains why that split
 * matters — shadow mode, unit tests, re-reads).
 *
 * Every line is `postedSummary`, exactly like a Wells Fargo "Your account
 * update is here" line: it repeats activity that alerts and hand entries have
 * usually recorded already, so decide() checks "already recorded?" FIRST and
 * only news creates anything. The classification below mirrors that parser
 * (lib/email/parsers/wellsfargo.ts, whose line patterns it reuses), because
 * Plaid's `original_description` for a Wells Fargo line is the same statement
 * text those patterns were built from. Plaid's own category
 * (`personal_finance_category`) fills in for other banks' wording.
 *
 * PENDING lines are read too (version 2), as authorizations — `purchase`,
 * `isPending` — exactly like a card alert at the swipe, so a charge no email
 * announces still reaches To categorize within hours, not days. Plaid then
 * REPLACES a pending line with a new posted one that names it
 * (`pending_transaction_id`); the pipeline uses that link to update the same
 * row, never a guess by merchant name (lib/email/pipeline.ts, decide.ts
 * `decideFeedSibling`). A pending line that vanishes with no posted one is a
 * cancelled hold (lib/plaid/sync.ts `cancelPendingLine`).
 *
 * A line from a VENMO account (version 3) is read like a Venmo receipt, not
 * a bank line — see `venmoLine` below.
 *
 * Bump PLAID_MAPPER_VERSION on ANY behaviour change: it is stored per event
 * (email_events.parser_version), so a re-read is traceable.
 */
export const PLAID_MAPPER_VERSION = 4;

export type MapOptions = {
  /** The Stash account this line feeds is a Venmo account (decide.ts `isVenmoAccount`). */
  venmo?: boolean;
};

/** The fields of a Plaid /transactions/sync transaction this reads. */
export type PlaidTransaction = {
  transaction_id: string;
  account_id: string;
  /** Plaid's sign: POSITIVE = money out of the account, for cards and banks alike. */
  amount: number;
  iso_currency_code: string | null;
  unofficial_currency_code: string | null;
  /** Posted date, YYYY-MM-DD. */
  date: string;
  /** When the purchase was made, if Plaid knows. */
  authorized_date: string | null;
  name: string | null;
  merchant_name?: string | null;
  original_description?: string | null;
  pending: boolean;
  /** A POSTED line's pending predecessor, if Plaid saw one. */
  pending_transaction_id?: string | null;
  personal_finance_category?: { primary?: string | null; detailed?: string | null } | null;
};

/** Plaid account type: "depository", "credit", "loan", "investment", "other". */
export type PlaidAccountType = string | null;

export type FeedLine =
  | {
      alert: ParsedAlert;
      /**
       * Names to try for the merchant, best first. The pipeline uses the first
       * one that already has a merchant rule, so a line files under the
       * merchant an email alert taught — else the first.
       */
      merchantRaws: string[];
    }
  | { unparsed: string }
  | { ignore: string };

/** Detailed categories that mean money moved between accounts, not spent or earned. */
const TRANSFER_CATEGORIES = new Set([
  "TRANSFER_IN_ACCOUNT_TRANSFER",
  "TRANSFER_OUT_ACCOUNT_TRANSFER",
  "TRANSFER_IN_SAVINGS",
  "TRANSFER_OUT_SAVINGS",
  "TRANSFER_IN_INVESTMENT_AND_RETIREMENT_FUNDS",
  "TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS",
]);

const CARD_PAYMENT_CATEGORY = "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT";

/** A card's own "payment received" line, worded by the card issuer. */
const CARD_SIDE_PAYMENT = /\b(?:PAYMENT|PYMT|PMT|AUTOPAY|AUTO PAY|AUTO-PMT)\b/i;
const NOT_A_PAYMENT = /\b(?:REFUND|RETURN|CREDIT ADJ|ADJUSTMENT|REVERSAL|DISPUTE)\b/i;
const CASH_BACK = /\bCASH ?BACK\b/i;

function isoDate(value: string | null | undefined): string | null {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

/**
 * The statement text, trimmed. Prefers `original_description` (the bank's own
 * words, what alerts and statements use) over Plaid's cleaned `name`.
 */
function statementText(tx: PlaidTransaction): string {
  return String(tx.original_description ?? tx.name ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

/**
 * Venmo moving money to or from a bank, in the words Venmo uses for it
 * ("Standard transfer", "Instant transfer", "Add money"…). Read from the
 * wording only — never Plaid's category, which can file a payment to a
 * person as a transfer too. Unverified against a real Plaid Venmo line: the
 * shadow week is where a miss shows up (a cash-out asking for a category).
 */
const VENMO_BANK_MOVE =
  /\b(?:standard|instant|bank)\s+transfer\b|\bcash(?:ed)?[\s-]?out\b|\btransfer(?:red)?\s+(?:to|from)\s+(?:your\s+)?bank\b|\badd(?:ed)?\s+(?:money|funds)\b|\btop[\s-]?up\b/i;

/** "Payment to Jane Doe", "VENMO * FROM JANE DOE" → "Jane Doe". */
const PAYMENT_PREFIX = /^(?:venmo\b[\s*:-]*)?(?:(?:payment|paid|pmt|money)\s+)?(?:to|from)\s+/i;

/**
 * Real Plaid Venmo lines put the note the sender typed after the name, in
 * double quotes, in both `name` and `original_description`:
 *   Jane Doe "Pay period ending 11/27"
 * The quoted part is the note, never part of the person (version 4). Before
 * that, every note made a new "person", so "Always file <name> this way" and
 * Record as Income never applied to a feed line. The closing quote may be
 * missing when Plaid cuts a long note short.
 */
const QUOTED_NOTE = /^(.*?)\s*["“]([\s\S]*?)["”]?\s*$/;

export function splitVenmoNote(text: string): { name: string; note: string | null } {
  const m = QUOTED_NOTE.exec(text);
  if (!m || !m[1].trim()) return { name: text, note: null };
  const note = m[2].replace(/\s+/g, " ").trim().slice(0, 200);
  return { name: m[1], note: note || null };
}

/**
 * The person a Venmo line is to or from — the first field that names someone
 * other than Venmo — and the note that came with it.
 */
function venmoPerson(tx: PlaidTransaction): { person: string; note: string | null } | null {
  for (const raw of [tx.merchant_name, tx.name, tx.original_description]) {
    const text = String(raw ?? "").replace(/\s+/g, " ").trim().replace(PAYMENT_PREFIX, "");
    const { name: rawName, note } = splitVenmoNote(text);
    const name = cleanName(rawName);
    if (name && !isVenmoKey(merchantKey(name))) return { person: name.slice(0, 120), note };
  }
  return null;
}

/**
 * A line from a Venmo account, read as the Venmo receipt for it would be
 * (lib/email/parsers/venmo.ts): a cash-out or money added is a `transfer`;
 * anything else is a payment to or from a person — `payment_sent` /
 * `payment_received`, merchant = that person, exactly like the receipt, so
 * "Always file <name> this way" applies to both. Never the "bank paying
 * Venmo" reading: on Venmo's own account that would be Venmo → Venmo.
 */
function venmoLine(
  tx: PlaidTransaction,
  base: Omit<ParsedAlert, "kind">,
  out: boolean,
): FeedLine {
  const text = [tx.original_description, tx.name, tx.merchant_name].filter(Boolean).join(" ");
  if (VENMO_BANK_MOVE.test(text)) {
    const last4 = MASKED.exec(text)?.[1];
    return {
      alert: {
        ...base,
        venmo: true,
        kind: "transfer",
        transferDirection: out ? "out" : "in",
        merchantRaw: "Venmo transfer",
        ...(last4 ? { fundingSource: { last4 } } : {}),
      },
      merchantRaws: ["Venmo transfer"],
    };
  }
  const found = venmoPerson(tx);
  const person = found?.person ?? null;
  const merchantRaw = person ?? (out ? "Venmo payment" : "Venmo payment received");
  return {
    alert: {
      ...base,
      venmo: true,
      kind: out ? "payment_sent" : "payment_received",
      merchantRaw,
      ...(person ? { counterparty: person } : {}),
      // The note is the description, as on Venmo's receipt (decide.ts `describe`).
      ...(found?.note ? { memo: found.note } : {}),
    },
    merchantRaws: [merchantRaw],
  };
}

export function plaidToAlert(tx: PlaidTransaction, accountType: PlaidAccountType, opts: MapOptions = {}): FeedLine {
  if (tx.unofficial_currency_code || (tx.iso_currency_code && tx.iso_currency_code !== "USD")) {
    return { unparsed: "plaid_not_usd" };
  }
  if (typeof tx.amount !== "number" || !Number.isFinite(tx.amount)) return { unparsed: "plaid_no_amount" };
  const amountCents = Math.round(Math.abs(tx.amount) * 100);
  if (amountCents === 0) return { ignore: "plaid_zero_amount" };

  const desc = statementText(tx);
  const cleaned = cleanName(String(tx.merchant_name ?? ""));
  if (!desc && !cleaned) return { unparsed: "plaid_no_description" };

  const out = tx.amount > 0;
  const direction: "in" | "out" = out ? "out" : "in";
  const isCard = accountType === "credit";
  const detailed = String(tx.personal_finance_category?.detailed ?? "").toUpperCase();
  const primary = String(tx.personal_finance_category?.primary ?? "").toUpperCase();
  const other = MASKED.exec(desc)?.[1];
  const merchantRaws = [...new Set([desc, cleaned].filter((s) => s.length > 0))];

  const base = {
    amountCents,
    merchantRaw: merchantRaws[0],
    accountHint: {},
    occurredAt: null,
    // When the money moved: the purchase date if Plaid has it, as a debit
    // card line in a Wells Fargo rundown is dated by its authorization.
    occurredDate: isoDate(tx.authorized_date) ?? isoDate(tx.date),
    // A pending line is an authorization: its amount may still change and
    // it may never post. The posted line that replaces it updates the row.
    isPending: tx.pending === true,
    postedSummary: true as const,
  };
  const line = (alert: ParsedAlert, raws = merchantRaws): FeedLine => ({ alert, merchantRaws: raws });
  /** Money out to a merchant or person: an authorization while pending, else posted. */
  const spent = tx.pending ? ("purchase" as const) : ("posted" as const);

  if (opts.venmo) return venmoLine(tx, base, out);

  // Venmo: decide() makes a bank/card line whose merchant is Venmo a transfer
  // to or from the Venmo account — but it reads the direction from the kind,
  // so this must be a plain money-out / money-in line, never `transfer`.
  if (merchantRaws.some((raw) => isVenmoKey(merchantKey(raw)))) {
    const venmoRaw = merchantRaws.find((raw) => isVenmoKey(merchantKey(raw))) as string;
    return line({ ...base, merchantRaw: venmoRaw, kind: out ? spent : "payment_received" }, [venmoRaw]);
  }

  // Zelle is a person (the Wells Fargo rundown convention): money from them is
  // a transfer from "Other", money to them an expense. decide() ignores either
  // when the name is one of the names that mean "us".
  const zelle = ZELLE_LINE.exec(desc);
  if (zelle) {
    const person = cleanName(zelle[2]);
    const from = zelle[1].toUpperCase() === "FROM";
    if (person && from === !out) {
      return from
        ? line(
            { ...base, merchantRaw: `Zelle from ${person}`, counterparty: person, kind: "transfer", transferDirection: "in", externalFrom: "Other" },
            [`Zelle from ${person}`],
          )
        : line({ ...base, merchantRaw: `Zelle to ${person}`, counterparty: person, kind: spent }, [`Zelle to ${person}`]);
    }
  }

  const fundingSource = other ? { fundingSource: { last4: other } } : {};

  // A card payment: checking's side ("CAPITAL ONE ONLINE PMT") or the card's
  // own "payment received". A transfer, never an expense or Income.
  const cardPayment =
    detailed === CARD_PAYMENT_CATEGORY ||
    (out && CARD_PAYMENT.test(desc)) ||
    (isCard && !out && !NOT_A_PAYMENT.test(desc) && (primary === "LOAN_PAYMENTS" || primary === "TRANSFER_IN" || CARD_SIDE_PAYMENT.test(desc)));
  if (cardPayment) return line({ ...base, kind: "transfer", transferDirection: direction, ...fundingSource });

  // Rewards redeemed: a transfer from "Other" (Daniel's convention), not Income.
  if (!out && (REWARDS.test(desc) || CASH_BACK.test(desc))) {
    return line({ ...base, kind: "transfer", transferDirection: "in", externalFrom: "Other" });
  }

  // Between your own accounts, or to/from an investment account. The other
  // side is the account the line names by last four, else it's asked.
  if (ONLINE_TRANSFER.test(desc) || BROKERAGE.test(desc) || TRANSFER_CATEGORIES.has(detailed)) {
    return line({ ...base, kind: "transfer", transferDirection: direction, ...fundingSource });
  }

  if (out) return line({ ...base, kind: spent });
  // Money in: on a card it's a refund ("Refund · <store>"); in a bank account a
  // deposit, named by its source (D1 → Income).
  return line({ ...base, kind: isCard ? "refund" : "payment_received" });
}
