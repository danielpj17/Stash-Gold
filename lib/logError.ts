/**
 * What a server log may say about a caught error: its message, plus the
 * Postgres SQLSTATE when there is one.
 *
 * Never log the error object itself. A Postgres error carries `detail`, which
 * quotes the offending row ("Key (user_id, name)=(…, Checking) already
 * exists"), and Vercel keeps function logs. This is the same rule the
 * email-sync routes follow, which never log a request body.
 */
export function errorMessage(err: unknown): string {
  if (!(err instanceof Error)) return "unknown error";
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && code ? `${err.message} [${code}]` : err.message;
}
