/**
 * Plaid Link in the browser: Plaid's own sign-in window. CLIENT-side only.
 *
 * The script is Plaid's, loaded on demand from their CDN the first time a
 * person presses Connect — no npm dependency, nothing loaded for anyone else.
 *
 * Some banks (Wells Fargo among them) sign you in on their OWN site and send
 * you back to PLAID_REDIRECT_URI (/plaid/oauth). That page re-opens Link with
 * the same link token, so the token is kept in sessionStorage for the length
 * of the round trip — tagged with the signed-in user's id, so a token started
 * by one person can never finish under another's session in a shared browser.
 */

type PlaidHandler = { open: () => void; exit: (opts?: { force?: boolean }) => void; destroy: () => void };
type PlaidMetadata = { institution?: { name?: string; institution_id?: string } | null };
type PlaidGlobal = {
  create: (config: {
    token: string;
    receivedRedirectUri?: string;
    onSuccess: (publicToken: string, metadata: PlaidMetadata) => void;
    onExit: (err: { error_code?: string; display_message?: string | null } | null, metadata: unknown) => void;
  }) => PlaidHandler;
};

const SCRIPT_SRC = "https://cdn.plaid.com/link/v2/stable/link-initialize.js";
const PENDING_KEY = "stash.plaid.pendingLink";

let loading: Promise<PlaidGlobal> | null = null;

export function loadPlaid(): Promise<PlaidGlobal> {
  const existing = (window as unknown as { Plaid?: PlaidGlobal }).Plaid;
  if (existing) return Promise.resolve(existing);
  if (loading) return loading;
  loading = new Promise<PlaidGlobal>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = SCRIPT_SRC;
    script.async = true;
    script.onload = () => {
      const plaid = (window as unknown as { Plaid?: PlaidGlobal }).Plaid;
      if (plaid) resolve(plaid);
      else reject(new Error("Plaid didn't load"));
    };
    script.onerror = () => {
      loading = null;
      reject(new Error("Couldn't load Plaid. Check your connection or an ad blocker."));
    };
    document.head.appendChild(script);
  });
  return loading;
}

export type PendingLink = { userId: string; linkToken: string; itemId: string | null };

export function savePendingLink(p: PendingLink): void {
  try {
    sessionStorage.setItem(PENDING_KEY, JSON.stringify(p));
  } catch {
    // Private mode: only a bank that signs in on its own site is affected.
  }
}

export function takePendingLink(userId: string): PendingLink | null {
  try {
    const raw = sessionStorage.getItem(PENDING_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as PendingLink;
    return p && p.userId === userId && typeof p.linkToken === "string" ? p : null;
  } catch {
    return null;
  }
}

export function clearPendingLink(): void {
  try {
    sessionStorage.removeItem(PENDING_KEY);
  } catch {
    // nothing to clear
  }
}

/**
 * Open Link. Resolves with the public token on success, or `exited` if the
 * person closed it. A NEW connection exchanges the public token; update mode
 * (signing in again) doesn't need to — the access token stays the same — so
 * its caller just syncs.
 */
export async function openPlaidLink(opts: {
  linkToken: string;
  receivedRedirectUri?: string;
}): Promise<{ publicToken: string } | { exited: true; message: string | null }> {
  const Plaid = await loadPlaid();
  return new Promise((resolve) => {
    const handler = Plaid.create({
      token: opts.linkToken,
      ...(opts.receivedRedirectUri ? { receivedRedirectUri: opts.receivedRedirectUri } : {}),
      onSuccess: (publicToken) => {
        handler.destroy();
        resolve({ publicToken });
      },
      onExit: (err) => {
        handler.destroy();
        resolve({ exited: true, message: err?.display_message ?? (err?.error_code ? `Plaid: ${err.error_code}` : null) });
      },
    });
    handler.open();
  });
}
