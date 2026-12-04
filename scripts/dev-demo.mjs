/**
 * `npm run dev:demo` — the app on http://localhost:3100 against the DEMO
 * database, beside (not instead of) the real `npm run dev` on :3000.
 *
 * Next loads `.env.local` by itself, and a variable it finds there is only
 * skipped when the process already has one by that name — even an empty one.
 * So every name in `.env.local` is set to "" here first (no real database
 * URL, Plaid key, Gmail password or Alpaca key reaches the demo), then
 * `.env.demo.local` fills in what the demo needs. Its own build folder
 * (`.next-demo`) keeps the two dev servers from overwriting each other.
 */
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

function readEnvFile(file) {
  const out = {};
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return out;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

const demo = readEnvFile(".env.demo.local");
if (!demo.DATABASE_URL || demo.NEXT_PUBLIC_STASH_DEMO !== "1") {
  console.error("\ndev-demo: .env.demo.local needs DATABASE_URL and NEXT_PUBLIC_STASH_DEMO=1 (see docs/demo.md).\n");
  process.exit(1);
}

const blanked = Object.fromEntries(Object.keys(readEnvFile(".env.local")).map((k) => [k, ""]));
const env = {
  ...process.env,
  ...blanked,
  AUTH_URL: "http://localhost:3100",
  ...demo,
  NEXT_DIST_DIR: ".next-demo",
};

// Next rewrites next-env.d.ts to reference its build folder (.next-demo here).
// Put the committed version back when the demo server stops.
const nextEnvDts = readFileSync("next-env.d.ts", "utf8");

const child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "-H", "localhost", "-p", "3100"], {
  env,
  stdio: "inherit",
});
child.on("exit", (code) => {
  writeFileSync("next-env.d.ts", nextEnvDts);
  process.exit(code ?? 0);
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
