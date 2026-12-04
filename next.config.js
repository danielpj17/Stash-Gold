const withPWA = require("@ducanh2912/next-pwa").default({
  dest: "public",
  cacheOnFrontEndNav: true,
  reloadOnOnline: true,
  disable: process.env.NODE_ENV === "development",
  workboxOptions: {
    // The default runtime caching includes a NetworkFirst "apis" route matching
    // everything under /api/ except /api/auth/callback. In a multi-user app that
    // is a leak: on a flaky network the SW serves one user's cached /api/budget
    // (or /api/auth/session) into another user's session on a shared device.
    // Losing offline API responses is the right trade — a stale balance is a
    // bug, a stale identity is a security bug.
    runtimeCaching: [],
    navigateFallbackDenylist: [/^\/api\//],
  },
});

/**
 * Security headers on every response, API routes and static files included.
 * Vercel already adds HSTS and redirects http to https, so neither is set
 * here, and leaving HSTS out keeps `next dev` on plain http://localhost
 * working.
 *
 * - Framing is refused both ways (old browsers read X-Frame-Options, current
 *   ones read frame-ancestors), so no other site can overlay Stash and trick
 *   a click (clickjacking). This doesn't affect frames Stash itself opens,
 *   such as Plaid Link.
 * - The CSP is deliberately ONLY `frame-ancestors`. A script policy needs
 *   nonces for Next's inline scripts, and Plaid Link needs cdn.plaid.com in
 *   script-src/frame-src plus *.plaid.com in connect-src. That's its own change.
 * - Referrer-Policy: a link out of /invite/<token> sends only the origin.
 * - Permissions-Policy turns off hardware Stash never asks for. Clipboard
 *   stays allowed (token copy buttons). Notifications aren't governed by it.
 * - No Cross-Origin-Opener-Policy: Plaid Link can open the bank's sign-in in
 *   a popup that has to talk back to this page.
 */
const securityHeaders = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), usb=(), payment=(), browsing-topics=()",
  },
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Don't advertise the framework in every response.
  poweredByHeader: false,
  // `npm run dev:demo` builds into its own folder so it can run beside the
  // real dev server (scripts/dev-demo.mjs). Unset everywhere else.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  // Stash never uses next/image, so the /_next/image optimizer has no job.
  // Turned off it answers 404 (and Vercel provisions no optimizer), which
  // takes the image-optimizer advisories open on Next 14 off the table:
  // RCE via crafted SVG/AVIF, disk-cache growth, DoS. Using next/image later
  // means removing this line.
  images: { unoptimized: true },
  // This folder is the project root. Without it, Next 15 picks the folder of
  // any package-lock.json further up the disk (one exists in the home dir on
  // the dev machine) and traces server files relative to that.
  outputFileTracingRoot: __dirname,
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

module.exports = withPWA(nextConfig);
