import type { Metadata, Viewport } from "next";
import "./globals.css";
import { auth } from "@/auth";
import Providers from "@/components/Providers";
import { isDemo } from "@/lib/demo";
import { localDate } from "@/lib/email/occurredAt";

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: "cover",
};

export const metadata: Metadata = {
  title: "Stash",
  description: "Track expenses, budget, and net worth",
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: "Stash",
  },
  icons: {
    icon: { url: "/favicon.svg", type: "image/svg+xml" },
    apple: "/icons/apple-touch-icon.png",
  },
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // Resolving the session here and seeding SessionProvider with it means
  // useSession() is populated on the very first client render — no extra
  // /api/auth/session round trip, and cache readers can key by user id
  // synchronously instead of waiting a tick and flashing empty.
  const session = await auth();
  // Never the server's own month: it runs on UTC, already January on the
  // evening of December 31.
  const initialMonth = localDate(new Date().toISOString(), session?.user?.timezone ?? "America/Denver").slice(0, 7);

  return (
    <html lang="en">
      <body className="min-h-screen bg-charcoal">
        <Providers session={session} initialMonth={initialMonth}>{children}</Providers>
        {/* The demo deployment only (lib/demo.ts): say so on every page. */}
        {isDemo() && (
          <div className="fixed bottom-20 right-3 lg:bottom-3 z-50 pointer-events-none rounded-full border border-[#50C878]/40 bg-[#1A1A1A]/90 px-3 py-1 text-[11px] text-[#50C878] shadow">
            Demo · made-up data
          </div>
        )}
      </body>
    </html>
  );
}
