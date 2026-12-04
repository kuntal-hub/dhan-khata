/**
 * Online session (spec §12.8, DECISIONS D60): login registers the device; the access token lives
 * in memory only; the refresh cookie (httpOnly, a sliding 90-day session) renews it. Offline the
 * app needs no token (PIN unlock) and works fully; it checks the session quietly when back online.
 *
 * The device is signed out ONLY when the server says why: SESSION_REVOKED (signed out from
 * another device), PASSWORD_CHANGED, OWNER_DISABLED, TOKEN_INVALID (after one retry), and
 * PASSWORD_CHANGE_REQUIRED sends the user to the password page. A network error, an offline
 * phone, a timeout, a 5xx, a cold server, an expired or unreadable access token: never (the token
 * is refreshed and the call retried; sync shows its error and tries again later). A forced
 * sign-out keeps every local record and the unsent entries; signing in again as the same user
 * carries on with them. The reason is kept on the device (META.logoutReason) for the login page.
 *
 * Refreshing is single-flight: one refresh at a time in a tab (a shared promise) and across tabs
 * (Web Locks); a tab that waited takes the token another tab just got (BroadcastChannel).
 */
import { DomainError } from "@/domain/errors";
import type { User } from "@/domain/schemas";
import { currentDbName, db, writeTables } from "../db/dexie";
import { clearUnlocked } from "./unlock";
import {
  META,
  deleteMeta,
  getMeta,
  getOrCreateDeviceId,
  getSession,
  setMeta,
  type SessionMeta,
} from "../db/meta";
import {
  ApiCallError,
  accessToken,
  apiCall,
  setAccessToken,
  type CallOptions,
} from "../sync/transport";

export interface AuthResponse {
  accessToken: string;
  accessExpiresAt: string;
  user: User;
  device: { id: string; code: string };
  serverTime: string;
}

export type AuthEvent = "reauth-required" | "device-revoked" | "signed-in";
const listeners = new Set<(e: AuthEvent) => void>();

export function onAuthEvent(fn: (e: AuthEvent) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function emit(e: AuthEvent) {
  listeners.forEach((l) => l(e));
}

/** The only reasons a device is signed out (D60). */
export const SESSION_END_REASONS = [
  "SESSION_REVOKED",
  "PASSWORD_CHANGED",
  "OWNER_DISABLED",
  "TOKEN_INVALID",
] as const;
export type SessionEndReason = (typeof SESSION_END_REASONS)[number];

/** The same reasons as an older server words them. */
const LEGACY_REASONS: Partial<Record<string, SessionEndReason>> = {
  DEVICE_REVOKED: "SESSION_REVOKED",
  USER_INACTIVE: "OWNER_DISABLED",
  REFRESH_INVALID: "TOKEN_INVALID",
  REFRESH_REUSED: "TOKEN_INVALID",
};

/** The sign-out reason an error carries, or null (then the device stays signed in). */
export function sessionEndReason(e: unknown): SessionEndReason | null {
  if (!(e instanceof ApiCallError)) return null;
  if ((SESSION_END_REASONS as readonly string[]).includes(e.code)) {
    return e.code as SessionEndReason;
  }
  return LEGACY_REASONS[e.code] ?? null;
}

/** The server ended this device's session; it must sign in again (its data is kept). */
export class SessionEndedError extends ApiCallError {
  constructor(public readonly reason: SessionEndReason) {
    super(reason === "OWNER_DISABLED" ? 403 : 401, reason);
    this.name = "SessionEndedError";
  }
}

/** Has the session ended (sync pauses, the app asks to sign in again)? */
export function isReauthError(e: unknown): boolean {
  return e instanceof SessionEndedError;
}

/** Codes that only mean "this access token didn't work": refresh and try once more. */
const RETRY_CODES = new Set(["TOKEN_EXPIRED", "UNAUTHORIZED", "DEVICE_MISMATCH"]);

export interface LogoutReason {
  code: SessionEndReason;
  at: string;
}

/** Why the server last signed this device out (for the login page), if it did. */
export function getLogoutReason(): Promise<LogoutReason | undefined> {
  return getMeta<LogoutReason>(META.logoutReason);
}

/**
 * End the session for `reason`: forget the access token, remember why, tell the app. The session
 * record, every local record and the outbox stay (the same user signs in and carries on).
 */
async function endSession(reason: SessionEndReason): Promise<SessionEndedError> {
  setAccessToken(null);
  await setMeta(META.logoutReason, { code: reason, at: new Date().toISOString() });
  emit("reauth-required");
  return new SessionEndedError(reason);
}

export async function storeAuth(res: AuthResponse): Promise<SessionMeta> {
  setAccessToken(res.accessToken, res.accessExpiresAt, res.serverTime);
  shareToken(res);
  const prev = await getSession();
  const session: SessionMeta = {
    user: res.user,
    deviceId: res.device.id,
    deviceCode: res.device.code,
    loggedInAt: prev?.user._id === res.user._id ? prev.loggedInAt : new Date().toISOString(),
  };
  await setMeta(META.session, session);
  return session;
}

/** Refuse to switch this device to another user while the previous user's work is unsent. */
export async function assertNoPendingOfOtherUser(
  prev: SessionMeta | undefined,
  nextUserId?: string,
): Promise<void> {
  if (prev && prev.user._id !== nextUserId && (await db().outbox.count()) > 0) {
    setAccessToken(null);
    throw new DomainError("FORBIDDEN", "pending-ops-of-other-user");
  }
}

/**
 * Sign this device in with a server auth response (login, recovery). A different
 * user than before gets a clean device: the previous user's business data (another business, or
 * a database that was reset) must never show up or be synced under the new user.
 */
export async function signInWith(
  res: AuthResponse,
  prev: SessionMeta | undefined,
): Promise<SessionMeta> {
  if (prev?.user._id !== res.user._id) {
    await assertNoPendingOfOtherUser(prev, res.user._id);
    await wipeLocalData();
    // The previous user's PIN must never unlock the new user's data; the new user sets their own.
    clearUnlocked();
    await deleteMeta(META.pin);
  }
  const session = await storeAuth(res);
  await deleteMeta(META.logoutReason);
  emit("signed-in");
  return session;
}

/** Log in (online). Logging in as a DIFFERENT user is blocked while ops are pending. */
export async function login(input: {
  phone: string;
  password: string;
  deviceLabel?: string;
}): Promise<SessionMeta> {
  const deviceId = await getOrCreateDeviceId();
  const prev = await getSession();
  const res = await apiCall<AuthResponse>("/api/auth/login", {
    body: {
      phone: input.phone,
      password: input.password,
      deviceId,
      ...(input.deviceLabel ? { deviceLabel: input.deviceLabel } : {}),
    },
  });
  return signInWith(res, prev);
}

// ── Single-flight refresh (D60) ──────────────────────────────────────────────

const inflight = new Map<string, Promise<SessionMeta>>();
const CHANNEL = "dk-auth";
let channel: BroadcastChannel | null | undefined;

/** Only in a browser (tests run several simulated devices in one Node process). */
function authChannel(): BroadcastChannel | null {
  if (channel !== undefined) return channel;
  channel =
    typeof window !== "undefined" && typeof BroadcastChannel !== "undefined"
      ? new BroadcastChannel(CHANNEL)
      : null;
  channel?.addEventListener("message", (ev: MessageEvent) => {
    const m = ev.data as
      | { type: "token"; db: string; token: string; expiresAt: string; serverTime: string }
      | undefined;
    if (m?.type === "token") setAccessToken(m.token, m.expiresAt, m.serverTime, m.db);
  });
  return channel;
}

/** Hand a fresh access token to this device's other tabs (they skip their own refresh). */
function shareToken(res: AuthResponse): void {
  try {
    authChannel()?.postMessage({
      type: "token",
      db: currentDbName(),
      token: res.accessToken,
      expiresAt: res.accessExpiresAt,
      serverTime: res.serverTime,
    });
  } catch {
    // Best effort: a tab without the token simply refreshes on its own.
  }
}

/** Run `fn` while holding this device's refresh lock across tabs (Web Locks, when available). */
function withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks =
    typeof window !== "undefined" && typeof navigator !== "undefined"
      ? (navigator as Navigator & { locks?: LockManager }).locks
      : undefined;
  if (!locks?.request) return fn();
  return locks.request(`dk-auth-refresh:${currentDbName()}`, fn) as Promise<T>;
}

const TOKEN_INVALID_RETRY_MS = 1_500;

async function refreshOnce(): Promise<SessionMeta> {
  const deviceId = await getOrCreateDeviceId();
  const res = await apiCall<AuthResponse>("/api/auth/refresh", { body: { deviceId } });
  return storeAuth(res);
}

async function doRefresh(stale: string | null): Promise<SessionMeta> {
  // Another tab may have refreshed while this one waited for the lock.
  const now = accessToken();
  if (now.token && now.token !== stale && hasValidAccessToken()) {
    const s = await getSession();
    if (s) return s;
  }
  try {
    return await refreshOnce();
  } catch (e) {
    let reason = sessionEndReason(e);
    if (reason === "TOKEN_INVALID") {
      // Once more after a moment (a cookie another tab was just given), then it is final.
      await new Promise((r) => setTimeout(r, TOKEN_INVALID_RETRY_MS));
      try {
        return await refreshOnce();
      } catch (e2) {
        reason = sessionEndReason(e2);
        if (!reason) throw e2;
      }
    }
    if (reason) throw await endSession(reason);
    throw e; // network, timeout, 5xx …: still signed in
  }
}

/**
 * Renew the access token with the refresh cookie. Single-flight: callers in this tab share one
 * refresh, and other tabs wait for it (`stale`: the token the caller saw fail, so a newer token
 * another tab got meanwhile is used instead of refreshing again).
 */
export function refreshAccess(stale: string | null = accessToken().token): Promise<SessionMeta> {
  const key = currentDbName();
  let p = inflight.get(key);
  if (!p) {
    p = withRefreshLock(() => doRefresh(stale)).finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
}

export function hasValidAccessToken(marginMs = 30_000): boolean {
  const t = accessToken();
  return t.token !== null && t.expiresAt - marginMs > Date.now();
}

/**
 * Authenticated call: refreshes the token when needed; when the server doesn't take the token
 * (expired, unreadable after a deploy changed the key …) refreshes once and retries. Only an
 * explicit reason ends the session; anything else is thrown for the caller (sync retries later).
 */
export async function authedCall<T>(path: string, opts: CallOptions = {}): Promise<T> {
  if (!hasValidAccessToken()) await refreshAccess(accessToken().token);
  const sent = accessToken().token;
  try {
    return await apiCall<T>(path, { ...opts, auth: true });
  } catch (e) {
    if (e instanceof ApiCallError && RETRY_CODES.has(e.code)) {
      await refreshAccess(sent);
      try {
        return await apiCall<T>(path, { ...opts, auth: true });
      } catch (e2) {
        throw await settle(e2, accessToken().token);
      }
    }
    throw await settle(e, sent);
  }
}

/** What an error of an authenticated call means for the session. */
async function settle(e: unknown, sent: string | null): Promise<unknown> {
  const reason = sessionEndReason(e);
  if (reason) return endSession(reason);
  if (e instanceof ApiCallError && e.code === "PASSWORD_CHANGE_REQUIRED") {
    // Set by the operator meanwhile: learn it (the app opens the password page), keep the data.
    await refreshAccess(sent).catch(() => undefined);
  }
  return e;
}

export class LogoutBlockedError extends Error {
  constructor(public readonly pending: number) {
    super("LOGOUT_BLOCKED");
    this.name = "LogoutBlockedError";
  }
}

/** Remove business data from this device (keeps deviceId, voucher sequences and prefs). */
async function wipeLocalData(): Promise<void> {
  const d = db();
  await d.transaction("rw", writeTables(d), async () => {
    for (const t of writeTables(d)) {
      if (t === d.meta || t === d.outbox) continue;
      await t.clear();
    }
    for (const key of [
      META.cursor,
      META.access,
      META.pendingPurge,
      META.bootstrapped,
      META.activeGodownId,
      META.lastSyncAt,
      META.business,
      "integrity:quick", // QUICK_INTEGRITY_KEY in client/diagnostics (per-business result)
      // The previous user's unsent setting changes must never be sent for the new user (D57).
      META.prefsPending,
      META.prefsSeen,
    ]) {
      await deleteMeta(key);
    }
    const settingsKeys = await d.meta
      .filter((m) => m.key.startsWith("godownSettings:"))
      .primaryKeys();
    await d.meta.bulkDelete(settingsKeys);
  });
}

/**
 * Log out. BLOCKED while any outbox op exists (spec §12.8) — the UI shows the count and offers
 * "export unsynced data". Then local business data and the PIN are removed from the device.
 */
export async function logout(): Promise<void> {
  const pending = await db().outbox.count();
  if (pending > 0) throw new LogoutBlockedError(pending);
  try {
    await apiCall("/api/auth/logout", { body: {} });
  } catch {
    // Offline logout still clears the device; the refresh token expires on its own.
  }
  setAccessToken(null);
  clearUnlocked();
  await wipeLocalData();
  await deleteMeta(META.session);
  await deleteMeta(META.pin);
}

export { getSession };
export async function getPrefs<T>(): Promise<T | undefined> {
  return getMeta<T>(META.prefs);
}
