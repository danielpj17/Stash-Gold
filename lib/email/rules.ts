import { LEGACY_CATEGORY_NAMES } from "@/lib/categories";
import { STARTER_GUESSES } from "@/lib/email/config";

/**
 * Filing rules for a NEW email purchase (plan §5.5). Pure.
 *
 *   auto           confirmed, category = rule, categorized_by 'rule', no push
 *   ask_shortlist  needs_review, category = default (provisional, 'guess'),
 *                  choices = shortlist + Other
 *   ask_all        needs_review, category = default ?? starter guess ?? NULL
 *   skip           nothing is recorded (`ignored`, logged_by_hand): "Don't
 *                  record — I log these myself", e.g. a donation split across
 *                  several hand entries that no single row would match.
 *                  decide() stops before it ever reaches decideCategory.
 *
 * D2: a provisional guess COUNTS in its category's bar, drawn as an
 * "unconfirmed" share, until a person answers. A guess never creates a rule —
 * only an explicit "Always file it this way" does.
 *
 * PEOPLE (Venmo counterparties, `{ person: true }`) are never guessed: paying
 * the same friend is a different thing every time. No default, no starter
 * guess, and an answer is not remembered as one. Only the explicit choices
 * apply — "Always file <name> this way" (auto) and a shortlist. (Daniel,
 * 2026-11-16.)
 *
 * CATEGORIES are the household's own, active ones (lib/categoriesDb.ts
 * `loadActiveCategoryNames`), passed in as `categories`. A rule naming a
 * category that is archived (or gone) is not followed: the purchase is asked
 * about instead. Given no list, the 16 Stash always had are used (tests).
 */

export type MerchantMode = "auto" | "ask_shortlist" | "ask_all" | "skip";

export type MerchantRule = {
  id: string;
  displayName: string;
  mode: MerchantMode;
  category: string | null;
  shortlist: string[];
  defaultCategory: string | null;
  /**
   * Money this person sends you on Venmo is Income, not a transfer from
   * "Other" (migration 018) — e.g. a paycheck paid through Venmo. Set by hand
   * under Rules → Money in, never inferred. Absent = false.
   */
  moneyInAsIncome?: boolean;
};

export type CategoryDecision = {
  reviewStatus: "needs_review" | "confirmed";
  category: string | null;
  categorizedBy: "rule" | "guess" | null;
  /** What the categorize screen offers first. 'all' = the full grid. */
  choices: string[] | "all";
};

export function isExpenseCategory(
  value: unknown,
  categories: readonly string[] = LEGACY_CATEGORY_NAMES,
): value is string {
  return typeof value === "string" && categories.includes(value);
}

/** Starter guess for a merchant key, matched on the whole key or a word prefix. */
export function starterGuess(key: string, categories: readonly string[] = LEGACY_CATEGORY_NAMES): string | null {
  for (const [prefix, category] of Object.entries(STARTER_GUESSES)) {
    if ((key === prefix || key.startsWith(`${prefix} `)) && isExpenseCategory(category, categories)) return category;
  }
  return null;
}

export function decideCategory(
  merchant: MerchantRule | null,
  key: string,
  opts: { person?: boolean; categories?: readonly string[] } = {},
): CategoryDecision {
  const cats = opts.categories ?? LEGACY_CATEGORY_NAMES;
  const known = (v: unknown): v is string => isExpenseCategory(v, cats);
  if (merchant?.mode === "auto" && known(merchant.category)) {
    return { reviewStatus: "confirmed", category: merchant.category, categorizedBy: "rule", choices: "all" };
  }

  const shortlist = merchant?.mode === "ask_shortlist" ? merchant.shortlist.filter(known) : [];
  if (shortlist.length > 0) {
    const guess = !opts.person && known(merchant?.defaultCategory) ? merchant!.defaultCategory : null;
    return {
      reviewStatus: "needs_review",
      category: guess,
      categorizedBy: guess ? "guess" : null,
      choices: shortlist,
    };
  }

  const guess = opts.person
    ? null
    : ((merchant && known(merchant.defaultCategory) ? merchant.defaultCategory : null) ??
      starterGuess(key, cats));
  return {
    reviewStatus: "needs_review",
    category: guess,
    categorizedBy: guess ? "guess" : null,
    choices: "all",
  };
}

/**
 * Apply an answer to a merchant rule (plan §5.5, "Answering"). Returns the new
 * rule fields, or null when the rule doesn't change.
 */
export function ruleAfterAnswer(
  merchant: MerchantRule,
  answer: { category: string; always?: boolean; addToShortlist?: boolean; shortlist?: string[] },
  opts: { person?: boolean; categories?: readonly string[] } = {},
): Pick<MerchantRule, "mode" | "category" | "shortlist" | "defaultCategory"> | null {
  const cats = opts.categories ?? LEGACY_CATEGORY_NAMES;
  if (!isExpenseCategory(answer.category, cats)) return null;
  // A person's answer is never remembered as their default (see top of file).
  const defaultCategory = opts.person ? merchant.defaultCategory : merchant.defaultCategory ?? answer.category;
  if (answer.always) {
    return { mode: "auto", category: answer.category, shortlist: merchant.shortlist, defaultCategory };
  }
  if (answer.addToShortlist) {
    // `shortlist`, when sent, is the whole list as set on the categorize
    // screen (it can drop entries); otherwise the pick joins the stored list.
    // Either way the pick itself is always on it.
    const base = answer.shortlist
      ? [...new Set(answer.shortlist.filter((c) => isExpenseCategory(c, cats)))]
      : merchant.shortlist;
    const shortlist = base.includes(answer.category) ? base : [...base, answer.category];
    return { mode: "ask_shortlist", category: merchant.category, shortlist, defaultCategory };
  }
  if (merchant.defaultCategory === null && !opts.person) {
    return { mode: merchant.mode, category: merchant.category, shortlist: merchant.shortlist, defaultCategory };
  }
  return null;
}
