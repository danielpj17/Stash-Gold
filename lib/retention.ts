import type { Sql } from "@/lib/db";

/**
 * How long Stash keeps a bank email's raw bodies (`email_events.raw_text` /
 * `raw_html`), counted from when Stash stored it. After that the event keeps
 * everything it was turned into: parsed fields, decision, status, and the
 * `body_sha256` that duplicate detection compares. Only the email itself is
 * gone. The same rule covers a bank-feed line's stored transaction.
 *
 * The cost is that Re-read, `npm run email:reparse` and `email:export` can't
 * reach anything older than this. Each of them skips purged events rather than
 * re-parsing an empty body into `unparsed`.
 */
export const RAW_EMAIL_RETENTION_DAYS = 90;

/**
 * True once `runRetention` has cleared an event's bodies. It can't be a fresh
 * email: ingest refuses one with neither body (`validateEmailPayload`), and a
 * bank-feed line always stores its transaction in `raw_text`.
 */
export function bodiesPurged(ev: { raw_text: string | null; raw_html: string | null }): boolean {
  return ev.raw_text === null && ev.raw_html === null;
}

/**
 * Data minimization for one data scope, run from the poller's heartbeat. There
 * is no cron, and this keeps the heartbeat's rule that no query crosses scopes.
 *
 * 1. Clears raw bodies past the retention window. `received` is skipped
 *    because it's the only non-terminal status: that event still has to be
 *    processed, and a bank-feed line waiting for an account pick is one.
 * 2. Deletes this household's expired sessions and sign-in tokens. Neither can
 *    be used once expired. Auth.js removes an expired session only when its
 *    cookie comes back, so an abandoned device's row would otherwise stay
 *    forever. The auth tables have no `user_id`, so they're scoped through
 *    `users`, the same way `identityFromBearer` resolves a scope.
 *
 * One round trip, and idempotent: a second run in the same minute matches
 * nothing.
 */
export async function runRetention(sql: Sql, userId: string): Promise<void> {
  await sql.transaction([
    sql`
      UPDATE email_events
         SET raw_text = NULL, raw_html = NULL
       WHERE user_id = ${userId}::uuid
         AND status <> 'received'
         AND created_at < now() - ${RAW_EMAIL_RETENTION_DAYS}::int * interval '1 day'
         AND (raw_text IS NOT NULL OR raw_html IS NOT NULL)
    `,
    sql`
      DELETE FROM sessions s
       USING users u
       WHERE s."userId" = u.id
         AND COALESCE(u.data_owner_id, u.id) = ${userId}::uuid
         AND s.expires < now()
    `,
    sql`
      DELETE FROM verification_token v
       USING users u
       WHERE v.identifier = u.email
         AND COALESCE(u.data_owner_id, u.id) = ${userId}::uuid
         AND v.expires < now()
    `,
  ]);
}
