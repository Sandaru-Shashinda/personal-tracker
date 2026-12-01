"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireUser } from "../auth";
import { moveReminderFields, moveTaskFields } from "../calendar";
import { db, googleAccounts, googleSyncItems, reminders, tasks } from "../db";
import { gapi, getAccount, revoke } from "../google/client";
import { queueGoogleSync, syncUser } from "../google/sync";

type Result = { ok: true } | { ok: false; error: string };

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const placement = z.object({ date: day, time: z.string().regex(/^\d{2}:\d{2}$/).nullable() });

function refresh(userId: string) {
  revalidatePath("/", "layout");
  queueGoogleSync(userId);
}

/** Drag-and-drop a task to another day or time. */
export async function moveTask(id: string, to: z.input<typeof placement>): Promise<Result> {
  const user = await requireUser();
  const p = placement.safeParse(to);
  if (!p.success) return { ok: false, error: "Invalid date" };
  const where = and(eq(tasks.id, id), eq(tasks.userId, user.id));
  const [t] = await db.select().from(tasks).where(where).limit(1);
  if (!t) return { ok: false, error: "Task not found" };
  await db
    .update(tasks)
    .set({ ...moveTaskFields(t, p.data, user.timezone), reminderSent: false })
    .where(where);
  refresh(user.id);
  return { ok: true };
}

/** Drag-and-drop a reminder occurrence. A repeating reminder's whole series moves with it. */
export async function moveReminder(id: string, fromOcc: string, to: z.input<typeof placement>): Promise<Result> {
  const user = await requireUser();
  const p = placement.safeParse(to);
  if (!p.success || !day.safeParse(fromOcc).success) return { ok: false, error: "Invalid date" };
  const where = and(eq(reminders.id, id), eq(reminders.userId, user.id));
  const [r] = await db.select().from(reminders).where(where).limit(1);
  if (!r) return { ok: false, error: "Reminder not found" };
  await db
    .update(reminders)
    .set({ ...moveReminderFields(r, fromOcc, p.data), lastAlertedFor: null })
    .where(where);
  refresh(user.id);
  return { ok: true };
}

// ---- Google Calendar ----------------------------------------------------------------------------

/**
 * Two-way sync with Google now. With `ifOlderThan` (seconds), skips when the last sync was more
 * recent, so the calendar page can call it on every visit cheaply.
 */
export async function syncGoogle(opts: { ifOlderThan?: number } = {}): Promise<
  { ok: true; changed: boolean; skipped?: boolean; pushed?: number; pulled?: number } | { ok: false; error: string }
> {
  const user = await requireUser();
  const account = await getAccount(user.id);
  if (!account) return { ok: false, error: "Google Calendar isn't connected" };
  if (opts.ifOlderThan && account.lastSyncedAt && Date.now() - account.lastSyncedAt.getTime() < opts.ifOlderThan * 1000) {
    return { ok: true, changed: false, skipped: true };
  }
  const res = await syncUser(user.id);
  if (!res.ok) return res;
  // Only re-render when Google edits changed rows here; pushes don't change anything in the app.
  if (res.pulled > 0 || !opts.ifOlderThan) revalidatePath("/", "layout");
  return { ok: true, changed: res.pulled > 0, pushed: res.pushed, pulled: res.pulled };
}

/** Disconnect Google. The "Personal Tracker" calendar stays in Google unless `removeCalendar`. */
export async function disconnectGoogle(removeCalendar: boolean): Promise<Result> {
  const user = await requireUser();
  const account = await getAccount(user.id);
  if (!account) return { ok: true };
  if (removeCalendar && account.calendarId) {
    try {
      await gapi(account, `/calendars/${encodeURIComponent(account.calendarId)}`, { method: "DELETE" });
    } catch (e) {
      console.warn("[google] couldn't delete calendar", e instanceof Error ? e.message : e);
    }
  }
  await revoke(account);
  await db.batch([
    db.delete(googleSyncItems).where(eq(googleSyncItems.userId, user.id)),
    db.delete(googleAccounts).where(eq(googleAccounts.userId, user.id)),
  ]);
  revalidatePath("/", "layout");
  return { ok: true };
}

/** Show or hide one of the user's other Google calendars in the app. */
export async function setGoogleCalendarHidden(calendarId: string, hidden: boolean): Promise<Result> {
  const user = await requireUser();
  const account = await getAccount(user.id);
  if (!account) return { ok: false, error: "Google Calendar isn't connected" };
  const set = new Set(account.hiddenCalendars);
  if (hidden) set.add(calendarId);
  else set.delete(calendarId);
  await db
    .update(googleAccounts)
    .set({ hiddenCalendars: [...set] })
    .where(eq(googleAccounts.userId, user.id));
  return { ok: true };
}
