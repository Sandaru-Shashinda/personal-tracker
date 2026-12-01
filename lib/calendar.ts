// Where tasks and reminders sit on the calendar, and how moving them changes their fields.
// Shared by the calendar UI, the server actions and Google sync, so all three always agree.

import { addDays, diffDays, localParts, zonedTimeToUtc } from "./dates";

/** A day, plus a start time ("HH:MM") or null for all-day. */
export type Placement = { date: string; time: string | null };

export const TASK_MINUTES = 30;
export const REMINDER_MINUTES = 60;

type TaskDates = { dueDate: string | null; reminderAt: Date | null };

/**
 * A task with a reminder on its due day (or with only a reminder) shows at the reminder time.
 * Otherwise it is an all-day item on its due date. Tasks with neither are not on the calendar.
 */
export function taskPlacement(task: TaskDates, timezone: string): Placement | null {
  const rem = task.reminderAt ? localParts(new Date(task.reminderAt), timezone) : null;
  if (rem && (!task.dueDate || task.dueDate === rem.day)) return { date: rem.day, time: rem.time };
  if (task.dueDate) return { date: task.dueDate, time: null };
  return null;
}

/** The task fields that put it at `to`. */
export function moveTaskFields(task: TaskDates, to: Placement, timezone: string): TaskDates {
  const from = taskPlacement(task, timezone);
  if (to.time) {
    return { dueDate: task.dueDate ? to.date : null, reminderAt: zonedTimeToUtc(to.date, to.time, timezone) };
  }
  // Made all-day: a same-day reminder time goes; a reminder on another day keeps its distance.
  if (!task.reminderAt || from?.time) return { dueDate: to.date, reminderAt: null };
  const shift = from ? diffDays(to.date, from.date) : 0;
  return { dueDate: to.date, reminderAt: new Date(new Date(task.reminderAt).getTime() + shift * 86_400_000) };
}

/**
 * The reminder fields after dragging the occurrence on `fromOcc` to `to`. A repeating reminder moves
 * its whole series by the same number of days.
 */
export function moveReminderFields(r: { date: string; repeat: string }, fromOcc: string, to: Placement) {
  const date = r.repeat === "none" ? to.date : addDays(r.date, diffDays(to.date, fromOcc));
  return { date, time: to.time };
}

/** "HH:MM" → minutes after midnight. */
export const toMinutes = (t: string) => {
  const [h, m] = t.split(":").map(Number);
  return h * 60 + m;
};
/** Minutes after midnight → "HH:MM" (clamped to the day). */
export const fromMinutes = (n: number) => {
  const c = Math.max(0, Math.min(23 * 60 + 59, Math.round(n)));
  return `${String(Math.floor(c / 60)).padStart(2, "0")}:${String(c % 60).padStart(2, "0")}`;
};

/** Google's event colour palette, by `colorId`. */
export const GOOGLE_EVENT_COLORS: Record<string, string> = {
  "1": "#7986cb",
  "2": "#33b679",
  "3": "#8e24aa",
  "4": "#e67c73",
  "5": "#f6bf26",
  "6": "#f4511e",
  "7": "#039be5",
  "8": "#616161",
  "9": "#3f51b5",
  "10": "#0b8043",
  "11": "#d50000",
};

/** A Google event, already converted to the user's timezone, as the calendar view receives it. */
export type GoogleItem = {
  id: string;
  calendarId: string;
  title: string;
  color: string;
  /** First day, and last day (inclusive). */
  date: string;
  endDate: string;
  /** "HH:MM" local times, or null for all-day. */
  start: string | null;
  end: string | null;
  location: string | null;
  description: string | null;
  link: string | null;
};

export type GoogleCalendarInfo = { id: string; name: string; color: string; primary: boolean; hidden: boolean };
