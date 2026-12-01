import { afterEach, describe, expect, it, vi } from "vitest";
import { createLinkToken, readsTransactions, type PlaidCreds } from "@/lib/plaid/client";

const creds: PlaidCreds = { clientId: "client", secret: "secret", env: "sandbox", source: "deployment" };

/** The body /link/token/create would receive. */
async function linkBody(input: Parameters<typeof createLinkToken>[1]): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> = {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: { body: string }) => {
      body = JSON.parse(init.body);
      return new Response(JSON.stringify({ link_token: "link-sandbox-x" }), { status: 200 });
    }),
  );
  await createLinkToken(creds, input);
  return body;
}

const base = { clientUserId: "person", webhook: null, redirectUri: null };

afterEach(() => vi.unstubAllGlobals());

describe("what each connect button asks Plaid for", () => {
  it("a bank: transactions, plus consent to read holdings (which hides no bank)", async () => {
    const body = await linkBody(base);
    expect(body.products).toEqual(["transactions"]);
    expect(body.additional_consented_products).toEqual(["investments"]);
    expect(body.transactions).toEqual({ days_requested: 30 });
  });

  it("a bank on a Plaid account without Investments: transactions alone", async () => {
    const body = await linkBody({ ...base, investmentsConsent: false });
    expect(body.products).toEqual(["transactions"]);
    expect(body.additional_consented_products).toBeUndefined();
  });

  it("a brokerage: investments only, so brokerages without transactions are listed", async () => {
    const body = await linkBody({ ...base, kind: "brokerage" });
    expect(body.products).toEqual(["investments"]);
    expect(body.transactions).toBeUndefined();
    expect(body.additional_consented_products).toBeUndefined();
  });

  it("signing in again: no products, and holdings consent only when asked", async () => {
    const plain = await linkBody({ ...base, accessToken: "access-x" });
    expect(plain.products).toBeUndefined();
    expect(plain.access_token).toBe("access-x");
    expect(plain.additional_consented_products).toBeUndefined();
    const allow = await linkBody({ ...base, accessToken: "access-x", additionalConsentedProducts: ["investments"] });
    expect(allow.additional_consented_products).toEqual(["investments"]);
  });
});

describe("readsTransactions", () => {
  it("is true for every connection made before products were stored, and for banks", () => {
    expect(readsTransactions(null)).toBe(true);
    expect(readsTransactions(undefined)).toBe(true);
    expect(readsTransactions(["transactions"])).toBe(true);
    expect(readsTransactions(["transactions", "investments"])).toBe(true);
  });

  it("is false for a brokerage connected for investments only", () => {
    expect(readsTransactions(["investments"])).toBe(false);
  });
});
