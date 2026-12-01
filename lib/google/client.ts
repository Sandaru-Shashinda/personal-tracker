import "server-only";
import { eq } from "drizzle-orm";
import { db, googleAccounts, type GoogleAccount } from "../db";
import { decrypt, encrypt } from "./crypto";

// Minimal Google OAuth + Calendar REST client (plain fetch, no SDK).

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
export const API = "https://www.googleapis.com/calendar/v3";

/**
 * `calendar.app.created`: create the app's own calendar and manage events in it (nothing else).
 * `calendar.readonly`: show the user's other calendars in the app. Neither allows editing them.
 */
export const SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/calendar.app.created",
  "https://www.googleapis.com/auth/calendar.readonly",
];

export const CALENDAR_NAME = "Personal Tracker";

export function googleConfigured() {
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
}

export function redirectUri(origin: string) {
  return process.env.GOOGLE_REDIRECT_URI || `${origin}/api/google/callback`;
}

export function authUrl(origin: string, state: string) {
  const p = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID!,
    redirect_uri: redirectUri(origin),
    response_type: "code",
    scope: SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent", // always return a refresh token
    include_granted_scopes: "true",
    state,
  });
  return `${AUTH_URL}?${p}`;
}

type TokenResponse = {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  id_token?: string;
  scope?: string;
  error?: string;
  error_description?: string;
};

async function tokenRequest(body: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID!,
      client_secret: process.env.GOOGLE_CLIENT_SECRET!,
      ...body,
    }),
  });
  const json = (await res.json()) as TokenResponse;
  if (!res.ok) throw new GoogleAuthError(json.error_description || json.error || `Token request failed (${res.status})`, json.error);
  return json;
}

export class GoogleAuthError extends Error {
  constructor(
    message: string,
    public code?: string,
  ) {
    super(message);
  }
}

export class GoogleApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

/** Exchange the OAuth `code` for tokens and the account's email. */
export async function exchangeCode(code: string, origin: string) {
  const t = await tokenRequest({ code, grant_type: "authorization_code", redirect_uri: redirectUri(origin) });
  if (!t.refresh_token) throw new GoogleAuthError("Google did not return a refresh token. Try connecting again.");
  const granted = (t.scope ?? "").split(" ");
  const missing = SCOPES.filter((s) => s.startsWith("https://") && !granted.includes(s));
  if (missing.length) throw new GoogleAuthError("Calendar access wasn't granted. Tick both calendar permissions and try again.");
  // The ID token came straight from Google's token endpoint over TLS, so its payload can be read as is.
  const payload = t.id_token ? JSON.parse(Buffer.from(t.id_token.split(".")[1], "base64url").toString("utf8")) : {};
  return {
    email: String(payload.email ?? "Google account"),
    refreshToken: t.refresh_token,
    accessToken: t.access_token,
    expiresAt: new Date(Date.now() + t.expires_in * 1000),
  };
}

export async function revoke(account: GoogleAccount) {
  try {
    await fetch(`${REVOKE_URL}?token=${encodeURIComponent(decrypt(account.refreshToken))}`, { method: "POST" });
  } catch {
    // Best effort: the user can also remove access at myaccount.google.com/permissions.
  }
}

/** A valid access token, refreshed (and saved) when it is about to expire. */
async function accessToken(account: GoogleAccount, force = false): Promise<string> {
  const exp = account.accessTokenExpiresAt?.getTime() ?? 0;
  if (!force && account.accessToken && exp - Date.now() > 60_000) return decrypt(account.accessToken);
  let t: TokenResponse;
  try {
    t = await tokenRequest({ grant_type: "refresh_token", refresh_token: decrypt(account.refreshToken) });
  } catch (e) {
    if (e instanceof GoogleAuthError && e.code === "invalid_grant") {
      await db
        .update(googleAccounts)
        .set({ lastError: "Google access was revoked or expired. Reconnect your Google account." })
        .where(eq(googleAccounts.userId, account.userId));
    }
    throw e;
  }
  const expiresAt = new Date(Date.now() + t.expires_in * 1000);
  const sealed = encrypt(t.access_token);
  await db
    .update(googleAccounts)
    .set({ accessToken: sealed, accessTokenExpiresAt: expiresAt })
    .where(eq(googleAccounts.userId, account.userId));
  account.accessToken = sealed;
  account.accessTokenExpiresAt = expiresAt;
  return t.access_token;
}

/** Call the Calendar API as the user. Returns parsed JSON, or null for 204/empty bodies. */
export async function gapi<T = unknown>(
  account: GoogleAccount,
  path: string,
  init: { method?: string; body?: unknown; query?: Record<string, string | undefined> } = {},
): Promise<T> {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(init.query ?? {})) if (v !== undefined) url.searchParams.set(k, v);
  for (let attempt = 0; ; attempt++) {
    const token = await accessToken(account, attempt > 0);
    const res = await fetch(url, {
      method: init.method ?? "GET",
      headers: {
        authorization: `Bearer ${token}`,
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      cache: "no-store",
    });
    if (res.status === 401 && attempt === 0) continue;
    // Back off on rate limits.
    if ((res.status === 429 || res.status === 403 || res.status >= 500) && attempt < 3) {
      const text = await res.clone().text();
      if (res.status !== 403 || /rateLimit|quotaExceeded/i.test(text)) {
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
        continue;
      }
    }
    if (!res.ok) {
      let message = `Google Calendar error ${res.status}`;
      try {
        const j = (await res.json()) as { error?: { message?: string } };
        if (j.error?.message) message = j.error.message;
      } catch {}
      throw new GoogleApiError(message, res.status);
    }
    const text = await res.text();
    return (text ? JSON.parse(text) : null) as T;
  }
}

export async function getAccount(userId: string): Promise<GoogleAccount | null> {
  const [row] = await db.select().from(googleAccounts).where(eq(googleAccounts.userId, userId)).limit(1);
  return row ?? null;
}

// ---- Calendar API shapes (only the fields the app uses) ----

export type GDate = { date?: string; dateTime?: string; timeZone?: string };
export type GEvent = {
  id: string;
  status?: "confirmed" | "tentative" | "cancelled";
  etag?: string;
  summary?: string;
  description?: string;
  location?: string;
  colorId?: string;
  htmlLink?: string;
  start?: GDate;
  end?: GDate;
  recurrence?: string[];
  recurringEventId?: string;
  extendedProperties?: { private?: Record<string, string> };
};
export type GCalendar = {
  id: string;
  summary: string;
  summaryOverride?: string;
  backgroundColor?: string;
  primary?: boolean;
  accessRole?: string;
  selected?: boolean;
  hidden?: boolean;
};
