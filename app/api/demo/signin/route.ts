import { randomBytes } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getSql } from "@/lib/db";
import { DEMO_EMAIL, isDemo } from "@/lib/demo";
import { errorMessage } from "@/lib/logError";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** A demo visit lasts a day; the seed script's reset signs everyone out anyway. */
const DEMO_SESSION_MS = 24 * 60 * 60 * 1000;

/**
 * "Try the demo": signs the visitor in as the one demo person, with no email.
 *
 * Only on the demo deployment (NEXT_PUBLIC_STASH_DEMO=1); anywhere else it is a
 * 404, so it can never sign someone into a real Stash. It writes the same
 * `sessions` row and cookie Auth.js would after a magic link — database
 * sessions are just that row, so every route's requireUser() accepts it with
 * no other change. The cookie name follows Auth.js: `__Secure-` over https.
 *
 * Every visitor shares one demo person and sees one another's edits until the
 * next `npm run demo:seed`.
 */
export async function POST(req: NextRequest) {
  if (!isDemo()) return NextResponse.json({ error: "Not found" }, { status: 404 });

  try {
    const sql = getSql();
    const users = (await sql`SELECT id FROM users WHERE email = ${DEMO_EMAIL}`) as Array<{ id: string }>;
    const userId = users[0]?.id;
    if (!userId) {
      return NextResponse.redirect(new URL("/signin?error=DemoNotSeeded", req.url), 303);
    }

    const token = randomBytes(32).toString("hex");
    const expires = new Date(Date.now() + DEMO_SESSION_MS);
    await sql`
      INSERT INTO sessions ("userId", expires, "sessionToken")
      VALUES (${userId}::uuid, ${expires.toISOString()}, ${token})
    `;

    const secure = req.nextUrl.protocol === "https:";
    const res = NextResponse.redirect(new URL("/", req.url), 303);
    res.cookies.set({
      name: secure ? "__Secure-authjs.session-token" : "authjs.session-token",
      value: token,
      httpOnly: true,
      sameSite: "lax",
      secure,
      path: "/",
      expires,
    });
    return res;
  } catch (err) {
    console.error("demo sign-in failed:", errorMessage(err));
    return NextResponse.redirect(new URL("/signin?error=DemoFailed", req.url), 303);
  }
}
