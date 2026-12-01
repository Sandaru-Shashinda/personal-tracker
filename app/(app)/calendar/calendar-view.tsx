"use client";

import {
  CalendarDays,
  CalendarRange,
  ChevronLeft,
  ChevronRight,
  Columns3,
  ExternalLink,
  Flag,
  List,
  MapPin,
  Plus,
  RefreshCw,
  Search,
  Square,
  X,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useOptimistic, useRef, useState, useTransition } from "react";
import { PageHeader } from "@/components/page-header";
import { TaskForm } from "@/components/task-form";
import { useToast } from "@/components/toast";
import { Button, Card, cn, Fab, Modal } from "@/components/ui";
import { moveReminder, moveTask, setGoogleCalendarHidden, syncGoogle } from "@/lib/actions/calendar";
import { toggleTask } from "@/lib/actions/tasks";
import type { GoogleCalendarInfo, GoogleItem, Placement } from "@/lib/calendar";
import { prettyDay } from "@/lib/dates";
import type { Category, Reminder } from "@/lib/db/schema";
import { ReminderForm } from "../reminders/reminders-view";
import { ConnectButton, GoogleLogo, NotConfigured, SyncError, useGoogleSync, type GoogleStatus } from "./google-panel";
import { Agenda, DayList, MonthGrid, TimeGrid, type Drag } from "./grids";
import {
  TASK_COLOR,
  VIEWS,
  buildItems,
  rangeFor,
  rangeTitle,
  step,
  timeLabel,
  type GoalLite,
  type Item,
  type Layers,
  type TaskEntry,
  type View,
} from "./items";

type Editing =
  | { kind: "new"; date: string; time?: string; tab: "reminder" | "task" }
  | { kind: "reminder"; reminder: Reminder }
  | { kind: "task"; entry: TaskEntry }
  | { kind: "google"; item: Item; event?: GoogleItem; calendar?: GoogleCalendarInfo }
  | { kind: "goal"; item: Item };

const NO_CALENDARS: GoogleCalendarInfo[] = [];
const NO_EVENTS: GoogleItem[] = [];

type GoogleData = { key: string; calendars: GoogleCalendarInfo[]; items: GoogleItem[]; error?: string };

const VIEW_META: Record<View, { label: string; icon: typeof CalendarDays; key: string }> = {
  month: { label: "Month", icon: CalendarDays, key: "m" },
  week: { label: "Week", icon: Columns3, key: "w" },
  day: { label: "Day", icon: Square, key: "d" },
  agenda: { label: "Agenda", icon: List, key: "a" },
};

const LAYERS: { key: keyof Layers; label: string; color: string }[] = [
  { key: "task", label: "Tasks", color: TASK_COLOR },
  { key: "reminder", label: "Reminders", color: "#f97316" },
  { key: "goal", label: "Goals", color: "#e11d48" },
  { key: "done", label: "Completed", color: "#64748b" },
];

export function CalendarView({
  tasks,
  categories,
  reminders,
  goals,
  today,
  weekStartsOn,
  timezone,
  initialView,
  initialDate,
  google,
  googleConfigured,
  flash,
}: {
  tasks: TaskEntry[];
  categories: Category[];
  reminders: Reminder[];
  goals: GoalLite[];
  today: string;
  weekStartsOn: number;
  timezone: string;
  initialView: View;
  initialDate: string;
  google: GoogleStatus;
  googleConfigured: boolean;
  flash: { tone: "good" | "bad"; message: string } | null;
}) {
  const toast = useToast();
  const [view, setView] = useState<View>(initialView);
  const [cursor, setCursor] = useState(initialDate);
  const [selected, setSelected] = useState(initialDate);
  const [layers, setLayers] = useState<Layers>({ task: true, reminder: true, goal: true, done: true });
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [banner, setBanner] = useState(flash);
  const [gdata, setGdata] = useState<GoogleData | null>(null);
  const [hidden, setHidden] = useState<Set<string> | null>(null);
  const [googleTick, setGoogleTick] = useState(0);
  const [, startMove] = useTransition();
  const [moves, addMove] = useOptimistic<Record<string, Placement>, [string, Placement]>({}, (s, [k, p]) => ({ ...s, [k]: p }));
  const searchRef = useRef<HTMLInputElement>(null);

  const { from, to } = rangeFor(view, cursor, weekStartsOn);
  const rangeKey = `${from}|${to}`;
  const sync = useGoogleSync(() => setGoogleTick((t) => t + 1));

  // ---- Navigation (mirrored into the URL so a reload keeps the place) ----
  const go = (v: View, d: string) => {
    setView(v);
    setCursor(d);
    setSelected(d);
    window.history.replaceState(null, "", `/calendar?view=${v}&date=${d}`);
  };
  const nav = (n: number) => go(view, step(view, cursor, n));

  // ---- Google events for the visible range ----
  useEffect(() => {
    if (!google) return;
    const ctrl = new AbortController();
    fetch(`/api/google/events?from=${from}&to=${to}`, { signal: ctrl.signal })
      .then((r) => r.json())
      .then((d: Omit<GoogleData, "key">) => setGdata({ key: rangeKey, calendars: d.calendars ?? [], items: d.items ?? [], error: d.error }))
      .catch(() => {});
    return () => ctrl.abort();
  }, [google, from, to, rangeKey, googleTick]);

  // Pull edits made in Google when the page opens (skipped if synced in the last 2 minutes).
  useEffect(() => {
    if (!google) return;
    syncGoogle({ ifOlderThan: 120 }).catch(() => {});
  }, [google]);

  const calendars = gdata?.calendars ?? NO_CALENDARS;
  const hiddenSet = useMemo(
    () => hidden ?? new Set(calendars.filter((c) => c.hidden).map((c) => c.id)),
    [hidden, calendars],
  );
  const googleItems = gdata?.key === rangeKey ? gdata.items : NO_EVENTS;
  const googleLoading = Boolean(google) && gdata?.key !== rangeKey;

  const items = useMemo(
    () =>
      buildItems({
        from,
        to,
        tasks,
        categories,
        reminders,
        goals,
        google: googleItems,
        hiddenCalendars: hiddenSet,
        layers,
        moves,
        query,
      }),
    [from, to, tasks, categories, reminders, goals, googleItems, hiddenSet, layers, moves, query],
  );

  // ---- Keyboard shortcuts ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || editing) return;
      const t = e.target as HTMLElement;
      if (t.closest("input, textarea, select, [contenteditable=true], dialog")) return;
      const k = e.key.toLowerCase();
      if (k === "arrowleft" || k === "j") nav(-1);
      else if (k === "arrowright" || k === "k") nav(1);
      else if (k === "t") go(view, today);
      else if (k === "n" || k === "c") setEditing({ kind: "new", date: selected, tab: "reminder" });
      else if (k === "/") {
        e.preventDefault();
        setSearchOpen(true);
        setTimeout(() => searchRef.current?.focus(), 0);
      } else {
        const v = VIEWS.find((v) => VIEW_META[v].key === k);
        if (v) go(v, cursor);
        else return;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // ---- Drag and drop ----
  const dragging = useRef<{ item: Item; grab: number } | null>(null);
  const drag: Drag = {
    start: (item, grab = 0) => (dragging.current = { item, grab }),
    end: () => (dragging.current = null),
    active: () => dragging.current?.item ?? null,
    grab: () => dragging.current?.grab ?? 0,
    drop: (to) => {
      const d = dragging.current;
      dragging.current = null;
      if (!d) return;
      const it = d.item;
      const fromTime = it.start !== null ? `${String(Math.floor(it.start / 60)).padStart(2, "0")}:${String(it.start % 60).padStart(2, "0")}` : null;
      if (to.date === it.date && to.time === fromTime) return;
      if (it.source === "reminder" && it.repeating && !confirm(`"${it.title}" repeats. Move every occurrence?`)) return;
      startMove(async () => {
        addMove([it.key, to]);
        const res = it.source === "task" ? await moveTask(it.id, to) : await moveReminder(it.id, it.occ!, to);
        if (!res.ok) toast(res.error, "bad");
        else toast(`Moved to ${prettyDay(to.date)}${to.time ? ` ${timeLabel({ ...it, start: toMin(to.time), end: null })}` : ""}`);
      });
    },
  };

  // ---- Opening and creating ----
  const open = (it: Item) => {
    if (it.source === "reminder") {
      const r = reminders.find((x) => x.id === it.id);
      if (r) setEditing({ kind: "reminder", reminder: r });
    } else if (it.source === "task") {
      const entry = tasks.find((x) => x.task.id === it.id);
      if (entry) setEditing({ kind: "task", entry });
    } else if (it.source === "google") {
      const event = googleItems.find((e) => `gc:${e.calendarId}:${e.id}` === it.key);
      setEditing({ kind: "google", item: it, event, calendar: calendars.find((c) => c.id === event?.calendarId) });
    } else setEditing({ kind: "goal", item: it });
  };
  const create = (date: string, time?: string) => setEditing({ kind: "new", date, time, tab: "reminder" });
  const toggle = (it: Item) =>
    startMove(async () => {
      await toggleTask(it.id, !it.done);
      toast(it.done ? "Marked not done" : "Done!");
    });

  const toggleCalendar = (id: string) => {
    const next = new Set(hiddenSet);
    const hide = !next.has(id);
    if (hide) next.add(id);
    else next.delete(id);
    setHidden(next);
    setGoogleCalendarHidden(id, hide).then(() => hide || setGoogleTick((t) => t + 1));
  };

  const title = rangeTitle(view, cursor, from, to);
  const showToday = !(cursor === today || (from <= today && today <= to && view !== "agenda"));

  return (
    <div>
      <PageHeader
        title="Calendar"
        sub={
          google ? (
            <span className="inline-flex items-center gap-1.5">
              <GoogleLogo className="size-3.5" /> Synced with {google.email}
            </span>
          ) : (
            "Tasks, reminders and goals in one place"
          )
        }
        action={
          <div className="flex w-full items-center gap-2 sm:w-auto">
            <div className="flex flex-1 rounded-xl border border-border bg-surface-2 p-1 text-sm sm:flex-none sm:rounded-lg sm:p-0.5" role="tablist" aria-label="View">
              {VIEWS.map((v) => {
                const { label, icon: I, key } = VIEW_META[v];
                return (
                  <button
                    key={v}
                    role="tab"
                    aria-selected={view === v}
                    onClick={() => go(v, cursor)}
                    title={`${label} (${key.toUpperCase()})`}
                    className={cn(
                      "flex flex-1 items-center justify-center gap-1.5 rounded-lg px-2.5 py-2 sm:flex-none sm:rounded-md sm:py-1.5",
                      view === v ? "bg-surface font-medium shadow-sm" : "text-text-2",
                    )}
                  >
                    <I className="size-4 max-sm:hidden" aria-hidden />
                    {label}
                  </button>
                );
              })}
            </div>
            <Button variant="primary" onClick={() => create(selected)} className="max-md:hidden" title="New (N)">
              <Plus className="size-4" /> New
            </Button>
          </div>
        }
      />

      {banner && (
        <div
          className={cn(
            "mb-4 flex items-start gap-2 rounded-xl px-3 py-2.5 text-sm",
            banner.tone === "good" ? "bg-good/10 text-good" : "bg-bad/10 text-bad",
          )}
        >
          <p className="flex-1">{banner.message}</p>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => {
              setBanner(null);
              window.history.replaceState(null, "", `/calendar?view=${view}&date=${cursor}`);
            }}
          >
            <X className="size-4" />
          </button>
        </div>
      )}

      {!google && (
        <Card className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center">
          {googleConfigured ? (
            <>
              <div className="flex min-w-0 flex-1 items-start gap-3">
                <GoogleLogo className="mt-0.5 size-6 shrink-0" />
                <p className="text-sm text-text-2">
                  <b className="text-text">Sync with Google Calendar.</b> Your dated tasks and reminders appear in Google,
                  changes made there come back here, and your Google events show up on this calendar.
                </p>
              </div>
              <ConnectButton className="shrink-0" />
            </>
          ) : (
            <NotConfigured />
          )}
        </Card>
      )}
      {google?.lastError && (
        <div className="mb-4">
          <SyncError message={google.lastError} />
        </div>
      )}

      <Card className="overflow-hidden p-0 sm:p-0">
        {/* Toolbar */}
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2.5">
          <div className="flex items-center gap-1">
            <Button size="sm" variant="secondary" onClick={() => go(view, today)} disabled={!showToday} title="Today (T)">
              Today
            </Button>
            <Button size="icon" variant="ghost" onClick={() => nav(-1)} aria-label="Previous" title="Previous (←)">
              <ChevronLeft className="size-5" />
            </Button>
            <Button size="icon" variant="ghost" onClick={() => nav(1)} aria-label="Next" title="Next (→)">
              <ChevronRight className="size-5" />
            </Button>
          </div>
          <h2 className="min-w-0 flex-1 truncate text-base font-semibold sm:text-lg" aria-live="polite">
            {title}
          </h2>
          <label className="relative" title="Jump to date">
            <span className="sr-only">Jump to date</span>
            <CalendarRange className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-text-3" aria-hidden />
            <input
              type="date"
              value={cursor}
              onChange={(e) => e.target.value && go(view, e.target.value)}
              className="h-9 w-10 cursor-pointer rounded-xl border border-border bg-surface pl-8 text-sm text-transparent sm:h-8 sm:w-40 sm:text-text [&::-webkit-calendar-picker-indicator]:opacity-0"
            />
          </label>
          {searchOpen || query ? (
            <div className="relative w-full sm:w-52">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-text-3" aria-hidden />
              <input
                ref={searchRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => e.key === "Escape" && (setQuery(""), setSearchOpen(false))}
                placeholder="Search this range…"
                className="h-9 w-full rounded-xl border border-border bg-surface pr-8 pl-8 text-sm focus:border-accent focus:outline-none sm:h-8"
                autoFocus
              />
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => (setQuery(""), setSearchOpen(false))}
                className="absolute top-1/2 right-2 -translate-y-1/2 text-text-3 hover:text-text"
              >
                <X className="size-4" />
              </button>
            </div>
          ) : (
            <Button size="icon" variant="ghost" onClick={() => setSearchOpen(true)} aria-label="Search" title="Search (/)">
              <Search className="size-4" />
            </Button>
          )}
          {google && (
            <Button
              size="icon"
              variant="ghost"
              onClick={sync.run}
              disabled={sync.pending}
              aria-label="Sync with Google now"
              title="Sync with Google now"
            >
              <RefreshCw className={cn("size-4", (sync.pending || googleLoading) && "animate-spin")} />
            </Button>
          )}
        </div>

        {/* Layers */}
        <div className="flex gap-1.5 overflow-x-auto border-b border-border px-3 py-2 [scrollbar-width:none]">
          {LAYERS.map((l) => (
            <LayerChip
              key={l.key}
              label={l.label}
              color={l.color}
              on={layers[l.key]}
              onClick={() => setLayers((s) => ({ ...s, [l.key]: !s[l.key] }))}
            />
          ))}
          {calendars.length > 0 && <span className="mx-1 w-px shrink-0 bg-border" aria-hidden />}
          {calendars.map((c) => (
            <LayerChip key={c.id} label={c.name} color={c.color} on={!hiddenSet.has(c.id)} onClick={() => toggleCalendar(c.id)} google />
          ))}
        </div>
        {gdata?.error && gdata.key === rangeKey && (
          <p className="border-b border-border bg-warn/10 px-3 py-1.5 text-xs text-warn">Couldn&apos;t load Google events: {gdata.error}</p>
        )}

        {view === "month" && (
          <MonthGrid
            items={items}
            today={today}
            drag={drag}
            onOpen={open}
            onCreate={create}
            onToggle={toggle}
            cursor={cursor}
            from={from}
            to={to}
            weekStartsOn={weekStartsOn}
            selected={selected}
            onSelect={setSelected}
            onShowDay={(d) => go("day", d)}
          />
        )}
        {(view === "week" || view === "day") && (
          <TimeGrid
            items={items}
            today={today}
            drag={drag}
            onOpen={open}
            onCreate={create}
            onToggle={toggle}
            from={from}
            to={to}
            timezone={timezone}
            onShowDay={(d) => go("day", d)}
          />
        )}
        {view === "agenda" && (
          <Agenda items={items} today={today} drag={drag} onOpen={open} onCreate={create} onToggle={toggle} from={from} to={to} />
        )}
      </Card>

      {/* The selected day's items, under the month grid (on phones it's the only way to read titles). */}
      {view === "month" && (
        <Card className="mt-4 p-0 sm:p-0">
          <DayList day={selected} today={today} items={items} onOpen={open} onToggle={toggle} onCreate={create} />
        </Card>
      )}

      <p className="mt-3 text-center text-xs text-text-3 max-md:hidden">
        Drag items to reschedule · double-click a day or click an empty time to add · shortcuts: ← → T M W D A N /
      </p>

      <Fab label="New" onClick={() => create(view === "month" ? selected : cursor)} />

      <Modal open={!!editing} onClose={() => setEditing(null)} title={modalTitle(editing)} wide={editing?.kind === "task"}>
        {editing && (
          <EditorBody editing={editing} setEditing={setEditing} categories={categories} close={() => setEditing(null)} />
        )}
      </Modal>
    </div>
  );
}

const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));

function modalTitle(e: Editing | null) {
  if (!e) return "";
  if (e.kind === "new") return `Add on ${prettyDay(e.date)}${e.time ? `, ${e.time}` : ""}`;
  if (e.kind === "reminder") return "Edit reminder";
  if (e.kind === "task") return "Edit task";
  if (e.kind === "goal") return "Goal deadline";
  return e.item.title;
}

function LayerChip({ label, color, on, onClick, google }: { label: string; color: string; on: boolean; onClick: () => void; google?: boolean }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={cn(
        "flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors",
        on ? "border-transparent text-text" : "border-border text-text-3 line-through",
      )}
      style={on ? { background: `color-mix(in srgb, ${color} 15%, transparent)` } : undefined}
    >
      <span className="size-2.5 rounded-full" style={{ background: on ? color : "var(--border)" }} aria-hidden />
      {google && <GoogleLogo className="size-3" />}
      <span className="max-w-40 truncate">{label}</span>
    </button>
  );
}

function EditorBody({
  editing,
  setEditing,
  categories,
  close,
}: {
  editing: Editing;
  setEditing: (e: Editing) => void;
  categories: Category[];
  close: () => void;
}) {
  if (editing.kind === "new") {
    const { date, time, tab } = editing;
    return (
      <div className="space-y-4">
        <div className="grid grid-cols-2 gap-1 rounded-xl border border-border bg-surface-2 p-1 text-sm" role="tablist">
          {(["reminder", "task"] as const).map((t) => (
            <button
              key={t}
              role="tab"
              aria-selected={tab === t}
              onClick={() => setEditing({ ...editing, tab: t })}
              className={cn("rounded-lg py-2", tab === t ? "bg-surface font-medium shadow-sm" : "text-text-2")}
            >
              {t === "reminder" ? "Event / reminder" : "Task"}
            </button>
          ))}
        </div>
        {tab === "reminder" ? (
          <ReminderForm key={`r-${date}-${time}`} defaults={{ date, time, kind: time ? "meeting" : "event" }} onDone={close} />
        ) : (
          <TaskForm
            key={`t-${date}-${time}`}
            categories={categories}
            defaults={{ dueDate: date, reminderAt: time ? `${date}T${time}` : undefined }}
            onDone={close}
          />
        )}
      </div>
    );
  }
  if (editing.kind === "reminder") return <ReminderForm reminder={editing.reminder} defaults={{ date: editing.reminder.date }} onDone={close} />;
  if (editing.kind === "task") return <TaskForm task={editing.entry.task} categories={categories} onDone={close} />;
  if (editing.kind === "goal") {
    const { item } = editing;
    return (
      <div className="space-y-4">
        <div className="flex items-center gap-3">
          <span className="flex size-10 items-center justify-center rounded-xl" style={{ background: `color-mix(in srgb, ${item.color} 18%, transparent)` }}>
            <Flag className="size-5" style={{ color: item.color }} />
          </span>
          <div>
            <p className="font-semibold">{item.title}</p>
            <p className="text-sm text-text-3">
              {item.sub} · {prettyDay(item.date, { year: "numeric" })}
            </p>
          </div>
        </div>
        <div className="flex justify-end">
          <Link href="/goals" className="inline-flex h-10 items-center rounded-xl bg-brand px-4 text-sm font-medium">
            Open goals
          </Link>
        </div>
      </div>
    );
  }
  const { item, event, calendar } = editing;
  const description = event?.description
    ?.replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .trim();
  return (
    <div className="space-y-4">
      <div className="space-y-2 text-sm">
        <p className="flex items-center gap-2">
          <span className="size-3 rounded-full" style={{ background: item.color }} aria-hidden />
          <span>
            {prettyDay(item.date, { weekday: "long", year: "numeric" })}
            {item.endDate !== item.date && ` – ${prettyDay(item.endDate, { year: "numeric" })}`}
            {item.start !== null && ` · ${timeLabel(item)}`}
          </span>
        </p>
        {calendar && (
          <p className="flex items-center gap-2 text-text-2">
            <GoogleLogo className="size-3.5" /> {calendar.name}
          </p>
        )}
        {event?.location && (
          <p className="flex items-start gap-2 text-text-2">
            <MapPin className="mt-0.5 size-3.5 shrink-0" /> <span className="break-words">{event.location}</span>
          </p>
        )}
      </div>
      {description && <p className="max-h-60 overflow-y-auto rounded-xl bg-surface-2 p-3 text-sm whitespace-pre-wrap text-text-2">{description}</p>}
      <p className="text-xs text-text-3">Events from your other Google calendars are read-only here. Edit them in Google Calendar.</p>
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={close}>
          Close
        </Button>
        {event?.link && (
          <a
            href={event.link}
            target="_blank"
            rel="noopener noreferrer"
            className="bg-brand inline-flex h-10 items-center gap-1.5 rounded-xl px-4 text-sm font-medium"
          >
            Open in Google <ExternalLink className="size-4" />
          </a>
        )}
      </div>
    </div>
  );
}
