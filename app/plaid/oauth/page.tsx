"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import { Loader2 } from "lucide-react";
import DashboardLayout from "@/components/DashboardLayout";
import { clearPendingLink, openPlaidLink, takePendingLink } from "@/lib/plaidLink";

/**
 * Where a bank that signs you in on its OWN site (Wells Fargo, Chase, …)
 * sends you back — PLAID_REDIRECT_URI, registered in the Plaid Dashboard.
 *
 * Plaid's rule: re-open Link with the SAME link token and this page's full
 * URL as `receivedRedirectUri`, and it picks up where the bank left off. The
 * token was kept in sessionStorage by Settings → Bank connections, tagged with
 * the signed-in user, so it only ever finishes under the session that started it.
 */
export default function PlaidOAuthPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const started = useRef(false);
  const [message, setMessage] = useState("Finishing your bank sign-in…");
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const userId = session?.user?.id;
    if (status !== "authenticated" || !userId || started.current) return;
    started.current = true;

    const pending = takePendingLink(userId);
    if (!pending) {
      setFailed(true);
      setMessage(
        "This sign-in can't be finished here — it was started in another tab or browser. Go back to Settings and press Connect a bank again.",
      );
      return;
    }

    void (async () => {
      try {
        const result = await openPlaidLink({ linkToken: pending.linkToken, receivedRedirectUri: window.location.href });
        clearPendingLink();
        if ("exited" in result) {
          setFailed(true);
          setMessage(result.message ?? "Connecting was cancelled.");
          return;
        }
        const res = pending.itemId
          ? await fetch(`/api/plaid/items/${pending.itemId}/sync`, { method: "POST" })
          : await fetch("/api/plaid/exchange", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ publicToken: result.publicToken }),
            });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || "Couldn't finish connecting the bank");
        }
        router.replace("/settings/bank-connections");
      } catch (err) {
        setFailed(true);
        setMessage(err instanceof Error ? err.message : "Couldn't finish connecting the bank");
      }
    })();
  }, [status, session?.user?.id, router]);

  return (
    <DashboardLayout>
      <div className="max-w-2xl mx-auto space-y-4">
        <h1 className="text-xl font-semibold text-white">Bank connection</h1>
        <p className="text-sm text-gray-300 flex items-center gap-2">
          {!failed && <Loader2 className="w-4 h-4 animate-spin" aria-hidden />}
          {message}
        </p>
        {failed && (
          <Link href="/settings/bank-connections" className="text-sm text-[#50C878] hover:brightness-110">
            Back to Settings →
          </Link>
        )}
      </div>
    </DashboardLayout>
  );
}
