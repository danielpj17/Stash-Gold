/**
 * What to tell Plaid when signing up for its free Trial. Shared by the guide
 * (/guide/bank-feed) and Settings → Bank connections, so both say the same.
 *
 * Stash asks Plaid for the Transactions product only (lib/plaid/client.ts);
 * balances come from /accounts/get, which needs no product.
 */
export const PLAID_USE_CASE =
  "Stash, a personal budgeting app. I use it to track my own checking, savings and credit card transactions. It only reads my own accounts.";
