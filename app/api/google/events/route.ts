import { eq } from "drizzle-orm";
import { NextResponse, type NextRequest } from "next/server";
import { getSession } from "@/lib/auth";
import { diffDays } from "@/lib/dates";
import { db, users } from "@/lib/db";
import { getAccount } from "@/lib/google/client";
import { listGoogleItems } from "@/lib/google/sync";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** GET ?from=YYYY-MM-DD&to=YYYY-MM-DD → events from the user's other Google calendars. */
export async function GET(req: NextRequest) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const from = req.nextUrl.searchParams.get("from") ?? "";
  const to = req.nextUrl.searchParams.get("to") ?? "";
  if (!DAY.test(from) || !DAY.test(to) || to < from || diffDays(to, from) > 400) {
    return NextResponse.json({ error: "Bad range" }, { status: 400 });
  }
  const account = await getAccount(session.sub);
  if (!account) return NextResponse.json({ connected: false, calendars: [], items: [] });
  const [u] = await db.select({ timezone: users.timezone }).from(users).where(eq(users.id, session.sub)).limit(1);
  try {
    const data = await listGoogleItems(account, u?.timezone ?? "UTC", from, to);
    return NextResponse.json({ connected: true, ...data }, { headers: { "cache-control": "private, no-store" } });
  } catch (e) {
    return NextResponse.json(
      { connected: true, calendars: [], items: [], error: e instanceof Error ? e.message : "Couldn't load Google events" },
      { status: 502 },
    );
  }
}
