"use client";

import { Check, ExternalLink, Flag, Repeat } from "lucide-react";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { cn } from "@/components/ui";
import { fromMinutes, type Placement } from "@/lib/calendar";
import { WEEKDAY_SHORT, dayRange, parseDay, prettyDay, relativeDayLabel, startOfMonth, timeInTz } from "@/lib/dates";
import { formatMinutes, itemsOn, layoutDay, timeLabel, type Item } from "./items";

// ---- Shared bits --------------------------------------------------------------------------------

export type Drag = {
  /** Start dragging `item`, grabbed `grabMinutes` below its start (time grid only). */
  start: (item: Item, grabMinutes?: number) => void;
  end: () => void;
  drop: (to: Placement) => void;
  active: () => Item | null;
  grab: () => number;
};

export type GridProps = {
  items: Item[];
  today: string;
  drag: Drag;
  onOpen: (item: Item) => void;
  onCreate: (date: string, time?: string) => void;
  onToggle: (item: Item) => void;
};

const tint = (c: string, pct = 16) => `color-mix(in srgb, ${c} ${pct}%, transparent)`;

function dragProps(item: Item, drag: Drag, grab?: (e: React.DragEvent) => number) {
  if (!item.draggable) return {};
  return {
    draggable: true,
    onDragStart: (e: React.DragEvent) => {
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", item.key);
      drag.start(item, grab?.(e));
    },
    onDragEnd: () => drag.end(),
  };
}

function dropTarget(drag: Drag, to: (e: React.DragEvent) => Placement) {
  return {
    onDragOver: (e: React.DragEvent) => {
      if (!drag.active()) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
    },
    onDrop: (e: React.DragEvent) => {
      if (!drag.active()) return;
      e.preventDefault();
      drag.drop(to(e));
    },
  };
}

/** A compact coloured pill for month cells and all-day lanes. */
function Chip({ item, drag, onOpen, compact }: { item: Item; drag: Drag; onOpen: (i: Item) => void; compact?: boolean }) {
  const solid = item.start === null;
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onOpen(item);
      }}
      onDoubleClick={(e) => e.stopPropagation()}
      title={`${item.title} · ${timeLabel(item)}`}
      {...dragProps(item, drag)}
      className={cn(
        "flex w-full min-w-0 items-center gap-1 rounded-md px-1.5 text-left text-[11px] leading-[18px] font-medium transition-[filter] hover:brightness-95",
        item.draggable && "cursor-grab active:cursor-grabbing",
        item.done && "line-through opacity-60",
      )}
      style={solid ? { background: tint(item.color, 22), color: "var(--text)" } : { color: "var(--text)" }}
    >
      {!solid && <span className="size-1.5 shrink-0 rounded-full" style={{ background: item.color }} aria-hidden />}
      {!solid && !compact && <span className="tabular shrink-0 text-text-3">{formatMinutes(item.start!)}</span>}
      {item.source === "goal" && <Flag className="size-3 shrink-0" style={{ color: item.color }} aria-hidden />}
      <span className="truncate">{item.title}</span>
    </button>
  );
}

// ---- Month --------------------------------------------------------------------------------------

export function MonthGrid({
  items,
  today,
  drag,
  onOpen,
  onCreate,
  cursor,
  from,
  to,
  weekStartsOn,
  selected,
  onSelect,
  onShowDay,
}: GridProps & {
  cursor: string;
  from: string;
  to: string;
  weekStartsOn: number;
  selected: string;
  onSelect: (d: string) => void;
  onShowDay: (d: string) => void;
}) {
  const days = dayRange(from, to);
  const month = startOfMonth(cursor);
  const weekdays = Array.from({ length: 7 }, (_, i) => WEEKDAY_SHORT[(weekStartsOn + i) % 7]);
  const MAX = 3;

  return (
    <div>
      <div className="grid grid-cols-7 border-b border-border pb-1.5 text-center text-[11px] font-semibold tracking-wide text-text-3 uppercase">
        {weekdays.map((w) => (
          <span key={w}>
            <span className="sm:hidden">{w.slice(0, 2)}</span>
            <span className="max-sm:hidden">{w}</span>
          </span>
        ))}
      </div>
      <div className="grid grid-cols-7">
        {days.map((d, i) => {
          const list = itemsOn(items, d);
          const inMonth = startOfMonth(d) === month;
          const isToday = d === today;
          const sel = d === selected;
          return (
            <div
              key={d}
              role="gridcell"
              aria-selected={sel}
              aria-label={`${prettyDay(d, { weekday: "long" })}, ${list.length} item${list.length === 1 ? "" : "s"}`}
              onClick={() => onSelect(d)}
              onDoubleClick={() => onCreate(d)}
              {...dropTarget(drag, () => {
                const it = drag.active()!;
                return { date: d, time: it.start !== null ? fromMinutes(it.start) : null };
              })}
              className={cn(
                "group relative flex min-h-16 min-w-0 cursor-pointer flex-col gap-0.5 border-border p-0.5 transition-colors sm:min-h-28 sm:p-1",
                i % 7 !== 6 && "border-r",
                i < days.length - 7 && "border-b",
                sel ? "bg-accent-soft/70" : "hover:bg-surface-2/60",
                !inMonth && "bg-surface-2/40",
              )}
            >
              <div className="flex items-center justify-center sm:justify-between">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onShowDay(d);
                  }}
                  className={cn(
                    "tabular flex size-7 items-center justify-center rounded-full text-[13px] transition-colors hover:bg-surface-2",
                    isToday && "bg-accent font-semibold text-accent-fg hover:bg-accent",
                    !isToday && sel && "font-semibold text-accent",
                    !inMonth && !isToday && "text-text-3",
                  )}
                  aria-label={`Open ${prettyDay(d, { weekday: "long" })} in day view`}
                >
                  {Number(d.slice(8))}
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onCreate(d);
                  }}
                  className="hidden size-6 items-center justify-center rounded-md text-text-3 opacity-0 transition-opacity group-hover:opacity-100 hover:bg-surface-2 hover:text-text sm:flex"
                  aria-label={`Add on ${prettyDay(d)}`}
                >
                  +
                </button>
              </div>
              {/* Phones: dots. */}
              <div className="flex flex-wrap justify-center gap-0.5 sm:hidden" aria-hidden>
                {list.slice(0, 4).map((it) => (
                  <span key={it.key} className={cn("size-1.5 rounded-full", it.done && "opacity-40")} style={{ background: it.color }} />
                ))}
              </div>
              {/* Larger screens: chips. */}
              <div className="hidden min-w-0 flex-col gap-0.5 sm:flex">
                {list.slice(0, MAX).map((it) => (
                  <Chip key={it.key} item={it} drag={drag} onOpen={onOpen} />
                ))}
                {list.length > MAX && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onShowDay(d);
                    }}
                    className="rounded px-1.5 text-left text-[11px] font-medium text-text-3 hover:bg-surface-2 hover:text-text"
                  >
                    +{list.length - MAX} more
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---- Week / day time grid -----------------------------------------------------------------------

const HOUR = 48;
const PX = HOUR / 60;
const SNAP = 15;

/** The current "HH:MM" in the user's timezone, updated every 30 seconds (null while server rendering). */
function useNow(timezone: string) {
  return useSyncExternalStore(
    (cb) => {
      const t = setInterval(cb, 30_000);
      return () => clearInterval(t);
    },
    () => timeInTz(timezone),
    () => null,
  );
}

export function TimeGrid({
  items,
  today,
  drag,
  onOpen,
  onCreate,
  onToggle,
  from,
  to,
  timezone,
  onShowDay,
}: GridProps & { from: string; to: string; timezone: string; onShowDay: (d: string) => void }) {
  const days = dayRange(from, to);
  const scroller = useRef<HTMLDivElement>(null);
  const now = useNow(timezone);
  const nowMin = now ? Number(now.slice(0, 2)) * 60 + Number(now.slice(3)) : null;
  const cols = `3.25rem repeat(${days.length}, minmax(0, 1fr))`;

  // Start scrolled to the working day (or just before the earliest item).
  const firstStart = Math.min(...items.filter((i) => i.start !== null).map((i) => i.start!), 7 * 60);
  useEffect(() => {
    if (scroller.current) scroller.current.scrollTop = Math.max(0, (firstStart - 30) * PX);
    // Only when the visible range changes, not on every item update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [from, to]);

  const allDay = days.map((d) => itemsOn(items, d).filter((i) => i.start === null));
  const hasAllDay = allDay.some((l) => l.length > 0);

  return (
    <div className="overflow-hidden">
      {/* Day headers */}
      <div className="grid border-b border-border" style={{ gridTemplateColumns: cols }}>
        <div />
        {days.map((d) => {
          const isToday = d === today;
          return (
            <button
              key={d}
              type="button"
              onClick={() => onShowDay(d)}
              className="flex flex-col items-center gap-0.5 py-1.5 hover:bg-surface-2/60"
              aria-label={`Open ${prettyDay(d, { weekday: "long" })} in day view`}
            >
              <span className={cn("text-[11px] font-semibold tracking-wide uppercase", isToday ? "text-accent" : "text-text-3")}>
                {WEEKDAY_SHORT[parseDay(d).getUTCDay()]}
              </span>
              <span
                className={cn(
                  "tabular flex size-8 items-center justify-center rounded-full text-base",
                  isToday ? "bg-accent font-semibold text-accent-fg" : "text-text",
                )}
              >
                {Number(d.slice(8))}
              </span>
            </button>
          );
        })}
      </div>

      {/* All-day lane */}
      <div className="grid border-b border-border" style={{ gridTemplateColumns: cols }}>
        <div className="flex items-start justify-end pt-1.5 pr-1.5 text-[10px] text-text-3">all-day</div>
        {days.map((d, i) => (
          <div
            key={d}
            onDoubleClick={() => onCreate(d)}
            {...dropTarget(drag, () => ({ date: d, time: null }))}
            className={cn("flex min-h-8 min-w-0 flex-col gap-0.5 border-l border-border p-0.5", !hasAllDay && "min-h-6")}
          >
            {allDay[i].map((it) => (
              <Chip key={it.key} item={it} drag={drag} onOpen={onOpen} compact />
            ))}
          </div>
        ))}
      </div>

      {/* Hours */}
      <div ref={scroller} className="max-h-[calc(100dvh-20rem)] min-h-80 overflow-y-auto overscroll-contain">
        <div className="relative grid" style={{ gridTemplateColumns: cols, height: 24 * HOUR }}>
          <div className="relative">
            {Array.from({ length: 23 }, (_, h) => (
              <span key={h} className="tabular absolute right-1.5 -translate-y-1/2 text-[10px] text-text-3" style={{ top: (h + 1) * HOUR }}>
                {formatMinutes((h + 1) * 60)}
              </span>
            ))}
          </div>
          {days.map((d) => {
            const list = itemsOn(items, d).filter((i) => i.start !== null);
            const lay = layoutDay(list);
            return (
              <div
                key={d}
                className="relative border-l border-border"
                style={{
                  backgroundImage: `repeating-linear-gradient(to bottom, transparent 0, transparent ${HOUR - 1}px, var(--border) ${HOUR - 1}px, var(--border) ${HOUR}px)`,
                }}
                onClick={(e) => {
                  if (e.target !== e.currentTarget) return;
                  const y = e.clientY - e.currentTarget.getBoundingClientRect().top;
                  onCreate(d, fromMinutes(Math.floor(y / PX / 30) * 30));
                }}
                {...dropTarget(drag, (e) => {
                  const y = e.clientY - (e.currentTarget as HTMLElement).getBoundingClientRect().top;
                  const min = Math.round((y / PX - drag.grab()) / SNAP) * SNAP;
                  return { date: d, time: fromMinutes(Math.max(0, Math.min(min, 24 * 60 - SNAP))) };
                })}
              >
                {d === today && nowMin !== null && (
                  <div className="pointer-events-none absolute inset-x-0 z-10 h-0.5 bg-bad" style={{ top: nowMin * PX }} aria-hidden>
                    <span className="absolute -top-1 -left-1 size-2.5 rounded-full bg-bad" />
                  </div>
                )}
                {list.map((it) => {
                  const { col, cols: n } = lay.get(it.key)!;
                  const height = Math.max(20, ((it.end ?? it.start! + 30) - it.start!) * PX - 2);
                  const short = height < 36;
                  return (
                    <button
                      key={it.key}
                      type="button"
                      onClick={() => onOpen(it)}
                      {...dragProps(it, drag, (e) => (e.clientY - (e.currentTarget as HTMLElement).getBoundingClientRect().top) / PX)}
                      title={`${it.title} · ${timeLabel(it)}`}
                      className={cn(
                        "absolute overflow-hidden rounded-lg border-l-[3px] px-1.5 text-left text-[11px] leading-tight shadow-xs transition-[filter] hover:z-20 hover:brightness-95",
                        it.draggable && "cursor-grab active:cursor-grabbing",
                        it.done && "opacity-60",
                        short ? "flex items-center gap-1" : "py-1",
                      )}
                      style={{
                        top: it.start! * PX + 1,
                        height,
                        left: `calc(${(col / n) * 100}% + 2px)`,
                        width: `calc(${100 / n}% - 4px)`,
                        borderColor: it.color,
                        background: `color-mix(in srgb, ${it.color} 18%, var(--surface))`,
                      }}
                    >
                      <span className={cn("block truncate font-semibold text-text", it.done && "line-through")}>
                        {it.source === "task" && (
                          <span
                            role="checkbox"
                            aria-checked={it.done}
                            aria-label={it.done ? "Mark not done" : "Mark done"}
                            onClick={(e) => {
                              e.stopPropagation();
                              onToggle(it);
                            }}
                            className="mr-1 inline-flex size-3 translate-y-px items-center justify-center rounded-[3px] border align-baseline"
                            style={{ borderColor: it.color, background: it.done ? it.color : undefined }}
                          >
                            {it.done && <Check className="size-2.5 text-white" strokeWidth={3} />}
                          </span>
                        )}
                        {it.title}
                      </span>
                      <span className={cn("tabular truncate text-text-2", short ? "shrink-0" : "block")}>
                        {short ? formatMinutes(it.start!) : timeLabel(it)}
                        {it.repeating && <Repeat className="ml-1 inline size-3 align-[-2px]" aria-label="Repeats" />}
                      </span>
                      {!short && it.sub && height > 52 && <span className="block truncate text-text-3">{it.sub}</span>}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// ---- Lists (agenda + selected day) --------------------------------------------------------------

const SOURCE_LABEL = { task: "Task", reminder: "Reminder", goal: "Goal", google: "Google" } as const;

export function ItemRow({ item, onOpen, onToggle }: { item: Item; onOpen: (i: Item) => void; onToggle: (i: Item) => void }) {
  return (
    <div className="flex items-center gap-3 px-3 py-2.5">
      {item.source === "task" ? (
        <button
          type="button"
          role="checkbox"
          aria-checked={item.done}
          aria-label={item.done ? `Mark "${item.title}" not done` : `Mark "${item.title}" done`}
          onClick={() => onToggle(item)}
          className="flex size-5 shrink-0 items-center justify-center rounded-md border-2 transition-colors"
          style={{ borderColor: item.color, background: item.done ? item.color : undefined }}
        >
          {item.done && <Check className="size-3.5 text-white" strokeWidth={3} />}
        </button>
      ) : (
        <span className="h-8 w-1.5 shrink-0 rounded-full" style={{ background: item.color }} aria-hidden />
      )}
      <button type="button" onClick={() => onOpen(item)} className="flex min-w-0 flex-1 items-center gap-3 text-left">
        <span className="min-w-0 flex-1">
          <span className={cn("block truncate text-sm font-medium", item.done && "text-text-3 line-through")}>{item.title}</span>
          <span className="flex items-center gap-1 truncate text-xs text-text-3">
            {timeLabel(item)}
            {item.repeating && <Repeat className="size-3" aria-label="Repeats" />}
            {item.sub && <span className="truncate">· {item.sub}</span>}
          </span>
        </span>
        <span
          className="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold tracking-wide uppercase"
          style={{ background: tint(item.color, 14), color: item.color }}
        >
          {item.source === "google" ? (
            <span className="inline-flex items-center gap-0.5">
              Google <ExternalLink className="size-2.5" aria-hidden />
            </span>
          ) : (
            SOURCE_LABEL[item.source]
          )}
        </span>
      </button>
    </div>
  );
}

export function Agenda({ items, today, from, to, onOpen, onToggle, onCreate }: GridProps & { from: string; to: string }) {
  const days = dayRange(from, to)
    .map((d) => ({ d, list: itemsOn(items, d) }))
    .filter((x) => x.list.length > 0);
  if (days.length === 0) {
    return (
      <div className="px-4 py-14 text-center text-sm text-text-3">
        Nothing scheduled in these 30 days.{" "}
        <button type="button" className="font-medium text-accent hover:underline" onClick={() => onCreate(from)}>
          Add something
        </button>
      </div>
    );
  }
  return (
    <div className="divide-y divide-border">
      {days.map(({ d, list }) => (
        <section key={d} className="grid gap-1 py-2 sm:grid-cols-[9rem_1fr]">
          <h3 className="flex items-baseline gap-2 px-3 pt-2 sm:flex-col sm:gap-0">
            <span className={cn("text-sm font-semibold", d === today && "text-accent")}>{relativeDayLabel(d, today)}</span>
            <span className="text-xs text-text-3">{prettyDay(d, { year: d.slice(0, 4) !== today.slice(0, 4) ? "numeric" : undefined })}</span>
          </h3>
          <div className="divide-y divide-border/60">
            {list.map((it) => (
              <ItemRow key={it.key} item={it} onOpen={onOpen} onToggle={onToggle} />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

export function DayList({
  day,
  today,
  items,
  onOpen,
  onToggle,
  onCreate,
}: {
  day: string;
  today: string;
  items: Item[];
  onOpen: (i: Item) => void;
  onToggle: (i: Item) => void;
  onCreate: (d: string) => void;
}) {
  const list = itemsOn(items, day);
  return (
    <div>
      <div className="flex items-center justify-between gap-2 px-4 pt-4 pb-2">
        <div className="min-w-0">
          <h2 className="font-semibold">{prettyDay(day, { weekday: "long", year: "numeric" })}</h2>
          <p className="text-xs text-text-3">
            {relativeDayLabel(day, today)} · {list.length} item{list.length === 1 ? "" : "s"}
          </p>
        </div>
        <button
          type="button"
          onClick={() => onCreate(day)}
          className="h-9 shrink-0 rounded-xl border border-border bg-surface px-3 text-sm font-medium shadow-xs hover:bg-surface-2 sm:h-8"
        >
          + Add
        </button>
      </div>
      {list.length === 0 ? (
        <p className="px-4 pt-2 pb-6 text-center text-sm text-text-3">Nothing on this day.</p>
      ) : (
        <div className="divide-y divide-border pb-1">
          {list.map((it) => (
            <ItemRow key={it.key} item={it} onOpen={onOpen} onToggle={onToggle} />
          ))}
        </div>
      )}
    </div>
  );
}
