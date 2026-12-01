import { NextResponse, type NextRequest } from "next/server";
import { db, googleAccounts } from "@/lib/db";
import { syncUser } from "@/lib/google/sync";

export const maxDuration = 300;

// Two-way Google Calendar sync for every connected user, so edits made in Google reach the app
// even when it isn't open. Call every 10–30 minutes, authorised like /api/cron/reminders.
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  const provided =
    req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? req.nextUrl.searchParams.get("secret");
  if (!secret || provided !== secret) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const accounts = await db.select({ userId: googleAccounts.userId }).from(googleAccounts);
  let ok = 0;
  let failed = 0;
  for (const { userId } of accounts) {
    const res = await syncUser(userId);
    if (res.ok) ok++;
    else failed++;
  }
  return NextResponse.json({ ok: true, synced: ok, failed });
}
