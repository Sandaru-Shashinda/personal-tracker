// The calendar's unified item model: tasks, reminder occurrences, goal deadlines and Google events.

import { REMINDER_MINUTES, TASK_MINUTES, toMinutes, type GoogleItem, type Placement } from "@/lib/calendar";
import { addDays, diffDays, parseDay, startOfMonth, startOfWeek } from "@/lib/dates";
import type { Category, Reminder, Task } from "@/lib/db/schema";
import { kindMeta, milestoneLabel, occurrencesBetween } from "@/lib/reminder-schedule";

export type View = "month" | "week" | "day" | "agenda";
export const VIEWS: View[] = ["month", "week", "day", "agenda"];
export type Source = "task" | "reminder" | "goal" | "google";
export type Layers = { task: boolean; reminder: boolean; goal: boolean; done: boolean };

export type GoalLite = { id: string; title: string; color: string; targetDate: string; status: string };
export type TaskEntry = { task: Task; place: Placement };

export type Item = {
  key: string;
  source: Source;
  id: string;
  title: string;
  color: string;
  /** First and last day (inclusive). */
  date: string;
  endDate: string;
  /** Minutes after midnight, or null for all-day. */
  start: number | null;
  end: number | null;
  sub?: string;
  done?: boolean;
  repeating?: boolean;
  /** Reminder occurrence this item stands for. */
  occ?: string;
  draggable: boolean;
};

export const TASK_COLOR = "#3b82f6";
const GOAL_FALLBACK = "#e11d48";
const PRIORITY = ["", "Low priority", "Medium priority", "High priority"];

export function rangeFor(view: View, cursor: string, weekStartsOn: number) {
  switch (view) {
    case "month": {
      const first = startOfMonth(cursor);
      const last = addDays(shiftMonth(first, 1), -1);
      return { from: startOfWeek(first, weekStartsOn), to: addDays(startOfWeek(last, weekStartsOn), 6) };
    }
    case "week": {
      const from = startOfWeek(cursor, weekStartsOn);
      return { from, to: addDays(from, 6) };
    }
    case "day":
      return { from: cursor, to: cursor };
    case "agenda":
      return { from: cursor, to: addDays(cursor, 29) };
  }
}

export function step(view: View, cursor: string, n: number) {
  if (view === "month") {
    const m = shiftMonth(startOfMonth(cursor), n);
    // Keep the day of month where possible.
    const day = Math.min(Number(cursor.slice(8)), Number(addDays(shiftMonth(m, 1), -1).slice(8)));
    return `${m.slice(0, 8)}${String(day).padStart(2, "0")}`;
  }
  return addDays(cursor, n * (view === "week" ? 7 : view === "day" ? 1 : 30));
}

export function shiftMonth(month: string, n: number) {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 10);
}

const fmt = (d: string, o: Intl.DateTimeFormatOptions) => parseDay(d).toLocaleDateString("en-US", { timeZone: "UTC", ...o });

export function rangeTitle(view: View, cursor: string, from: string, to: string) {
  if (view === "month") return fmt(cursor, { month: "long", year: "numeric" });
  if (view === "day") return fmt(cursor, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  const sameYear = from.slice(0, 4) === to.slice(0, 4);
  const sameMonth = from.slice(0, 7) === to.slice(0, 7);
  const a = fmt(from, { month: "short", day: "numeric", year: sameYear ? undefined : "numeric" });
  const b = fmt(to, { month: sameMonth ? undefined : "short", day: "numeric", year: "numeric" });
  return `${a} – ${b}`;
}

export function buildItems(opts: {
  from: string;
  to: string;
  tasks: TaskEntry[];
  categories: Category[];
  reminders: Reminder[];
  goals: GoalLite[];
  google: GoogleItem[];
  hiddenCalendars: Set<string>;
  layers: Layers;
  moves: Record<string, Placement>;
  query: string;
}): Item[] {
  const { from, to, layers } = opts;
  const catColor = new Map(opts.categories.map((c) => [c.id, c.color]));
  const out: Item[] = [];

  if (layers.task) {
    for (const { task: t, place } of opts.tasks) {
      const done = Boolean(t.completedAt);
      if (done && !layers.done) continue;
      const start = place.time ? toMinutes(place.time) : null;
      out.push({
        key: `t:${t.id}`,
        source: "task",
        id: t.id,
        title: t.title,
        color: (t.categoryId && catColor.get(t.categoryId)) || TASK_COLOR,
        date: place.date,
        endDate: place.date,
        start,
        end: start === null ? null : start + TASK_MINUTES,
        sub: PRIORITY[t.priority] || undefined,
        done,
        draggable: true,
      });
    }
  }
  if (layers.reminder) {
    for (const r of opts.reminders) {
      for (const occ of occurrencesBetween(r, from, to)) {
        const start = r.time ? toMinutes(r.time) : null;
        out.push({
          key: `r:${r.id}:${occ}`,
          source: "reminder",
          id: r.id,
          title: r.title,
          color: kindMeta(r.kind).color,
          date: occ,
          endDate: occ,
          start,
          end: start === null ? null : Math.min(start + REMINDER_MINUTES, 24 * 60),
          sub: milestoneLabel(r, occ) ?? r.location ?? kindMeta(r.kind).label,
          repeating: r.repeat !== "none",
          occ,
          draggable: true,
        });
      }
    }
  }
  if (layers.goal) {
    for (const g of opts.goals) {
      out.push({
        key: `g:${g.id}`,
        source: "goal",
        id: g.id,
        title: g.title,
        color: g.color || GOAL_FALLBACK,
        date: g.targetDate,
        endDate: g.targetDate,
        start: null,
        end: null,
        sub: g.status === "completed" ? "Goal reached" : "Goal deadline",
        done: g.status === "completed",
        draggable: false,
      });
    }
  }
  for (const e of opts.google) {
    if (opts.hiddenCalendars.has(e.calendarId)) continue;
    // Timed events spanning several days show in the all-day lane.
    const timed = e.start !== null && e.end !== null && e.date === e.endDate;
    out.push({
      key: `gc:${e.calendarId}:${e.id}`,
      source: "google",
      id: e.id,
      title: e.title,
      color: e.color,
      date: e.date,
      endDate: e.endDate,
      start: timed ? toMinutes(e.start!) : null,
      end: timed ? toMinutes(e.end!) : null,
      sub: e.location ?? undefined,
      draggable: false,
    });
  }

  // Optimistic drag-and-drop moves.
  for (const it of out) {
    const to = opts.moves[it.key];
    if (!to) continue;
    const span = diffDays(it.endDate, it.date);
    const length = it.start !== null && it.end !== null ? it.end - it.start : it.source === "task" ? TASK_MINUTES : REMINDER_MINUTES;
    it.date = to.date;
    it.endDate = addDays(to.date, span);
    it.start = to.time ? toMinutes(to.time) : null;
    it.end = it.start === null ? null : Math.min(it.start + length, 24 * 60);
  }

  const q = opts.query.trim().toLowerCase();
  return out
    .filter((it) => it.endDate >= from && it.date <= to)
    .filter((it) => !q || it.title.toLowerCase().includes(q) || it.sub?.toLowerCase().includes(q))
    .sort(byStart);
}

export function byStart(a: Item, b: Item) {
  if (a.start === null && b.start !== null) return -1;
  if (b.start === null && a.start !== null) return 1;
  return (a.start ?? 0) - (b.start ?? 0) || Number(a.done ?? false) - Number(b.done ?? false) || a.title.localeCompare(b.title);
}

export function itemsOn(items: Item[], day: string) {
  return items.filter((it) => it.date <= day && day <= it.endDate);
}

/** Side-by-side columns for overlapping timed items in one day. */
export function layoutDay(items: Item[]): Map<string, { col: number; cols: number }> {
  const timed = items.filter((i) => i.start !== null).sort((a, b) => a.start! - b.start! || b.end! - a.end!);
  const out = new Map<string, { col: number; cols: number }>();
  let cluster: Item[] = [];
  let colEnds: number[] = [];
  let clusterEnd = -1;
  const flush = () => {
    for (const it of cluster) out.get(it.key)!.cols = colEnds.length;
    cluster = [];
    colEnds = [];
  };
  for (const it of timed) {
    const end = Math.max(it.end!, it.start! + 20);
    if (it.start! >= clusterEnd) flush();
    let col = colEnds.findIndex((e) => e <= it.start!);
    if (col === -1) col = colEnds.push(end) - 1;
    else colEnds[col] = end;
    out.set(it.key, { col, cols: 1 });
    cluster.push(it);
    clusterEnd = Math.max(clusterEnd, end);
  }
  flush();
  return out;
}

export function formatMinutes(n: number) {
  const h = Math.floor(n / 60) % 24;
  const m = n % 60;
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, "0")}` : ""}${h < 12 ? "am" : "pm"}`;
}

export function timeLabel(it: Item) {
  if (it.start === null) return it.date === it.endDate ? "All day" : `Until ${fmt(it.endDate, { month: "short", day: "numeric" })}`;
  return it.end !== null && it.end !== it.start ? `${formatMinutes(it.start)} – ${formatMinutes(it.end)}` : formatMinutes(it.start);
}
