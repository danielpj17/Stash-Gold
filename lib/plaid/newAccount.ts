import { MAX_ACCOUNT_NAME_LENGTH, isReservedAccountName, type AccountKind } from "@/lib/accounts";

/**
 * A bank account from Plaid → the Stash account "Add to Stash" creates for
 * it. PURE, so the naming is unit-tested.
 *
 * This is a person's choice, not a guess (CLAUDE.md "Bank feed": accounts are
 * picked, never guessed): nothing here runs unless someone presses Add to
 * Stash, and it only ever creates a NEW account. It never matches a bank
 * account to an existing Stash one by name.
 *
 * The name is only a label (`financial_accounts.id` is the key), so a person
 * renames it freely afterwards. The aim is a name that is recognisable at a
 * glance and unique among live accounts — the partial unique index refuses a
 * duplicate.
 */

export type PlaidAccountInfo = {
  institutionName: string | null;
  name: string | null;
  officialName: string | null;
  mask: string | null;
  /** Plaid account type: "depository", "credit", "loan", "investment", "other". */
  type: string | null;
  subtype: string | null;
};

const SAVINGS_SUBTYPES = new Set(["savings", "money market", "cd", "hsa"]);

/** Plaid's type/subtype → Stash's account kind. */
export function stashKindForPlaid(type: string | null, subtype: string | null): AccountKind {
  const t = (type ?? "").toLowerCase();
  const s = (subtype ?? "").toLowerCase();
  if (t === "credit") return "credit_card";
  if (t === "depository") return SAVINGS_SUBTYPES.has(s) ? "savings" : "checking";
  if (t === "investment" || t === "brokerage") return "brokerage";
  return "other";
}

/** "TOTAL CHECKING" → "Total Checking". Mixed case is left as the bank wrote it. */
function tidyCase(text: string): string {
  if (!/[A-Z]/.test(text) || /[a-z]/.test(text)) return text;
  return text.toLowerCase().replace(/(^|[\s/&-])([a-z])/g, (_m, sep: string, ch: string) => sep + ch.toUpperCase());
}

function squash(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * The name to create: "<Bank> <account name>", unless the account's own name
 * already says the bank ("Chase Freedom", "Venmo"). A name a live account
 * already has (compared case-insensitively) gets the last four, then a number.
 */
export function suggestAccountName(info: PlaidAccountInfo, takenNames: Iterable<string>): string {
  const taken = new Set(Array.from(takenNames, (n) => n.trim().toLowerCase()));
  const subtype = squash(info.subtype ?? "");
  const own =
    squash(tidyCase(info.name || info.officialName || "")) ||
    (subtype ? subtype.charAt(0).toUpperCase() + subtype.slice(1) : "") ||
    "Account";
  const bank = squash(info.institutionName ?? "");
  const ownLower = own.toLowerCase();
  const bankLower = bank.toLowerCase();
  const base =
    bank && !ownLower.includes(bankLower) && !bankLower.includes(ownLower) ? `${bank} ${own}` : own || bank;

  const fit = (stem: string, suffix: string) =>
    `${stem.slice(0, MAX_ACCOUNT_NAME_LENGTH - suffix.length).trimEnd()}${suffix}`;
  const free = (candidate: string) => !taken.has(candidate.toLowerCase()) && !isReservedAccountName(candidate);

  const mask = (info.mask ?? "").replace(/\D/g, "").slice(-4);
  const candidates = [fit(base, ""), ...(mask ? [fit(base, ` ••${mask}`)] : [])];
  for (const candidate of candidates) if (free(candidate)) return candidate;
  const stem = candidates[candidates.length - 1];
  for (let n = 2; ; n += 1) {
    const candidate = fit(stem, ` ${n}`);
    if (free(candidate)) return candidate;
  }
}
