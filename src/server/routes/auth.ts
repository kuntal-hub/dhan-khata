/** Auth route logic (login / refresh / logout). Route files under src/app/api only delegate. */
import { z } from "zod";
import { normalizePhone } from "@/domain/phone";
import { LoginRequestSchema } from "@/domain/schemas";
import {
  assertLoginAllowed,
  assertMigrated,
  clearLoginFailures,
  clearRefreshCookie,
  dummyPasswordHash,
  issueRefreshToken,
  publicUser,
  recordLoginFailure,
  refreshCookie,
  revokeRefreshFamilyOf,
  rotateRefreshToken,
  SESSION_END_CODES,
  sessionEndFor,
  signAccessToken,
  verifyPassword,
} from "../auth";
import { audit } from "../changelog";
import { cols, getDb } from "../db";
import { ApiError, clientIp, handle, json, readJson } from "../http";
import { registerDevice } from "../users";

export function login(request: Request): Promise<Response> {
  return handle("auth/login", request, async () => {
    const body = LoginRequestSchema.parse(await readJson(request));
    const phone = normalizePhone(body.phone);
    if (!phone) throw new ApiError(401, "BAD_CREDENTIALS");
    const db = await getDb();
    const ip = clientIp(request);
    await assertLoginAllowed(db, phone, ip);
    const user = await cols(db).users.findOne({ phone });
    const ok = await verifyPassword(
      user?.passwordHash ?? (await dummyPasswordHash()),
      body.password,
    );
    if (!user || !ok) {
      await recordLoginFailure(db, phone, ip);
      throw new ApiError(401, "BAD_CREDENTIALS");
    }
    if (!user.active) throw new ApiError(403, "USER_INACTIVE");
    assertMigrated(user);
    await clearLoginFailures(db, phone);
    const device = await registerDevice(
      db,
      body.deviceId,
      user._id,
      body.deviceLabel ?? "",
      request.headers.get("user-agent") ?? "",
    );
    const access = await signAccessToken({ userId: user._id, deviceId: device._id });
    const refresh = await issueRefreshToken(db, user._id, device._id);
    await audit(db, undefined, {
      userId: user._id,
      deviceId: device._id,
      entity: "user",
      entityId: user._id,
      action: "login",
    });
    return json(
      {
        accessToken: access.token,
        accessExpiresAt: access.expiresAt,
        user: publicUser(user),
        device: { id: device._id, code: device.code },
        serverTime: new Date().toISOString(),
      },
      { headers: { "Set-Cookie": refreshCookie(refresh) } },
    );
  });
}

const RefreshSchema = z.strictObject({ deviceId: z.string().min(1).max(64) });

/**
 * A new access token from the refresh cookie (D60). The cookie is sent back every time (the same
 * token slid, or a renewed one), so the browser's copy slides too. A session ends only with an
 * explicit code (SESSION_REVOKED, PASSWORD_CHANGED, OWNER_DISABLED, TOKEN_INVALID), recorded in
 * the audit log; any other failure (network, 5xx) never signs the device out.
 */
export function refresh(request: Request): Promise<Response> {
  return handle("auth/refresh", request, async () => {
    const { deviceId } = RefreshSchema.parse(await readJson(request));
    const db = await getDb();
    try {
      const r = await rotateRefreshToken(db, request, deviceId);
      const k = cols(db);
      const [user, device] = await Promise.all([
        k.users.findOne({ _id: r.userId }),
        k.devices.findOne({ _id: r.deviceId }),
      ]);
      if (!user || !device || device.userId !== user._id) {
        throw new ApiError(401, "TOKEN_INVALID");
      }
      if (!user.active) throw new ApiError(403, "OWNER_DISABLED");
      if (device.signOut || device.revokedAt) {
        // A token that slipped through a sign-out: drop it with its family.
        await k.refreshTokens.deleteMany({ deviceId: device._id });
        throw await sessionEndFor(db, device._id);
      }
      await k.devices.updateOne(
        { _id: device._id },
        { $set: { lastSeenAt: new Date().toISOString() } },
      );
      const access = await signAccessToken({ userId: user._id, deviceId: device._id });
      return json(
        {
          accessToken: access.token,
          accessExpiresAt: access.expiresAt,
          user: publicUser(user),
          device: { id: device._id, code: device.code },
          serverTime: new Date().toISOString(),
        },
        { headers: { "Set-Cookie": refreshCookie(r.token) } },
      );
    } catch (e) {
      if (e instanceof ApiError && (SESSION_END_CODES as readonly string[]).includes(e.code)) {
        const device = await cols(db).devices.findOne({ _id: deviceId });
        await audit(db, undefined, {
          userId: device?.userId ?? "unknown",
          deviceId,
          entity: "device",
          entityId: deviceId,
          action: "logout",
          detail: `forced:${e.code}`,
        });
      }
      throw e;
    }
  });
}

export function logout(request: Request): Promise<Response> {
  return handle("auth/logout", request, async () => {
    const db = await getDb();
    await revokeRefreshFamilyOf(db, request);
    return json({ ok: true }, { headers: { "Set-Cookie": clearRefreshCookie() } });
  });
}
