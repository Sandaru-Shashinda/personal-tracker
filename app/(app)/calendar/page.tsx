import { and, eq, isNotNull } from "drizzle-orm";
import type { Metadata } from "next";
import { requireUser } from "@/lib/auth";
import { taskPlacement } from "@/lib/calendar";
import { todayInTz } from "@/lib/dates";
import { db, goals, googleAccounts, reminders } from "@/lib/db";
import { googleConfigured } from "@/lib/google/client";
import { getCategories, getTasks } from "@/lib/queries";
import { CalendarView } from "./calendar-view";
import { VIEWS, type TaskEntry, type View } from "./items";

export const metadata: Metadata = { title: "Calendar" };

const FLASH: Record<string, string> = {
  connected: 'Google Calendar connected. Your tasks and reminders are being copied to a "Personal Tracker" calendar in Google.',
  "not-configured": "Google sync isn't configured on this server yet.",
};

export default async function CalendarPage({ searchParams }: PageProps<"/calendar">) {
  const user = await requireUser();
  const sp = await searchParams;
  const today = todayInTz(user.timezone);
  const view = (VIEWS as string[]).includes(String(sp.view)) ? (sp.view as View) : "month";
  const date = typeof sp.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(sp.date) ? sp.date : today;

  const [taskRows, categoryRows, reminderRows, goalRows, accountRows] = await db.batch([
    getTasks(user.id),
    getCategories(user.id),
    db.select().from(reminders).where(eq(reminders.userId, user.id)),
    db
      .select({ id: goals.id, title: goals.title, color: goals.color, targetDate: goals.targetDate, status: goals.status })
      .from(goals)
      .where(and(eq(goals.userId, user.id), isNotNull(goals.targetDate))),
    db
      .select({
        email: googleAccounts.email,
        lastSyncedAt: googleAccounts.lastSyncedAt,
        lastError: googleAccounts.lastError,
      })
      .from(googleAccounts)
      .where(eq(googleAccounts.userId, user.id))
      .limit(1),
  ]);

  const tasks: TaskEntry[] = [];
  for (const task of taskRows) {
    const place = taskPlacement(task, user.timezone);
    if (place) tasks.push({ task, place });
  }
  const account = accountRows[0];
  const status = typeof sp.google === "string" ? sp.google : null;
  const flash =
    status === "error"
      ? { tone: "bad" as const, message: `Couldn't connect Google Calendar: ${typeof sp.message === "string" ? sp.message : "unknown error"}` }
      : status && FLASH[status]
        ? { tone: status === "connected" ? ("good" as const) : ("bad" as const), message: FLASH[status] }
        : null;

  return (
    <CalendarView
      tasks={tasks}
      categories={categoryRows}
      reminders={reminderRows}
      goals={goalRows
        .filter((g) => g.status !== "archived")
        .map((g) => ({ ...g, targetDate: g.targetDate! }))}
      today={today}
      weekStartsOn={user.weekStartsOn}
      timezone={user.timezone}
      initialView={view}
      initialDate={date}
      google={
        account
          ? { email: account.email, lastSyncedAt: account.lastSyncedAt?.toISOString() ?? null, lastError: account.lastError }
          : null
      }
      googleConfigured={googleConfigured()}
      flash={flash}
    />
  );
}
