"use client";

import { AlertTriangle, CalendarSync, Link2Off, RefreshCw } from "lucide-react";
import { useSyncExternalStore, useTransition } from "react";
import { useToast } from "@/components/toast";
import { Button, Card, CardTitle, cn } from "@/components/ui";
import { disconnectGoogle, syncGoogle } from "@/lib/actions/calendar";

export type GoogleStatus = { email: string; lastSyncedAt: string | null; lastError: string | null } | null;

const subscribeMinute = (cb: () => void) => {
  const t = setInterval(cb, 30_000);
  return () => clearInterval(t);
};

/** "just now", "5 min ago"… (rendered on the client only, so it never mismatches the server). */
export function Ago({ iso }: { iso: string | null }) {
  const label = useSyncExternalStore(
    subscribeMinute,
    () => {
      if (!iso) return "never";
      const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
      if (s < 60) return "just now";
      if (s < 3600) return `${Math.floor(s / 60)} min ago`;
      if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
      return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
    },
    () => "",
  );
  return <>{label}</>;
}

export function GoogleLogo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 48 48" className={className} aria-hidden>
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z" />
      <path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" />
    </svg>
  );
}

export function ConnectButton({ className }: { className?: string }) {
  // A plain link: the OAuth flow is a full-page redirect, not a client navigation.
  return (
    <a
      href="/api/google/connect"
      className={cn(
        "inline-flex h-10 items-center justify-center gap-2 rounded-xl border border-border bg-surface px-4 text-sm font-medium shadow-xs hover:bg-surface-2",
        className,
      )}
    >
      <GoogleLogo className="size-4" /> Connect Google Calendar
    </a>
  );
}

/** Sync now, with a spinner. `onSynced` runs after a successful manual sync. */
export function useGoogleSync(onSynced?: () => void) {
  const toast = useToast();
  const [pending, start] = useTransition();
  const run = () =>
    start(async () => {
      const r = await syncGoogle();
      if (!r.ok) return toast(r.error, "bad");
      const parts = [r.pushed ? `${r.pushed} sent` : "", r.pulled ? `${r.pulled} updated from Google` : ""].filter(Boolean);
      toast(parts.length ? `Synced · ${parts.join(", ")}` : "Everything is in sync");
      onSynced?.();
    });
  return { pending, run };
}

/** The full Google Calendar card, for Settings. */
export function GoogleCalendarCard({ status, configured }: { status: GoogleStatus; configured: boolean }) {
  const toast = useToast();
  const sync = useGoogleSync();
  const [pending, start] = useTransition();

  return (
    <Card>
      <CardTitle sub="Two-way sync for tasks and reminders, plus your Google events in the calendar">Google Calendar</CardTitle>
      {!configured ? (
        <NotConfigured />
      ) : !status ? (
        <div className="space-y-3">
          <p className="text-sm text-text-2">
            Connect your Google account to copy tasks with a date and all reminders into a{" "}
            <b>Personal Tracker</b> calendar in Google. Changes you make to them in Google sync back here, and your
            other Google calendars show up in the Calendar page.
          </p>
          <ConnectButton />
        </div>
      ) : (
        <div className="space-y-3">
          <div className="flex items-center gap-3">
            <span className="flex size-10 items-center justify-center rounded-xl bg-surface-2">
              <GoogleLogo className="size-5" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{status.email}</p>
              <p className="text-xs text-text-3">
                Last synced <Ago iso={status.lastSyncedAt} />
              </p>
            </div>
          </div>
          {status.lastError && <SyncError message={status.lastError} />}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={sync.run} disabled={sync.pending}>
              <RefreshCw className={cn("size-4", sync.pending && "animate-spin")} /> {sync.pending ? "Syncing…" : "Sync now"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="text-bad hover:bg-bad/10 hover:text-bad"
              disabled={pending}
              onClick={() => {
                if (!confirm("Disconnect Google Calendar? Nothing in this app is deleted.")) return;
                const remove = confirm(
                  'Also delete the "Personal Tracker" calendar from your Google account?\n\nOK = delete it, Cancel = keep it in Google.',
                );
                start(async () => {
                  const r = await disconnectGoogle(remove);
                  toast(r.ok ? "Google Calendar disconnected" : r.error, r.ok ? "good" : "bad");
                });
              }}
            >
              <Link2Off className="size-4" /> Disconnect
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}

export function SyncError({ message }: { message: string }) {
  const reconnect = /revoked|expired|reconnect|invalid_grant|insufficient/i.test(message);
  return (
    <div className="flex items-start gap-2 rounded-xl bg-warn/10 px-3 py-2 text-sm text-warn">
      <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
      <p className="min-w-0 flex-1">
        Last sync failed: {message}
        {reconnect && (
          <>
            {" "}
            <a href="/api/google/connect" className="font-medium underline">
              Reconnect
            </a>
          </>
        )}
      </p>
    </div>
  );
}

export function NotConfigured() {
  return (
    <div className="flex items-start gap-3 rounded-xl bg-surface-2 p-3 text-sm text-text-2">
      <CalendarSync className="mt-0.5 size-5 shrink-0 text-text-3" aria-hidden />
      <p>
        Google sync isn&apos;t set up on this server yet. Add <code className="text-xs">GOOGLE_CLIENT_ID</code> and{" "}
        <code className="text-xs">GOOGLE_CLIENT_SECRET</code> to the environment (see the README), then come back here to
        connect.
      </p>
    </div>
  );
}
