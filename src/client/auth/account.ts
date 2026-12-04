/**
 * Account calls (requirement_v2 §2.2): forgot password with the recovery code, recovery-code
 * regeneration, business profile, sessions, empty-Gola delete. Recovery signs this device in,
 * like login. There is no sign-up: owners are created by the operator (D57).
 */
import type { Business } from "@/domain/schemas";
import { META, getOrCreateDeviceId, getSession, setMeta, type SessionMeta } from "../db/meta";
import { apiCall } from "../sync/transport";
import { authedCall, signInWith, type AuthResponse } from "./session";

/** Forgot password: mobile + recovery code + new password. Returns the NEW recovery code. */
export async function recoverPassword(input: {
  mobile: string;
  recoveryCode: string;
  newPassword: string;
  deviceLabel?: string;
}): Promise<{ session: SessionMeta; recoveryCode: string }> {
  const deviceId = await getOrCreateDeviceId();
  const prev = await getSession();
  const res = await apiCall<AuthResponse & { recoveryCode: string }>("/api/auth/recover", {
    body: { ...input, deviceId },
  });
  const session = await signInWith(res, prev);
  return { session, recoveryCode: res.recoveryCode };
}

/** A new recovery code (the old one stops working). Needs the current password. */
export async function regenerateRecoveryCode(password: string): Promise<string> {
  const r = await authedCall<{ recoveryCode: string }>("/api/me/recovery", { body: { password } });
  return r.recoveryCode;
}

export interface BusinessProfileInput {
  name: string;
  address?: string;
  mobile?: string;
  /** "" removes the logo; undefined keeps it. */
  logoDataUrl?: string;
  monKg?: number;
  deductionsEnabled?: boolean;
  /** Show rice and other milled products (default on). */
  riceEnabled?: boolean;
}

/** Owner, online: update the business profile; the device copy updates at once. */
export async function updateBusinessProfile(input: BusinessProfileInput): Promise<Business> {
  const r = await authedCall<{ business: Business }>("/api/business", { body: input });
  await setMeta(META.business, r.business);
  return r.business;
}

export interface SessionRow {
  id: string;
  code: string;
  label: string;
  userAgent: string;
  lastSeenAt: string;
  revoked: boolean;
  current: boolean;
}

export async function listSessions(): Promise<SessionRow[]> {
  return (await authedCall<{ sessions: SessionRow[] }>("/api/me/sessions")).sessions;
}

export async function revokeSession(deviceId: string): Promise<void> {
  await authedCall("/api/me/sessions/revoke", { body: { deviceId } });
}

/** "Log out all other devices" (D60): they must sign in again; this one stays signed in. */
export async function revokeOtherSessions(): Promise<number> {
  return (await authedCall<{ count: number }>("/api/me/sessions/revoke-others", { body: {} }))
    .count;
}

/** Owner, online: delete a Gola with no transactions (others can only be archived). */
export async function deleteEmptyGola(godownId: string): Promise<void> {
  await authedCall("/api/godowns/delete", { body: { godownId } });
}
