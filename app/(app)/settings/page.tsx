import type { Metadata } from "next";
import { requireUser } from "@/lib/auth";
import { eq } from "drizzle-orm";
import { db, googleAccounts } from "@/lib/db";
import { googleConfigured } from "@/lib/google/client";
import { getCategories } from "@/lib/queries";
import { SettingsView } from "./settings-view";

export const metadata: Metadata = { title: "Settings" };

export default async function SettingsPage() {
  const user = await requireUser();
  const [categories, accounts] = await db.batch([
    getCategories(user.id),
    db
      .select({ email: googleAccounts.email, lastSyncedAt: googleAccounts.lastSyncedAt, lastError: googleAccounts.lastError })
      .from(googleAccounts)
      .where(eq(googleAccounts.userId, user.id))
      .limit(1),
  ]);
  const g = accounts[0];
  return (
    <SettingsView
      user={{ name: user.name, email: user.email, timezone: user.timezone, weekStartsOn: user.weekStartsOn }}
      categories={categories}
      vapidKey={process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ?? null}
      google={g ? { email: g.email, lastSyncedAt: g.lastSyncedAt?.toISOString() ?? null, lastError: g.lastError } : null}
      googleConfigured={googleConfigured()}
    />
  );
}
