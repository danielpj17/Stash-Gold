import { describe, expect, it } from "vitest";
import { basePlaidId, feedLinesAlreadyUploaded, feedStatementLines, toStatementAmount, type FeedEventRow } from "@/lib/plaid/statementLines";

// Invented descriptions in real shapes. The repo is public.
function ev(over: Partial<FeedEventRow>): FeedEventRow {
  return {
    gmail_message_id: "plaid:tx_1",
    status: "created",
    transaction_id: "row_1",
    raw_amount: 12.34,
    raw_date: "2026-11-20",
    raw_authorized_date: "2026-11-19",
    raw_pending: false,
    raw_currency: "USD",
    raw_unofficial_currency: null,
    raw_name: "Example Burger",
    raw_merchant_name: "Example Burger",
    raw_original_description: "EXAMPLE BURGER F1234",
    parsed: null,
    ...over,
  };
}

describe("basePlaidId", () => {
  it("strips the modification suffix", () => {
    expect(basePlaidId("plaid:abc")).toBe("abc");
    expect(basePlaidId("plaid:abc@1234-0")).toBe("abc");
    expect(basePlaidId("gmail123")).toBeNull();
  });
});

describe("feedStatementLines", () => {
  it("reads a posted line: cleaned name, bank text kept, authorization date, plaid hash", () => {
    const [line] = feedStatementLines([ev({})]);
    expect(line).toEqual({
      plaidTransactionId: "tx_1",
      hash: "plaid:tx_1",
      date: "2026-11-19",
      plaidAmount: 12.34,
      description: "Example Burger",
      bankText: "EXAMPLE BURGER F1234",
      linkedTransactionId: "row_1",
    });
  });

  it("falls back to name, then the bank's own text", () => {
    expect(feedStatementLines([ev({ raw_merchant_name: null })])[0].description).toBe("Example Burger");
    expect(feedStatementLines([ev({ raw_merchant_name: null, raw_name: null })])[0].description).toBe("EXAMPLE BURGER F1234");
    expect(feedStatementLines([ev({ raw_merchant_name: "Venmo", raw_name: "Payment to Pat" })])[0].description).toBe("Payment to Pat");
  });

  it("leaves out pending and non-USD lines", () => {
    expect(feedStatementLines([ev({ raw_pending: true })])).toEqual([]);
    expect(feedStatementLines([ev({ raw_currency: "CAD" })])).toEqual([]);
  });

  it("takes the latest version of a modified line, and its link", () => {
    const lines = feedStatementLines([
      ev({ gmail_message_id: "plaid:tx_1", raw_amount: 10, transaction_id: "row_1" }),
      ev({ gmail_message_id: "plaid:tx_1@1200-0", raw_amount: 12, status: "ignored", transaction_id: null }),
    ]);
    expect(lines).toHaveLength(1);
    expect(lines[0].plaidAmount).toBe(12);
    expect(lines[0].linkedTransactionId).toBe("row_1");
  });

  it("is unlinked when the pipeline recorded nothing (a 'log these myself' line, shadow)", () => {
    expect(feedStatementLines([ev({ status: "ignored", transaction_id: null })])[0].linkedTransactionId).toBeNull();
    expect(feedStatementLines([ev({ status: "shadow", transaction_id: null })])[0].linkedTransactionId).toBeNull();
  });

  it("reads a purged line from what the mapper stored", () => {
    const purged = ev({
      raw_amount: null,
      raw_date: null,
      raw_authorized_date: null,
      raw_pending: null,
      raw_currency: null,
      raw_name: null,
      raw_merchant_name: null,
      raw_original_description: null,
    });
    const out = feedStatementLines([{ ...purged, parsed: { kind: "posted", amountCents: 1234, merchantRaw: "EXAMPLE BURGER F1234", occurredDate: "2026-11-19", isPending: false } }]);
    expect(out[0]).toMatchObject({ plaidAmount: 12.34, date: "2026-11-19", description: "EXAMPLE BURGER F1234", bankText: null });
    const refund = feedStatementLines([{ ...purged, parsed: { kind: "refund", amountCents: 500, merchantRaw: "X", occurredDate: "2026-11-19", isPending: false } }]);
    expect(refund[0].plaidAmount).toBe(-5);
    const transferIn = feedStatementLines([{ ...purged, parsed: { kind: "transfer", transferDirection: "in", amountCents: 500, merchantRaw: "X", occurredDate: "2026-11-19" } }]);
    expect(transferIn[0].plaidAmount).toBe(-5);
  });
});

describe("toStatementAmount", () => {
  it("money out is negative unless the account's CSV says outflows are positive", () => {
    expect(toStatementAmount(12.34, false)).toBe(-12.34);
    expect(toStatementAmount(12.34, true)).toBe(12.34);
    expect(toStatementAmount(-5, false)).toBe(5);
  });
});

describe("feedLinesAlreadyUploaded (an upload overlapping the feed)", () => {
  const up = (date: string, amount: number) => ({ date, amount });
  const line = (hash: string, date: string, amount: number) => ({ hash, date, amount });

  it("hides the feed line for a payment the uploaded statement already shows", () => {
    const covered = feedLinesAlreadyUploaded([up("2026-11-30", -260.28)], [line("plaid:a", "2026-11-30", -260.28)]);
    expect([...covered]).toEqual(["plaid:a"]);
  });

  it("allows the bank's posting date to trail the authorization by a few days", () => {
    expect(feedLinesAlreadyUploaded([up("2026-12-01", -14.82)], [line("plaid:a", "2026-11-28", -14.82)]).size).toBe(1);
    expect(feedLinesAlreadyUploaded([up("2026-12-01", -14.82)], [line("plaid:a", "2026-11-20", -14.82)]).size).toBe(0);
  });

  it("never pairs money in with money out, or different amounts", () => {
    expect(feedLinesAlreadyUploaded([up("2026-11-30", 260.28)], [line("plaid:a", "2026-11-30", -260.28)]).size).toBe(0);
    expect(feedLinesAlreadyUploaded([up("2026-11-30", -260.29)], [line("plaid:a", "2026-11-30", -260.28)]).size).toBe(0);
  });

  it("one-to-one: one coffee on the statement hides one of two coffee lines", () => {
    const covered = feedLinesAlreadyUploaded(
      [up("2026-11-30", -5)],
      [line("plaid:a", "2026-11-30", -5), line("plaid:b", "2026-11-30", -5)],
    );
    expect(covered.size).toBe(1);
  });

  it("leaves everything after the statement's last day to the feed", () => {
    const covered = feedLinesAlreadyUploaded([up("2026-11-29", -5)], [line("plaid:later", "2026-12-01", -5)]);
    expect(covered.size).toBe(0);
  });

  it("never hides a feed line that has a claim of its own", () => {
    const covered = feedLinesAlreadyUploaded([up("2026-11-30", -5)], [line("plaid:a", "2026-11-30", -5)], new Set(["plaid:a"]));
    expect(covered.size).toBe(0);
  });

  it("an account with no upload keeps every feed line", () => {
    expect(feedLinesAlreadyUploaded([], [line("plaid:a", "2026-11-30", -5)]).size).toBe(0);
  });
});
