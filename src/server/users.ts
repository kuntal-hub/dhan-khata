/** Users and devices (spec §2, §8.4). */
import type { Db } from "mongodb";
import { v7 as uuidv7 } from "uuid";
import { deviceCodeFromIndex } from "@/domain/numbering";
import { normalizePhone } from "@/domain/phone";
import type { Device, GodownRole } from "@/domain/schemas";
import { hashPassword } from "./auth";
import { audit, logChanges } from "./changelog";
import { cols, getMongoClient, type UserDoc } from "./db";
import { ApiError } from "./http";

export interface CreateUserInput {
  businessId: string;
  name: string;
  phone: string;
  password: string;
  isOwner?: boolean;
  godownAccess?: UserDoc["godownAccess"];
  language?: "bn" | "en";
  /** Hash of the account recovery code (owner registration / recovery). */
  recoveryCodeHash?: string;
  /** The password was chosen by someone else (operator script): the user must replace it. */
  mustChangePassword?: boolean;
}

export async function createUser(db: Db, input: CreateUserInput): Promise<UserDoc> {
  const phone = normalizePhone(input.phone);
  if (!phone) throw new ApiError(400, "BAD_REQUEST", "phone");
  if (input.password.length < 8) throw new ApiError(400, "BAD_REQUEST", "password");
  const now = new Date().toISOString();
  const user: UserDoc = {
    _id: uuidv7(),
    businessId: input.businessId,
    name: input.name.trim(),
    phone,
    passwordHash: await hashPassword(input.password),
    ...(input.recoveryCodeHash ? { recoveryCodeHash: input.recoveryCodeHash } : {}),
    isOwner: input.isOwner ?? false,
    godownAccess: input.godownAccess ?? [],
    language: input.language ?? "bn",
    digits: input.language === "en" ? "en" : "bn",
    // Synced settings from day one (D57): every device of this user shows these.
    prefsAt: { language: now, digits: now },
    ...(input.mustChangePassword ? { mustChangePassword: true } : {}),
    active: true,
    createdAt: now,
    accessVersion: 0,
    rev: 1,
    updatedAt: now,
  };
  const client = await getMongoClient();
  await client.withSession((session) =>
    session.withTransaction(async () => {
      await cols(db).users.insertOne(user, { session });
      await logChanges(db, session, [
        { godownId: null, entity: "user", entityId: user._id, rev: 1 },
      ]);
    }),
  );
  return user;
}

/**
 * Change fields of a user record as a new revision and publish it in the pull feed, so every
 * device of that user receives it (password flag, synced settings, active). Returns the stored
 * user. `build` sees the current record inside the transaction.
 */
export async function updateUserRecord(
  db: Db,
  userId: string,
  build: (current: UserDoc) => { set?: Partial<UserDoc>; unset?: Array<keyof UserDoc> } | null,
): Promise<UserDoc> {
  const client = await getMongoClient();
  let out: UserDoc | null = null;
  await client.withSession((session) =>
    session.withTransaction(async () => {
      const k = cols(db);
      const user = await k.users.findOne({ _id: userId }, { session });
      if (!user) throw new ApiError(404, "NOT_FOUND");
      const change = build(user);
      if (!change) {
        out = user;
        return;
      }
      const rev = (user.rev ?? 1) + 1;
      const updatedAt = new Date().toISOString();
      const [serverSeq] = await logChanges(db, session, [
        { godownId: null, entity: "user", entityId: userId, rev },
      ]);
      await k.users.updateOne(
        { _id: userId },
        {
          $set: { ...change.set, rev, updatedAt, serverSeq: serverSeq! },
          ...(change.unset?.length
            ? { $unset: Object.fromEntries(change.unset.map((f) => [f, ""])) }
            : {}),
        },
        { session },
      );
      out = await k.users.findOne({ _id: userId }, { session });
    }),
  );
  return out!;
}

/** Replace a user's godown access (bumps accessVersion → devices purge/bootstrap on next pull). */
export async function setGodownAccess(
  db: Db,
  userId: string,
  access: Array<{ godownId: string; role: GodownRole; consolidated?: boolean }>,
): Promise<void> {
  const client = await getMongoClient();
  await client.withSession((session) =>
    session.withTransaction(async () => {
      const k = cols(db);
      const user = await k.users.findOne({ _id: userId }, { session });
      if (!user) throw new ApiError(404, "NOT_FOUND");
      const rev = (user.rev ?? 1) + 1;
      await k.users.updateOne(
        { _id: userId },
        {
          $set: {
            godownAccess: access,
            rev,
            updatedAt: new Date().toISOString(),
            accessVersion: (user.accessVersion ?? 0) + 1,
          },
        },
        { session },
      );
      await logChanges(db, session, [{ godownId: null, entity: "user", entityId: userId, rev }]);
    }),
  );
}

/**
 * Register (or re-register) a device on login. A new device gets the next code
 * (A … Z, AA …); an existing device keeps its code forever (voucher numbers stay unique).
 */
export async function registerDevice(
  db: Db,
  deviceId: string,
  userId: string,
  label: string,
  userAgent: string,
): Promise<Device> {
  const k = cols(db);
  const now = new Date().toISOString();
  const existing = await k.devices.findOne({ _id: deviceId });
  if (existing) {
    if (existing.revokedAt) throw new ApiError(401, "DEVICE_REVOKED");
    await k.devices.updateOne(
      { _id: deviceId },
      { $set: { userId, label, userAgent: userAgent.slice(0, 400), lastSeenAt: now } },
    );
    return { ...existing, userId, label, lastSeenAt: now };
  }
  const counter = await k.counters.findOneAndUpdate(
    { _id: "deviceCode" },
    { $inc: { value: 1 } },
    { upsert: true, returnDocument: "after" },
  );
  const raw = counter?.value ?? 1;
  const index = (typeof raw === "bigint" ? Number(raw) : raw) - 1;
  const device: Device = {
    _id: deviceId,
    userId,
    code: deviceCodeFromIndex(index),
    label: label.slice(0, 80),
    lastSeenAt: now,
    userAgent: userAgent.slice(0, 400),
  };
  await k.devices.insertOne(device);
  return device;
}

export async function revokeDevice(db: Db, deviceId: string, byUserId: string): Promise<void> {
  await cols(db).devices.updateOne(
    { _id: deviceId },
    { $set: { revokedAt: new Date().toISOString() } },
  );
  await audit(db, undefined, {
    userId: byUserId,
    deviceId,
    entity: "device",
    entityId: deviceId,
    action: "edit",
    detail: "revoked",
  });
}
