import { describe, expect, it } from "vitest";
import { isDemoBlocked } from "./demo";

describe("isDemoBlocked", () => {
  it("refuses email sign-in but not sign-out or the session", () => {
    expect(isDemoBlocked("/api/auth/signin/nodemailer", "POST")).toBe(true);
    expect(isDemoBlocked("/api/auth/callback/nodemailer", "GET")).toBe(true);
    expect(isDemoBlocked("/api/auth/signout", "POST")).toBe(false);
    expect(isDemoBlocked("/api/auth/session", "GET")).toBe(false);
  });

  it("refuses every ingest route", () => {
    expect(isDemoBlocked("/api/ingest", "POST")).toBe(true);
    expect(isDemoBlocked("/api/ingest/email", "POST")).toBe(true);
    expect(isDemoBlocked("/api/ingest/email/heartbeat", "POST")).toBe(true);
    expect(isDemoBlocked("/api/ingest/accounts", "GET")).toBe(true);
  });

  it("allows only the Plaid connection list", () => {
    expect(isDemoBlocked("/api/plaid", "GET")).toBe(false);
    expect(isDemoBlocked("/api/plaid", "POST")).toBe(true);
    expect(isDemoBlocked("/api/plaid/balances", "GET")).toBe(true);
    expect(isDemoBlocked("/api/plaid/link-token", "POST")).toBe(true);
    expect(isDemoBlocked("/api/plaid/credentials", "PUT")).toBe(true);
    expect(isDemoBlocked("/api/plaid/refresh", "POST")).toBe(true);
    expect(isDemoBlocked("/api/plaid/webhook", "POST")).toBe(true);
    expect(isDemoBlocked("/api/plaid/tick", "POST")).toBe(true);
    expect(isDemoBlocked("/api/plaid/items/x/sync", "POST")).toBe(true);
  });

  it("refuses writes to people's devices, tokens and invites, not reads", () => {
    expect(isDemoBlocked("/api/push/subscriptions", "POST")).toBe(true);
    expect(isDemoBlocked("/api/tokens", "POST")).toBe(true);
    expect(isDemoBlocked("/api/household", "POST")).toBe(true);
    expect(isDemoBlocked("/api/household/accept", "POST")).toBe(true);
    expect(isDemoBlocked("/api/tokens", "GET")).toBe(false);
    expect(isDemoBlocked("/api/household", "GET")).toBe(false);
  });

  it("leaves the made-up data alone", () => {
    expect(isDemoBlocked("/api/transactions", "POST")).toBe(false);
    expect(isDemoBlocked("/api/budget", "POST")).toBe(false);
    expect(isDemoBlocked("/api/reconciliation/claims", "POST")).toBe(false);
    expect(isDemoBlocked("/api/investments", "GET")).toBe(false);
    // Prefixes match whole segments only.
    expect(isDemoBlocked("/api/plaidish", "GET")).toBe(false);
    expect(isDemoBlocked("/api/tokens-list", "POST")).toBe(false);
  });
});
