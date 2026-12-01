import { timingSafeEqual } from "node:crypto";
import { NextResponse, after, type NextRequest } from "next/server";
import { getSession } from "@/lib/auth";
import { db, googleAccounts } from "@/lib/db";
import { encrypt } from "@/lib/google/crypto";
import { exchangeCode, googleConfigured } from "@/lib/google/client";
import { syncUser } from "@/lib/google/sync";

const STATE_COOKIE = "pt_google_state";

function back(req: NextRequest, status: string, message?: string) {
  const url = new URL("/calendar", req.url);
  url.searchParams.set("google", status);
  if (message) url.searchParams.set("message", message.slice(0, 200));
  const res = NextResponse.redirect(url);
  res.cookies.delete({ name: STATE_COOKIE, path: "/api/google" });
  return res;
}

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Google redirects here after the user approves (or declines) calendar access. */
export async function GET(req: NextRequest) {
  const session = await getSession();
  if (!session) return NextResponse.redirect(new URL("/login", req.url));
  if (!googleConfigured()) return back(req, "not-configured");

  const sp = req.nextUrl.searchParams;
  const expected = req.cookies.get(STATE_COOKIE)?.value;
  const state = sp.get("state");
  if (!expected || !state || !same(expected, state)) return back(req, "error", "The sign-in link expired. Try again.");
  if (sp.get("error")) return back(req, "error", sp.get("error") === "access_denied" ? "Access was declined." : sp.get("error")!);
  const code = sp.get("code");
  if (!code) return back(req, "error", "Google didn't return an authorisation code.");

  let tokens: Awaited<ReturnType<typeof exchangeCode>>;
  try {
    tokens = await exchangeCode(code, req.nextUrl.origin);
  } catch (e) {
    return back(req, "error", e instanceof Error ? e.message : "Couldn't connect to Google.");
  }

  const values = {
    email: tokens.email,
    refreshToken: encrypt(tokens.refreshToken),
    accessToken: encrypt(tokens.accessToken),
    accessTokenExpiresAt: tokens.expiresAt,
    lastError: null,
  };
  await db
    .insert(googleAccounts)
    .values({ userId: session.sub, ...values })
    .onConflictDoUpdate({ target: googleAccounts.userId, set: values });

  // First sync (creates the calendar and sends everything) runs after the redirect.
  after(() => syncUser(session.sub));
  return back(req, "connected");
}
