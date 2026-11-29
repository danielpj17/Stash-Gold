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
 * Bump PLAID_MAPPER_VERSION on ANY behaviour change: it is stored per event
 * (email_events.parser_version), so a re-read is traceable.
 */
export const PLAID_MAPPER_VERSION = 1;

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

export function plaidToAlert(tx: PlaidTransaction, accountType: PlaidAccountType): FeedLine {
  // Only posted lines are stored; a pending one changes or vanishes.
  if (tx.pending) return { ignore: "plaid_pending" };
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
    isPending: false,
    postedSummary: true as const,
  };
  const line = (alert: ParsedAlert, raws = merchantRaws): FeedLine => ({ alert, merchantRaws: raws });

  // Venmo: decide() makes a bank/card line whose merchant is Venmo a transfer
  // to or from the Venmo account — but it reads the direction from the kind,
  // so this must be a plain money-out / money-in line, never `transfer`.
  if (merchantRaws.some((raw) => isVenmoKey(merchantKey(raw)))) {
    const venmoRaw = merchantRaws.find((raw) => isVenmoKey(merchantKey(raw))) as string;
    return line({ ...base, merchantRaw: venmoRaw, kind: out ? "posted" : "payment_received" }, [venmoRaw]);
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
        : line({ ...base, merchantRaw: `Zelle to ${person}`, counterparty: person, kind: "posted" }, [`Zelle to ${person}`]);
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

  if (out) return line({ ...base, kind: "posted" });
  // Money in: on a card it's a refund ("Refund · <store>"); in a bank account a
  // deposit, named by its source (D1 → Income).
  return line({ ...base, kind: isCard ? "refund" : "payment_received" });
}
