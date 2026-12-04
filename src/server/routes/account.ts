/**
 * Account routes (requirement_v2 §2.2): forgot password with the recovery code, recovery-code
 * regeneration, business profile, sessions (devices) and deleting an EMPTY Gola. Errors are
 * codes, never sentences.
 *
 * There is NO public way to create an owner (D57): one deployment serves many independent
 * owners and each is created by the operator with `pnpm owner:create` on their own machine.
 */
import { z } from "zod";
import { normalizePhone } from "@/domain/phone";
import { DEFAULT_MON_KG } from "@/domain/units";
import {
  assertLoginAllowed,
  authenticate,
  clearLoginFailures,
  hashPassword,
  issueRefreshToken,
  publicUser,
  recordLoginFailure,
  refreshCookie,
  signAccessToken,
  verifyPassword,
} from "../auth";
import { audit, logChanges } from "../changelog";
import { cols, getDb, getMongoClient, type UserDoc } from "../db";
import { ApiError, clientIp, handle, json, readJson } from "../http";
import { generateRecoveryCode, hashRecoveryCode, verifyRecoveryCode } from "../recovery";
import { registerDevice, revokeDevice, signOutDevices, updateUserRecord } from "../users";
import type { Db } from "mongodb";

const Id = z.string().min(1).max(64);
const Mobile = z.string().min(10).max(15);
const Password = z.string().min(8).max(200);

async function sessionPayload(
  db: Db,
  request: Request,
  user: UserDoc,
  deviceId: string,
  label: string,
) {
  const device = await registerDevice(
    db,
    deviceId,
    user._id,
    label,
    request.headers.get("user-agent") ?? "",
  );
  const access = await signAccessToken({ userId: user._id, deviceId: device._id });
  const refresh = await issueRefreshToken(db, user._id, device._id);
  return {
    body: {
      accessToken: access.token,
      accessExpiresAt: access.expiresAt,
      user: publicUser(user),
      device: { id: device._id, code: device.code },
      serverTime: new Date().toISOString(),
    },
    cookie: refreshCookie(refresh),
    deviceId: device._id,
  };
}

const RecoverSchema = z.strictObject({
  mobile: Mobile,
  recoveryCode: z.string().min(12).max(40),
  newPassword: Password,
  deviceId: Id,
  deviceLabel: z.string().max(80).optional(),
});

/** Forgot password: mobile + recovery code → new password + NEW recovery code (shown once). */
export function recover(request: Request): Promise<Response> {
  return handle("auth/recover", request, async () => {
    const body = RecoverSchema.parse(await readJson(request));
    const mobile = normalizePhone(body.mobile);
    if (!mobile) throw new ApiError(401, "RECOVERY_INVALID");
    const db = await getDb();
    const ip = clientIp(request);
    const key = `recover:${mobile}`;
    await assertLoginAllowed(db, key, ip);
    const user = await cols(db).users.findOne({ phone: mobile });
    const ok = await verifyRecoveryCode(user?.recoveryCodeHash, body.recoveryCode);
    if (!user || !ok) {
      await recordLoginFailure(db, key, ip);
      throw new ApiError(401, "RECOVERY_INVALID");
    }
    if (!user.active) throw new ApiError(403, "USER_INACTIVE");
    await clearLoginFailures(db, key);
    await clearLoginFailures(db, mobile);
    const code = generateRecoveryCode();
    const passwordHash = await hashPassword(body.newPassword);
    const recoveryCodeHash = await hashRecoveryCode(code);
    // The owner chose this password, so an operator's "must change" flag is satisfied too.
    const fresh = await updateUserRecord(db, user._id, () => ({
      set: { passwordHash, recoveryCodeHash, passwordChangedAt: new Date().toISOString() },
      unset: ["mustChangePassword"],
    }));
    // Every other session must sign in again with the new password (told why: D60).
    await signOutDevices(
      db,
      { userId: user._id, exceptDeviceId: body.deviceId },
      "PASSWORD_CHANGED",
    );
    await cols(db).refreshTokens.deleteMany({ userId: user._id });
    const s = await sessionPayload(db, request, fresh, body.deviceId, body.deviceLabel ?? "");
    await audit(db, undefined, {
      userId: user._id,
      deviceId: s.deviceId,
      entity: "user",
      entityId: user._id,
      action: "password_reset",
    });
    return json({ ...s.body, recoveryCode: code }, { headers: { "Set-Cookie": s.cookie } });
  });
}

const RegenerateSchema = z.strictObject({ password: z.string().min(1).max(200) });

/** Signed-in owner: a new recovery code (the old one stops working). Needs the password. */
export function regenerateRecovery(request: Request): Promise<Response> {
  return handle("me/recovery", request, async () => {
    const db = await getDb();
    const auth = await authenticate(db, request);
    const { password } = RegenerateSchema.parse(await readJson(request));
    if (!(await verifyPassword(auth.user.passwordHash, password))) {
      throw new ApiError(401, "BAD_CREDENTIALS");
    }
    const code = generateRecoveryCode();
    await cols(db).users.updateOne(
      { _id: auth.user._id },
      {
        $set: {
          recoveryCodeHash: await hashRecoveryCode(code),
          updatedAt: new Date().toISOString(),
        },
      },
    );
    await audit(db, undefined, {
      userId: auth.user._id,
      deviceId: auth.device._id,
      entity: "user",
      entityId: auth.user._id,
      action: "recovery_regenerate",
    });
    return json({ recoveryCode: code });
  });
}

const BusinessSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  address: z.string().trim().max(300).optional(),
  mobile: z.string().trim().max(15).optional(),
  /** Compressed by the client; "" removes the logo. */
  logoDataUrl: z
    .string()
    .max(200_000)
    .regex(/^(data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+)?$/)
    .optional(),
  monKg: z.number().int().min(1).max(100).optional(),
  deductionsEnabled: z.boolean().optional(),
  riceEnabled: z.boolean().optional(),
});

/** Owner: edit the business profile (used on receipts, invoices, reports) and units/settings. */
export function updateBusiness(request: Request): Promise<Response> {
  return handle("business/update", request, async () => {
    const db = await getDb();
    const auth = await authenticate(db, request);
    if (!auth.user.isOwner) throw new ApiError(403, "FORBIDDEN");
    const body = BusinessSchema.parse(await readJson(request));
    const k = cols(db);
    const client = await getMongoClient();
    let out: unknown = null;
    await client.withSession((session) =>
      session.withTransaction(async () => {
        const cur = await k.businesses.findOne({ _id: auth.user.businessId }, { session });
        if (!cur) throw new ApiError(404, "NOT_FOUND");
        const rev = cur.rev + 1;
        const [seq] = await logChanges(db, session, [
          { godownId: null, entity: "business", entityId: cur._id, rev },
        ]);
        const { logoDataUrl: _old, address: _a, mobile: _m, ...rest } = cur;
        const next = {
          ...rest,
          name: body.name,
          ...(body.address ? { address: body.address } : {}),
          ...(body.mobile ? { mobile: body.mobile } : {}),
          ...(body.logoDataUrl === undefined
            ? cur.logoDataUrl
              ? { logoDataUrl: cur.logoDataUrl }
              : {}
            : body.logoDataUrl
              ? { logoDataUrl: body.logoDataUrl }
              : {}),
          monKg: body.monKg ?? cur.monKg ?? DEFAULT_MON_KG,
          settings: {
            ...cur.settings,
            ...(body.deductionsEnabled !== undefined
              ? { deductionsEnabled: body.deductionsEnabled }
              : {}),
            ...(body.riceEnabled !== undefined ? { riceEnabled: body.riceEnabled } : {}),
          },
          rev,
          updatedAt: new Date().toISOString(),
          serverSeq: seq!,
        };
        await k.businesses.replaceOne({ _id: cur._id }, next, { session });
        await audit(db, session, {
          userId: auth.user._id,
          deviceId: auth.device._id,
          entity: "business",
          entityId: cur._id,
          action: "business_edit",
        });
        out = next;
      }),
    );
    return json({ business: out });
  });
}

/** The signed-in user's devices (sessions) with last-seen time. */
export function sessions(request: Request): Promise<Response> {
  return handle("me/sessions", request, async () => {
    const db = await getDb();
    const auth = await authenticate(db, request);
    const devices = await cols(db)
      .devices.find({ userId: auth.user._id })
      .sort({ lastSeenAt: -1 })
      .toArray();
    return json({
      sessions: devices.map((d) => ({
        id: d._id,
        code: d.code,
        label: d.label,
        userAgent: d.userAgent,
        lastSeenAt: d.lastSeenAt,
        revoked: Boolean(d.revokedAt || d.signOut),
        current: d._id === auth.device._id,
      })),
    });
  });
}

const RevokeSchema = z.strictObject({ deviceId: Id });

/** Sign out one of my other devices (it must log in again; its local data is kept). */
export function revokeSession(request: Request): Promise<Response> {
  return handle("me/sessions/revoke", request, async () => {
    const db = await getDb();
    const auth = await authenticate(db, request);
    const { deviceId } = RevokeSchema.parse(await readJson(request));
    if (deviceId === auth.device._id) throw new ApiError(400, "BAD_REQUEST", "current");
    const d = await cols(db).devices.findOne({ _id: deviceId });
    if (!d || d.userId !== auth.user._id) throw new ApiError(404, "NOT_FOUND");
    await revokeDevice(db, deviceId, auth.user._id);
    return json({ ok: true });
  });
}

/**
 * "Log out all other devices" (D60): every other device of mine must sign in again (told
 * SESSION_REVOKED; its local data and unsent entries are kept). This device stays signed in.
 */
export function revokeOtherSessions(request: Request): Promise<Response> {
  return handle("me/sessions/revoke-others", request, async () => {
    const db = await getDb();
    const auth = await authenticate(db, request);
    const ids = await signOutDevices(
      db,
      { userId: auth.user._id, exceptDeviceId: auth.device._id },
      "SESSION_REVOKED",
    );
    await audit(db, undefined, {
      userId: auth.user._id,
      deviceId: auth.device._id,
      entity: "user",
      entityId: auth.user._id,
      action: "logout",
      detail: `others:${ids.length}`,
    });
    return json({ ok: true, count: ids.length });
  });
}

const DeleteGodownSchema = z.strictObject({ godownId: Id });

/** Owner: delete a Gola that has NO transactions (otherwise archive it). */
export function deleteGodown(request: Request): Promise<Response> {
  return handle("godowns/delete", request, async () => {
    const db = await getDb();
    const auth = await authenticate(db, request);
    if (!auth.user.isOwner) throw new ApiError(403, "FORBIDDEN");
    const { godownId } = DeleteGodownSchema.parse(await readJson(request));
    const k = cols(db);
    const client = await getMongoClient();
    await client.withSession((session) =>
      session.withTransaction(async () => {
        const g = await k.godowns.findOne({ _id: godownId }, { session });
        if (!g || g.businessId !== auth.user.businessId) throw new ApiError(404, "NOT_FOUND");
        if (await k.vouchers.findOne({ godownId }, { session, projection: { _id: 1 } })) {
          throw new ApiError(409, "BAD_REQUEST", "HAS_TRANSACTIONS");
        }
        // A Due Notebook row is the owner's only record of that due: never deleted with the Gola.
        if (
          await k.dueNotes.findOne(
            { godownId, status: "active" },
            { session, projection: { _id: 1 } },
          )
        ) {
          throw new ApiError(409, "BAD_REQUEST", "HAS_TRANSACTIONS");
        }
        for (const c of [
          "parties",
          "varieties",
          "bankAccounts",
          "vehicles",
          "places",
          "expenseCategories",
          "reminders",
          "dueNotes",
          "dueNotePayments",
          "dayStatus",
          "accounts",
          "locations",
        ]) {
          await db.collection(c).deleteMany({ godownId }, { session });
        }
        await k.godownSettings.deleteOne({ _id: godownId }, { session });
        await k.godowns.deleteOne({ _id: godownId }, { session });
        await logChanges(db, session, [
          { godownId: null, entity: "godown", entityId: godownId, rev: g.rev + 1 },
        ]);
        await audit(db, session, {
          userId: auth.user._id,
          deviceId: auth.device._id,
          godownId,
          entity: "godown",
          entityId: godownId,
          action: "void",
        });
      }),
    );
    return json({ ok: true });
  });
}
