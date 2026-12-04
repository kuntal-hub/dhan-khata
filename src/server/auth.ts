/**
 * Authentication (spec §12.8, §14, DECISIONS D60):
 *  - passwords: argon2id (@node-rs/argon2),
 *  - access token: 15-minute HS256 JWT (jose) carrying user + device,
 *  - refresh token: a random token in an httpOnly, Secure, SameSite=Strict cookie, stored as its
 *    SHA-256, bound to the device. It is a SLIDING 90-day session: every refresh pushes the expiry
 *    out again, and a token older than a day is renewed (a new one issued). The old token is never
 *    "burnt": a phone that lost the response carrying the new cookie (flaky network, the browser
 *    killed mid-write) still signs in with the old one, which simply gets another new token.
 *    Before D60 a re-used token killed the whole family, which logged people out at random.
 *  - A session ends ONLY for an explicit reason the device is told as a code: SESSION_REVOKED
 *    (signed out from another device / "log out all devices"), PASSWORD_CHANGED, OWNER_DISABLED
 *    (the user was switched off), or TOKEN_INVALID (no usable refresh token at all).
 *  - login rate limit per phone and per IP (Mongo TTL collection).
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";
import { SignJWT, errors as joseErrors, jwtVerify } from "jose";
import type { Db } from "mongodb";
import { v7 as uuidv7 } from "uuid";
import type { Device, User } from "@/domain/schemas";
import { cols, type RefreshTokenDoc, type UserDoc } from "./db";
import { serverEnv } from "./env";
import { ApiError, getCookie } from "./http";

const ISSUER = "dhan-gola";
export const REFRESH_COOKIE = "dk_rt";
/** A refresh token is renewed (a new one issued) at most once a day; in between it slides. */
export const ROTATE_AFTER_MS = 24 * 3_600_000;
/** The sliding expiry is written at most once an hour (a refresh comes every 15 minutes). */
const SLIDE_EVERY_MS = 3_600_000;

/** Codes that end a session (the device must sign in again; its data is kept). */
export const SESSION_END_CODES = [
  "SESSION_REVOKED",
  "PASSWORD_CHANGED",
  "OWNER_DISABLED",
  "TOKEN_INVALID",
] as const;
export type SessionEndCode = (typeof SESSION_END_CODES)[number];

export async function hashPassword(password: string): Promise<string> {
  return hash(password); // argon2id, m=19 MiB, t=2, p=1 (library defaults)
}

export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  try {
    return await verify(passwordHash, password);
  } catch {
    return false;
  }
}

// A real hash to verify against for unknown phones (constant-ish time, no user enumeration).
let dummyHash: Promise<string> | null = null;
export function dummyPasswordHash(): Promise<string> {
  dummyHash ??= hash("dhan-gola-dummy-password");
  return dummyHash;
}

export interface AccessClaims {
  userId: string;
  deviceId: string;
  /** Issued at (ms; the JWT carries seconds). */
  issuedAtMs?: number;
}

export async function signAccessToken(
  claims: AccessClaims,
): Promise<{ token: string; expiresAt: string }> {
  const env = serverEnv();
  const exp = Math.floor(Date.now() / 1000) + env.accessTtlSec;
  const token = await new SignJWT({ did: claims.deviceId })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(claims.userId)
    .setIssuer(ISSUER)
    .setIssuedAt()
    .setExpirationTime(exp)
    .sign(env.jwtSecret);
  return { token, expiresAt: new Date(exp * 1000).toISOString() };
}

/**
 * Verify an access token. A bad signature (e.g. AUTH_JWT_SECRET changed by a deploy) or an expired
 * token is UNAUTHORIZED / TOKEN_EXPIRED: the device refreshes and retries, it is never signed out
 * for it (D60). With AUTH_JWT_SECRET_PREVIOUS set, tokens of the old secret still pass.
 */
export async function verifyAccessToken(token: string): Promise<AccessClaims> {
  const env = serverEnv();
  const opts = { issuer: ISSUER, algorithms: ["HS256"] };
  try {
    let payload;
    try {
      ({ payload } = await jwtVerify(token, env.jwtSecret, opts));
    } catch (e) {
      if (!env.jwtSecretPrevious || !(e instanceof joseErrors.JWSSignatureVerificationFailed)) {
        throw e;
      }
      ({ payload } = await jwtVerify(token, env.jwtSecretPrevious, opts));
    }
    if (typeof payload.sub !== "string" || typeof payload.did !== "string") {
      throw new ApiError(401, "UNAUTHORIZED");
    }
    return {
      userId: payload.sub,
      deviceId: payload.did,
      ...(typeof payload.iat === "number" ? { issuedAtMs: payload.iat * 1000 } : {}),
    };
  } catch (e) {
    if (e instanceof ApiError) throw e;
    if (e instanceof joseErrors.JWTExpired) throw new ApiError(401, "TOKEN_EXPIRED");
    throw new ApiError(401, "UNAUTHORIZED");
  }
}

export interface AuthContext {
  user: UserDoc;
  device: Device;
}

/**
 * Verify the bearer token, the user (active) and the device (registered to them, not revoked).
 * An account the operator created or reset (`mustChangePassword`) can do nothing but change its
 * password (`allowPasswordChange`, only the password route): no data in, no data out (D57).
 */
export async function authenticate(
  db: Db,
  request: Request,
  opts: { allowPasswordChange?: boolean } = {},
): Promise<AuthContext> {
  const header = request.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(header);
  if (!m) throw new ApiError(401, "UNAUTHORIZED");
  const claims = await verifyAccessToken(m[1]!.trim());
  const k = cols(db);
  const [user, device] = await Promise.all([
    k.users.findOne({ _id: claims.userId }),
    k.devices.findOne({ _id: claims.deviceId }),
  ]);
  if (!user) throw new ApiError(401, "UNAUTHORIZED");
  if (!device || device.userId !== user._id) throw new ApiError(401, "UNAUTHORIZED");
  if (!user.active) throw new ApiError(403, "OWNER_DISABLED");
  if (device.revokedAt) throw new ApiError(401, "SESSION_REVOKED");
  // Signed out after this token was issued (another device, a password change). A login clears it.
  if (device.signOut && (claims.issuedAtMs ?? 0) <= Date.parse(device.signOut.at)) {
    throw new ApiError(401, device.signOut.reason);
  }
  assertMigrated(user);
  if (user.mustChangePassword && !opts.allowPasswordChange) {
    throw new ApiError(403, "PASSWORD_CHANGE_REQUIRED");
  }
  return { user, device };
}

/**
 * A v1 database (not yet run through `pnpm migrate:v2 --apply`) has users without a business.
 * v2 clients must never sync from it: its documents have the old shape (docs/MIGRATION_V2.md).
 */
export function assertMigrated(user: { businessId?: string }): void {
  if (!user.businessId) throw new ApiError(503, "DATA_NOT_MIGRATED");
}

/** The user as sent to clients (never the password or recovery-code hash). */
export function publicUser(u: UserDoc): User {
  const { passwordHash: _h, recoveryCodeHash: _r, ...rest } = u;
  return rest;
}

// ── Refresh tokens ────────────────────────────────────────────────────────────

/** The stored key of a refresh token: its SHA-256 (needs no secret, survives a secret change). */
export function tokenKey(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** The key before D60 (HMAC with AUTH_REFRESH_SECRET): such tokens are still found and renewed. */
function legacyTokenKey(token: string): string {
  return createHmac("sha256", serverEnv().refreshSecret).update(token).digest("hex");
}

async function findRefreshToken(db: Db, token: string): Promise<RefreshTokenDoc | null> {
  const k = cols(db).refreshTokens;
  return (
    (await k.findOne({ _id: tokenKey(token) })) ?? (await k.findOne({ _id: legacyTokenKey(token) }))
  );
}

export async function issueRefreshToken(
  db: Db,
  userId: string,
  deviceId: string,
  familyId: string = uuidv7(),
): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  const now = new Date();
  await cols(db).refreshTokens.insertOne({
    _id: tokenKey(token),
    userId,
    deviceId,
    familyId,
    createdAt: now,
    expiresAt: new Date(now.getTime() + serverEnv().refreshTtlDays * 86_400_000),
  });
  return token;
}

export function refreshCookie(token: string): string {
  const env = serverEnv();
  const maxAge = env.refreshTtlDays * 86_400;
  return [
    `${REFRESH_COOKIE}=${token}`,
    "Path=/api/auth",
    `Max-Age=${maxAge}`,
    "HttpOnly",
    "SameSite=Strict",
    ...(env.insecureCookie ? [] : ["Secure"]),
  ].join("; ");
}

export function clearRefreshCookie(): string {
  const env = serverEnv();
  return [
    `${REFRESH_COOKIE}=`,
    "Path=/api/auth",
    "Max-Age=0",
    "HttpOnly",
    "SameSite=Strict",
    ...(env.insecureCookie ? [] : ["Secure"]),
  ].join("; ");
}

export interface RotateResult {
  userId: string;
  deviceId: string;
  /** The refresh token to (re)send in the cookie: the same one (slid) or a renewed one. */
  token: string;
  /** A new token was issued. */
  renewed: boolean;
}

/**
 * Why a device has no usable session (`deviceId` comes from the request body: the token itself is
 * missing, expired or of another device). Only these codes sign a device out (D60).
 */
export async function sessionEndFor(db: Db, deviceId: string): Promise<ApiError> {
  const k = cols(db);
  const device = await k.devices.findOne({ _id: deviceId });
  const user = device ? await k.users.findOne({ _id: device.userId }) : null;
  if (user && !user.active) return new ApiError(403, "OWNER_DISABLED");
  if (device?.signOut) return new ApiError(401, device.signOut.reason);
  if (device?.revokedAt) return new ApiError(401, "SESSION_REVOKED");
  return new ApiError(401, "TOKEN_INVALID");
}

/**
 * Use a refresh token (D60). A live token of this device always works: younger than a day it
 * slides (expiry = now + 90 days, the same cookie is sent again), older it is renewed (a new token
 * in the same family). A token that was already renewed is NOT treated as theft: the phone may
 * simply have lost the response with the new cookie, so it gets a new one too. Tokens stored
 * under the pre-D60 key are renewed at once (silent migration).
 */
export async function rotateRefreshToken(
  db: Db,
  request: Request,
  deviceId: string,
): Promise<RotateResult> {
  const token = getCookie(request, REFRESH_COOKIE);
  const doc = token ? await findRefreshToken(db, token) : null;
  const now = Date.now();
  if (!token || !doc || doc.expiresAt.getTime() <= now || doc.deviceId !== deviceId) {
    throw await sessionEndFor(db, deviceId);
  }
  const k = cols(db).refreshTokens;
  const legacy = doc._id !== tokenKey(token);
  if (legacy || doc.usedAt || now - doc.createdAt.getTime() >= ROTATE_AFTER_MS) {
    const fresh = await issueRefreshToken(db, doc.userId, doc.deviceId, doc.familyId);
    // The old token keeps its expiry (no more sliding): a lost response can still be repeated.
    if (!doc.usedAt) {
      await k.updateOne(
        { _id: doc._id, usedAt: { $exists: false } },
        { $set: { usedAt: new Date(now) } },
      );
    }
    return { userId: doc.userId, deviceId: doc.deviceId, token: fresh, renewed: true };
  }
  const ttl = serverEnv().refreshTtlDays * 86_400_000;
  if (doc.expiresAt.getTime() < now + ttl - SLIDE_EVERY_MS) {
    await k.updateOne({ _id: doc._id }, { $set: { expiresAt: new Date(now + ttl) } });
  }
  return { userId: doc.userId, deviceId: doc.deviceId, token, renewed: false };
}

export async function revokeRefreshFamilyOf(db: Db, request: Request): Promise<void> {
  const token = getCookie(request, REFRESH_COOKIE);
  if (!token) return;
  const doc = await findRefreshToken(db, token);
  if (doc) await cols(db).refreshTokens.deleteMany({ familyId: doc.familyId });
}

// ── Login rate limiting ──────────────────────────────────────────────────────

const WINDOW_MS = 15 * 60_000;
const MAX_PER_PHONE = 5;
const MAX_PER_IP = 20;

export async function assertLoginAllowed(db: Db, phone: string, ip: string): Promise<void> {
  const since = new Date(Date.now() - WINDOW_MS);
  const k = cols(db).loginAttempts;
  const [byPhone, byIp] = await Promise.all([
    k.countDocuments({ key: `phone:${phone}`, at: { $gte: since } }),
    k.countDocuments({ key: `ip:${ip}`, at: { $gte: since } }),
  ]);
  if (byPhone >= MAX_PER_PHONE || byIp >= MAX_PER_IP) throw new ApiError(429, "RATE_LIMITED");
}

export async function recordLoginFailure(db: Db, phone: string, ip: string): Promise<void> {
  const at = new Date();
  const expiresAt = new Date(at.getTime() + WINDOW_MS);
  await cols(db).loginAttempts.insertMany([
    { _id: uuidv7(), key: `phone:${phone}`, at, expiresAt },
    { _id: uuidv7(), key: `ip:${ip}`, at, expiresAt },
  ]);
}

export async function clearLoginFailures(db: Db, phone: string): Promise<void> {
  await cols(db).loginAttempts.deleteMany({ key: `phone:${phone}` });
}
