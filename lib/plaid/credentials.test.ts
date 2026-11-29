import { afterEach, describe, expect, it } from "vitest";
import type { Sql } from "@/lib/db";
import { credentialsForItem, credentialsForNew, deploymentAllowed } from "@/lib/plaid/credentials";

/**
 * Who may use this deployment's Plaid keys. The Trial plan allows 10
 * connections in TOTAL, so this must fail closed: anyone not listed — and
 * everyone, when the list is empty — needs keys of their own.
 *
 * A stub `sql` answers the two reads credentials.ts makes: the scope owner's
 * email, and the scope's own saved keys (none here).
 */
function stubSql(ownerEmail: string | null): Sql {
  return ((strings: TemplateStringsArray) => {
    const q = strings.join("?");
    if (q.includes("FROM users")) return Promise.resolve(ownerEmail === null ? [] : [{ email: ownerEmail }]);
    if (q.includes("FROM plaid_credentials")) return Promise.resolve([]);
    throw new Error(`unexpected query: ${q}`);
  }) as unknown as Sql;
}

const SCOPE = "00000000-0000-4000-8000-000000000001";
const saved = { ...process.env };

function setEnv(vars: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

afterEach(() => {
  process.env = { ...saved };
});

describe("deployment Plaid keys", () => {
  it("serve an allowed owner (case and spaces ignored)", async () => {
    setEnv({ PLAID_CLIENT_ID: "client", PLAID_SECRET: "secret", PLAID_ALLOWED_EMAILS: " Owner@Example.com , other@example.com" });
    expect(await deploymentAllowed(stubSql("owner@example.com"), SCOPE)).toBe(true);
    const creds = await credentialsForNew(stubSql("owner@example.com"), SCOPE);
    expect(creds).toMatchObject({ clientId: "client", source: "deployment", env: "production" });
  });

  it("refuse everyone else", async () => {
    setEnv({ PLAID_CLIENT_ID: "client", PLAID_SECRET: "secret", PLAID_ALLOWED_EMAILS: "owner@example.com" });
    expect(await deploymentAllowed(stubSql("stranger@example.com"), SCOPE)).toBe(false);
    expect(await credentialsForNew(stubSql("stranger@example.com"), SCOPE)).toBeNull();
  });

  it("refuse everyone when the allow-list is empty or unset (fail closed)", async () => {
    setEnv({ PLAID_CLIENT_ID: "client", PLAID_SECRET: "secret", PLAID_ALLOWED_EMAILS: "" });
    expect(await deploymentAllowed(stubSql("owner@example.com"), SCOPE)).toBe(false);
    setEnv({ PLAID_ALLOWED_EMAILS: undefined });
    expect(await deploymentAllowed(stubSql("owner@example.com"), SCOPE)).toBe(false);
  });

  it("are never offered when this deployment has none", async () => {
    setEnv({ PLAID_CLIENT_ID: undefined, PLAID_SECRET: undefined, PLAID_ALLOWED_EMAILS: "owner@example.com" });
    expect(await credentialsForNew(stubSql("owner@example.com"), SCOPE)).toBeNull();
  });

  it("stop syncing a connection once its owner is off the list, but can still disconnect it", async () => {
    setEnv({ PLAID_CLIENT_ID: "client", PLAID_SECRET: "secret", PLAID_ALLOWED_EMAILS: "someone-else@example.com" });
    expect(await credentialsForItem(stubSql("owner@example.com"), SCOPE, false)).toBeNull();
    expect(await credentialsForItem(stubSql("owner@example.com"), SCOPE, false, { forRemoval: true })).toMatchObject({
      source: "deployment",
    });
  });
});
