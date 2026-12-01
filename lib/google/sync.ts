import "server-only";
import { and, eq, inArray, or } from "drizzle-orm";
import { after } from "next/server";
import {
  GOOGLE_EVENT_COLORS,
  REMINDER_MINUTES,
  TASK_MINUTES,
  moveTaskFields,
  taskPlacement,
  type GoogleCalendarInfo,
  type GoogleItem,
  type Placement,
} from "../calendar";
import { addDays, localParts, zonedTimeToUtc } from "../dates";
import { db, googleAccounts, googleSyncItems, reminders, tasks, users, type GoogleAccount, type Reminder, type Task } from "../db";
import { shiftLocal, type Kind } from "../reminder-schedule";
import {
  CALENDAR_NAME,
  GoogleApiError,
  gapi,
  getAccount,
  type GCalendar,
  type GDate,
  type GEvent,
} from "./client";
import { sha1 } from "./crypto";

// Two-way sync between the app and the user's "Personal Tracker" Google calendar.
//
// Push: every dated task and every reminder becomes one event with a deterministic id
// ("ptt…"/"ptr…" + the row's uuid). google_sync_items stores a hash of what was last sent, so only
// rows that changed are written, and events whose rows are gone are deleted.
// Pull: incremental changes to that calendar (via a sync token) are applied back to the rows:
// title, date/time, notes, location, repeat, and deletions. Our own writes are recognised by etag.

// ---- Event ids ----------------------------------------------------------------------------------

type Ref = { type: "task" | "reminder"; id: string };
const PREFIX = { task: "ptt", reminder: "ptr" } as const;

export const eventIdFor = (r: Ref) => PREFIX[r.type] + r.id.replace(/-/g, "");

export function parseEventId(eventId: string): Ref | null {
  const m = /^pt([tr])([0-9a-f]{32})$/.exec(eventId);
  if (!m) return null;
  const h = m[2];
  const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  return { type: m[1] === "t" ? "task" : "reminder", id };
}

// ---- Rows → events ------------------------------------------------------------------------------

const DONE_MARK = "✓ ";
const PRIORITY_COLOR: Record<number, string | undefined> = { 1: "7", 2: "5", 3: "11" };
const KIND_COLOR: Record<Kind, string> = {
  birthday: "4",
  anniversary: "11",
  event: "3",
  meeting: "9",
  bill: "5",
  other: "8",
};
/** All-day reminders alert at 09:00 local; Google all-day popups count back from midnight. */
const ALL_DAY_ALERT_OFFSET = 9 * 60;
const MAX_POPUP = 40320;

function times(p: Placement, minutes: number, timezone: string): { start: GDate; end: GDate } {
  if (!p.time) return { start: { date: p.date }, end: { date: addDays(p.date, 1) } };
  const [ed, et] = shiftLocal(p.date, p.time, minutes).split(" ");
  return {
    start: { dateTime: `${p.date}T${p.time}:00`, timeZone: timezone },
    end: { dateTime: `${ed}T${et}:00`, timeZone: timezone },
  };
}

export function taskEvent(t: Task, timezone: string): GEvent | null {
  const place = taskPlacement(t, timezone);
  if (!place) return null;
  const done = Boolean(t.completedAt);
  return {
    id: eventIdFor({ type: "task", id: t.id }),
    status: "confirmed",
    summary: (done ? DONE_MARK : "") + t.title,
    description: t.notes || undefined,
    colorId: PRIORITY_COLOR[t.priority],
    ...times(place, TASK_MINUTES, timezone),
    reminders: { useDefault: false, overrides: place.time && !done ? [{ method: "popup", minutes: 0 }] : [] },
    transparency: "transparent",
    extendedProperties: { private: { pt: "task", ptId: t.id } },
  } as GEvent;
}

export function rrule(r: Pick<Reminder, "date" | "repeat">): string | null {
  const day = Number(r.date.slice(8));
  const month = Number(r.date.slice(5, 7));
  // The app clamps the 29th–31st to a short month's last day; BYSETPOS=-1 does the same in RRULE.
  const upTo = (d: number) => Array.from({ length: d - 27 }, (_, i) => 28 + i).join(",");
  switch (r.repeat) {
    case "daily":
      return "RRULE:FREQ=DAILY";
    case "weekly":
      return "RRULE:FREQ=WEEKLY";
    case "monthly":
      return day > 28 ? `RRULE:FREQ=MONTHLY;BYMONTHDAY=${upTo(day)};BYSETPOS=-1` : "RRULE:FREQ=MONTHLY";
    case "yearly":
      return month === 2 && day === 29 ? "RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=28,29;BYSETPOS=-1" : "RRULE:FREQ=YEARLY";
    default:
      return null;
  }
}

export function reminderEvent(r: Reminder, timezone: string): GEvent {
  const rule = rrule(r);
  let popup: number | null = null;
  if (r.alertMinutes !== null) popup = r.time ? r.alertMinutes : r.alertMinutes - ALL_DAY_ALERT_OFFSET;
  return {
    id: eventIdFor({ type: "reminder", id: r.id }),
    status: "confirmed",
    summary: r.title,
    description: r.notes || undefined,
    location: r.location || undefined,
    colorId: KIND_COLOR[r.kind as Kind] ?? "8",
    ...times({ date: r.date, time: r.time }, REMINDER_MINUTES, timezone),
    recurrence: rule ? [rule] : undefined,
    reminders: {
      useDefault: false,
      overrides: popup !== null && popup >= 0 ? [{ method: "popup", minutes: Math.min(popup, MAX_POPUP) }] : [],
    },
    transparency: r.time ? "opaque" : "transparent",
    extendedProperties: { private: { pt: "reminder", ptId: r.id } },
  } as GEvent;
}

const hashOf = (e: GEvent) => sha1(JSON.stringify(e));

// ---- Events → rows ------------------------------------------------------------------------------

/** Where a Google event starts, in the user's timezone. */
function eventPlacement(e: GEvent, timezone: string): Placement | null {
  if (e.start?.date) return { date: e.start.date, time: null };
  if (e.start?.dateTime) {
    const p = localParts(new Date(e.start.dateTime), timezone);
    return { date: p.day, time: p.time };
  }
  return null;
}

function repeatFrom(e: GEvent): string {
  const rule = e.recurrence?.find((l) => l.startsWith("RRULE:"));
  const freq = rule && /FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)/.exec(rule)?.[1];
  return freq ? freq.toLowerCase() : "none";
}

// ---- Calendar setup -----------------------------------------------------------------------------

async function userTimezone(userId: string) {
  const [u] = await db.select({ timezone: users.timezone }).from(users).where(eq(users.id, userId)).limit(1);
  return u?.timezone ?? "UTC";
}

/** Make sure the app's calendar exists (reusing one from an earlier connection), and return its id. */
export async function ensureCalendar(account: GoogleAccount, timezone: string, recheck = false): Promise<string> {
  if (account.calendarId && !recheck) return account.calendarId;
  if (account.calendarId) {
    try {
      await gapi(account, `/calendars/${encodeURIComponent(account.calendarId)}`);
      return account.calendarId;
    } catch (e) {
      if (!(e instanceof GoogleApiError && (e.status === 404 || e.status === 403))) throw e;
    }
  }
  const list = await gapi<{ items?: GCalendar[] }>(account, "/users/me/calendarList", { query: { minAccessRole: "owner" } });
  let id = list.items?.find((c) => c.summary === CALENDAR_NAME)?.id;
  if (!id) {
    const created = await gapi<GCalendar>(account, "/calendars", {
      method: "POST",
      body: {
        summary: CALENDAR_NAME,
        description: "Tasks and reminders from your Personal Tracker app. Edits here sync back to the app.",
        timeZone: timezone,
      },
    });
    id = created.id;
  }
  // A different calendar: forget what was synced to the old one.
  await db.delete(googleSyncItems).where(eq(googleSyncItems.userId, account.userId));
  await db.update(googleAccounts).set({ calendarId: id, syncToken: null }).where(eq(googleAccounts.userId, account.userId));
  account.calendarId = id;
  account.syncToken = null;
  return id;
}

// ---- Push ---------------------------------------------------------------------------------------

async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>) {
  let i = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  });
  await Promise.all(workers);
}

async function upsertEvent(account: GoogleAccount, calendarId: string, body: GEvent): Promise<GEvent> {
  const base = `/calendars/${encodeURIComponent(calendarId)}/events`;
  try {
    return await gapi<GEvent>(account, `${base}/${body.id}`, { method: "PUT", body });
  } catch (e) {
    if (!(e instanceof GoogleApiError && e.status === 404)) throw e;
  }
  try {
    return await gapi<GEvent>(account, base, { method: "POST", body });
  } catch (e) {
    // The id exists after all (e.g. deleted in Google but still reserved): update it back to life.
    if (e instanceof GoogleApiError && e.status === 409) return gapi<GEvent>(account, `${base}/${body.id}`, { method: "PUT", body });
    throw e;
  }
}

async function deleteEvent(account: GoogleAccount, calendarId: string, eventId: string) {
  try {
    await gapi(account, `/calendars/${encodeURIComponent(calendarId)}/events/${eventId}`, { method: "DELETE" });
  } catch (e) {
    if (!(e instanceof GoogleApiError && (e.status === 404 || e.status === 410))) throw e;
  }
}

async function saveSyncItem(userId: string, eventId: string, hash: string, etag: string | null) {
  await db
    .insert(googleSyncItems)
    .values({ userId, eventId, hash, etag })
    .onConflictDoUpdate({
      target: [googleSyncItems.userId, googleSyncItems.eventId],
      set: { hash, etag, updatedAt: new Date() },
    });
}

/** Write changed tasks/reminders to Google and delete events whose rows are gone or undated. */
async function push(account: GoogleAccount, timezone: string) {
  const userId = account.userId;
  let calendarId = await ensureCalendar(account, timezone);
  const [taskRows, reminderRows, synced] = await db.batch([
    db.select().from(tasks).where(eq(tasks.userId, userId)),
    db.select().from(reminders).where(eq(reminders.userId, userId)),
    db.select().from(googleSyncItems).where(eq(googleSyncItems.userId, userId)),
  ]);

  const desired = new Map<string, { body: GEvent; hash: string }>();
  for (const t of taskRows) {
    const body = taskEvent(t, timezone);
    if (body) desired.set(body.id, { body, hash: hashOf(body) });
  }
  for (const r of reminderRows) {
    const body = reminderEvent(r, timezone);
    desired.set(body.id, { body, hash: hashOf(body) });
  }
  const prev = new Map(synced.map((s) => [s.eventId, s]));
  const writes = [...desired.values()].filter((d) => prev.get(d.body.id)?.hash !== d.hash);
  const deletes = [...prev.keys()].filter((id) => !desired.has(id));

  let wrote = 0;
  const write = async (d: { body: GEvent; hash: string }) => {
    const ev = await upsertEvent(account, calendarId, d.body);
    await saveSyncItem(userId, d.body.id, d.hash, ev.etag ?? null);
    wrote++;
  };
  try {
    await pool(writes, 4, write);
  } catch (e) {
    // The calendar itself was deleted in Google: recreate it and send everything again.
    if (!(e instanceof GoogleApiError && e.status === 404)) throw e;
    calendarId = await ensureCalendar(account, timezone, true);
    await pool([...desired.values()], 4, write);
    return { wrote, deleted: 0 };
  }
  await pool(deletes, 4, async (id) => {
    await deleteEvent(account, calendarId, id);
    await db.delete(googleSyncItems).where(and(eq(googleSyncItems.userId, userId), eq(googleSyncItems.eventId, id)));
  });
  return { wrote, deleted: deletes.length };
}

// ---- Pull ---------------------------------------------------------------------------------------

async function listChanges(account: GoogleAccount, calendarId: string) {
  const events: GEvent[] = [];
  let pageToken: string | undefined;
  const full = !account.syncToken;
  for (;;) {
    const page = await gapi<{ items?: GEvent[]; nextPageToken?: string; nextSyncToken?: string }>(
      account,
      `/calendars/${encodeURIComponent(calendarId)}/events`,
      { query: { syncToken: account.syncToken ?? undefined, pageToken, maxResults: "250" } },
    );
    events.push(...(page.items ?? []));
    if (page.nextPageToken) pageToken = page.nextPageToken;
    else return { events, nextSyncToken: page.nextSyncToken ?? null, full };
  }
}

/** Apply edits and deletions made in Google to the app's rows. Returns how many rows changed. */
async function pull(account: GoogleAccount, timezone: string): Promise<number> {
  const userId = account.userId;
  const calendarId = await ensureCalendar(account, timezone);
  let changes: Awaited<ReturnType<typeof listChanges>>;
  try {
    changes = await listChanges(account, calendarId);
  } catch (e) {
    if (!(e instanceof GoogleApiError && e.status === 410)) throw e;
    account.syncToken = null; // token expired: list everything again
    changes = await listChanges(account, calendarId);
  }

  const ours = changes.events
    .filter((e) => !e.recurringEventId) // edits to a single occurrence can't be represented
    .map((e) => ({ e, ref: parseEventId(e.id) }))
    .filter((x): x is { e: GEvent; ref: Ref } => x.ref !== null);

  let changed = 0;
  if (ours.length) {
    const taskIds = ours.filter((x) => x.ref.type === "task").map((x) => x.ref.id);
    const reminderIds = ours.filter((x) => x.ref.type === "reminder").map((x) => x.ref.id);
    const [synced, taskRows, reminderRows] = await db.batch([
      db
        .select()
        .from(googleSyncItems)
        .where(and(eq(googleSyncItems.userId, userId), inArray(googleSyncItems.eventId, ours.map((x) => x.e.id)))),
      db.select().from(tasks).where(and(eq(tasks.userId, userId), inArray(tasks.id, taskIds.length ? taskIds : [ZERO]))),
      db
        .select()
        .from(reminders)
        .where(and(eq(reminders.userId, userId), inArray(reminders.id, reminderIds.length ? reminderIds : [ZERO]))),
    ]);
    const syncedById = new Map(synced.map((s) => [s.eventId, s]));
    const taskById = new Map(taskRows.map((t) => [t.id, t]));
    const reminderById = new Map(reminderRows.map((r) => [r.id, r]));
    const orphans: string[] = [];

    for (const { e, ref } of ours) {
      const row = syncedById.get(e.id);
      const cancelled = e.status === "cancelled";
      if (!row) {
        // Left over from an earlier connection. Push updates the ones still wanted; remove the rest.
        const t = ref.type === "task" ? taskById.get(ref.id) : undefined;
        const wanted = ref.type === "task" ? Boolean(t && taskPlacement(t, timezone)) : reminderById.has(ref.id);
        if (changes.full && !cancelled && !wanted) orphans.push(e.id);
        continue;
      }
      if (row.etag && row.etag === e.etag) continue; // our own write
      const dropSync = () =>
        db.delete(googleSyncItems).where(and(eq(googleSyncItems.userId, userId), eq(googleSyncItems.eventId, e.id)));

      if (ref.type === "task") {
        const t = taskById.get(ref.id);
        if (!t) {
          await dropSync();
          continue;
        }
        if (cancelled) {
          await db.delete(tasks).where(and(eq(tasks.userId, userId), or(eq(tasks.id, t.id), eq(tasks.parentId, t.id))));
          await dropSync();
          changed++;
          continue;
        }
        const place = eventPlacement(e, timezone);
        const title = e.summary?.replace(/^✓\s*/, "").trim() || t.title;
        const next: Task = { ...t, title, notes: e.description?.trim() || null };
        const before = taskPlacement(t, timezone);
        if (place && (place.date !== before?.date || place.time !== before?.time)) {
          Object.assign(next, moveTaskFields(t, place, timezone), { reminderSent: false });
        }
        if (next.title !== t.title || next.notes !== t.notes || next.dueDate !== t.dueDate || +(next.reminderAt ?? 0) !== +(t.reminderAt ?? 0)) {
          await db
            .update(tasks)
            .set({ title: next.title, notes: next.notes, dueDate: next.dueDate, reminderAt: next.reminderAt, reminderSent: next.reminderSent })
            .where(eq(tasks.id, t.id));
          changed++;
        }
        const body = taskEvent(next, timezone);
        if (body) await saveSyncItem(userId, e.id, hashOf(body), e.etag ?? null);
      } else {
        const r = reminderById.get(ref.id);
        if (!r) {
          await dropSync();
          continue;
        }
        if (cancelled) {
          await db.delete(reminders).where(eq(reminders.id, r.id));
          await dropSync();
          changed++;
          continue;
        }
        const place = eventPlacement(e, timezone);
        const next: Reminder = {
          ...r,
          title: e.summary?.trim() || r.title,
          notes: e.description?.trim() || null,
          location: e.location?.trim() || null,
          repeat: repeatFrom(e),
          ...(place ? { date: place.date, time: place.time } : {}),
        };
        const rescheduled = next.date !== r.date || next.time !== r.time || next.repeat !== r.repeat;
        if (rescheduled || next.title !== r.title || next.notes !== r.notes || next.location !== r.location) {
          await db
            .update(reminders)
            .set({
              title: next.title,
              notes: next.notes,
              location: next.location,
              date: next.date,
              time: next.time,
              repeat: next.repeat,
              ...(rescheduled ? { lastAlertedFor: null } : {}),
            })
            .where(eq(reminders.id, r.id));
          changed++;
        }
        await saveSyncItem(userId, e.id, hashOf(reminderEvent(next, timezone)), e.etag ?? null);
      }
    }
    await pool(orphans, 4, (id) => deleteEvent(account, calendarId, id));
  }

  await db.update(googleAccounts).set({ syncToken: changes.nextSyncToken }).where(eq(googleAccounts.userId, userId));
  account.syncToken = changes.nextSyncToken;
  return changed;
}

const ZERO = "00000000-0000-0000-0000-000000000000";

// ---- Entry points -------------------------------------------------------------------------------

export type SyncResult = { ok: true; pulled: number; pushed: number; deleted: number } | { ok: false; error: string };

async function recordError(userId: string, e: unknown): Promise<SyncResult> {
  const error = e instanceof Error ? e.message : "Google sync failed";
  console.error("[google-sync]", userId, error);
  await db.update(googleAccounts).set({ lastError: error }).where(eq(googleAccounts.userId, userId));
  return { ok: false, error };
}

/** Full two-way sync: pull Google edits first (so they aren't overwritten), then push app changes. */
export async function syncUser(userId: string): Promise<SyncResult> {
  const account = await getAccount(userId);
  if (!account) return { ok: false, error: "Google Calendar isn't connected" };
  try {
    const timezone = await userTimezone(userId);
    const pulled = await pull(account, timezone);
    const { wrote, deleted } = await push(account, timezone);
    await db.update(googleAccounts).set({ lastSyncedAt: new Date(), lastError: null }).where(eq(googleAccounts.userId, userId));
    return { ok: true, pulled, pushed: wrote, deleted };
  } catch (e) {
    return recordError(userId, e);
  }
}

/** After a task/reminder mutation: push the change to Google once the response has been sent. */
export function queueGoogleSync(userId: string) {
  after(async () => {
    const account = await getAccount(userId);
    if (!account) return;
    try {
      await push(account, await userTimezone(userId));
      await db.update(googleAccounts).set({ lastError: null }).where(eq(googleAccounts.userId, userId));
    } catch (e) {
      await recordError(userId, e);
    }
  });
}

// ---- Reading the user's other calendars ---------------------------------------------------------

/** Events from the user's other Google calendars between two days (inclusive), in their timezone. */
export async function listGoogleItems(
  account: GoogleAccount,
  timezone: string,
  from: string,
  to: string,
): Promise<{ calendars: GoogleCalendarInfo[]; items: GoogleItem[] }> {
  const list = await gapi<{ items?: GCalendar[] }>(account, "/users/me/calendarList");
  const hidden = new Set(account.hiddenCalendars);
  const cals = (list.items ?? []).filter((c) => c.id !== account.calendarId && !c.hidden);
  const calendars: GoogleCalendarInfo[] = cals
    .map((c) => ({
      id: c.id,
      name: c.summaryOverride || c.summary,
      color: c.backgroundColor ?? "#4285f4",
      primary: Boolean(c.primary),
      hidden: hidden.has(c.id),
    }))
    .sort((a, b) => Number(b.primary) - Number(a.primary) || a.name.localeCompare(b.name));

  const timeMin = zonedTimeToUtc(from, "00:00", timezone).toISOString();
  const timeMax = zonedTimeToUtc(addDays(to, 1), "00:00", timezone).toISOString();
  const items: GoogleItem[] = [];
  await pool(
    calendars.filter((c) => !c.hidden),
    4,
    async (cal) => {
      let res: { items?: GEvent[] };
      try {
        res = await gapi(account, `/calendars/${encodeURIComponent(cal.id)}/events`, {
          query: { singleEvents: "true", orderBy: "startTime", timeMin, timeMax, maxResults: "2500" },
        });
      } catch (e) {
        console.warn("[google] couldn't read calendar", e instanceof Error ? e.message : e);
        return;
      }
      for (const e of res.items ?? []) {
        if (e.status === "cancelled" || !e.start || !e.end) continue;
        const item = toItem(e, cal, timezone);
        if (item && item.endDate >= from && item.date <= to) items.push(item);
      }
    },
  );
  return { calendars, items };
}

function toItem(e: GEvent, cal: GoogleCalendarInfo, timezone: string): GoogleItem | null {
  const base = {
    id: e.id,
    calendarId: cal.id,
    title: e.summary || "(No title)",
    color: (e.colorId && GOOGLE_EVENT_COLORS[e.colorId]) || cal.color,
    location: e.location ?? null,
    description: e.description ?? null,
    link: e.htmlLink ?? null,
  };
  if (e.start!.date) {
    const end = e.end!.date ? addDays(e.end!.date, -1) : e.start!.date;
    return { ...base, date: e.start!.date, endDate: end < e.start!.date ? e.start!.date : end, start: null, end: null };
  }
  if (!e.start!.dateTime || !e.end!.dateTime) return null;
  const s = localParts(new Date(e.start!.dateTime), timezone);
  const en = localParts(new Date(e.end!.dateTime), timezone);
  // An event ending exactly at midnight ends on the previous day.
  let endDate = en.day;
  let end = en.time;
  if (end === "00:00" && endDate > s.day) {
    endDate = addDays(endDate, -1);
    end = "24:00";
  }
  return { ...base, date: s.day, endDate, start: s.time, end };
}
