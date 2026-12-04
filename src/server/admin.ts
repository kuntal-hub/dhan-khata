/**
 * Owner/admin services (spec §6.6, §9.16, §16, §17): integrity, storage usage, users & devices,
 * app settings, preferences, password, client error reports, backup / restore, year close.
 * Every godown-scoped read checks the caller's access (godown isolation on the server), and
 * every owner action stays inside the owner's own business (D57: one deployment, many owners;
 * another business's users, devices, Golas and logs look exactly like "not found").
 */
import { MongoServerError, type Db, type Filter } from "mongodb";
import { v7 as uuidv7 } from "uuid";
import { z } from "zod";
import { todayIST } from "@/domain/dates";
import { accountTotals, repostMismatches, trialOf } from "@/domain/integrity";
import { roleIn } from "@/domain/rbac";
import { GodownRoleSchema, type Doc } from "@/domain/schemas";
import { mergePrefChanges, type PrefValues } from "@/domain/userPrefs";
import { PrefChangeSchema } from "@/domain/userPrefsSchema";
import { serializeDerived } from "@/domain/v2/derive";
import { PROFIT_DOC_TYPES, periodProfit, profitBook, serialisePeriod } from "@/domain/v2/profit";
import { replayDocs } from "@/domain/v2/replay";
import { hashPassword, publicUser, verifyPassword } from "./auth";
import { audit, logChanges, type ChangeEntry } from "./changelog";
import { fromDbLine, publicDoc, toDbLine, toDbMove } from "./convert";
import { cols, getMongoClient, type ChangeLogDoc, type UserDoc } from "./db";
import { ApiError } from "./http";
import { getAppSettings } from "./push";
import { godownIdsFor } from "./rbac";
import {
  createUser,
  revokeDevice,
  setGodownAccess,
  signOutDevices,
  updateUserRecord,
} from "./users";

export function assertOwner(user: UserDoc): void {
  if (!user.isOwner || !user.active) throw new ApiError(403, "FORBIDDEN");
}

/** Ids of every user of one business (owner + staff). */
export async function businessUserIds(db: Db, businessId: string): Promise<string[]> {
  const users = await cols(db)
    .users.find({ businessId }, { projection: { _id: 1 } })
    .toArray();
  return users.map((u) => u._id);
}

/** A user of the owner's OWN business; anyone else is "not found". */
async function userOfBusiness(db: Db, owner: UserDoc, userId: string): Promise<UserDoc> {
  const u = await cols(db).users.findOne({ _id: userId });
  if (!u || u.businessId !== owner.businessId) throw new ApiError(404, "NOT_FOUND");
  return u;
}

/** Access entries may only name Golas of the owner's own business. */
async function assertAccessInBusiness(
  db: Db,
  owner: UserDoc,
  access: ReadonlyArray<{ godownId: string }>,
): Promise<void> {
  const ids = [...new Set(access.map((a) => a.godownId))];
  if (ids.length === 0) return;
  const n = await cols(db).godowns.countDocuments({
    _id: { $in: ids },
    businessId: owner.businessId,
  });
  if (n !== ids.length) throw new ApiError(400, "BAD_REQUEST", "godownId");
}

async function assertGodownAccess(db: Db, user: UserDoc, godownId: string): Promise<void> {
  if (!roleIn(user, godownId)) throw new ApiError(403, "FORBIDDEN");
  const g = await cols(db).godowns.findOne({ _id: godownId });
  // Never another business's Gola (§2.4): looks the same as "not found".
  if (!g || g.businessId !== user.businessId) throw new ApiError(404, "NOT_FOUND");
}

// ── Integrity (§6.6) ─────────────────────────────────────────────────────────

export interface ServerIntegrity {
  godownId: string;
  accounts: Record<string, string>;
  debitPaise: string;
  creditPaise: string;
  balanced: boolean;
  voucherCount: number;
  /** Vouchers whose stored lines differ from a fresh re-posting on the server. */
  repostMismatches: string[];
}

/** Owner only (spec §6.6.4): the server's per-account totals + its own checks for one godown. */
export async function serverIntegrity(
  db: Db,
  user: UserDoc,
  godownId: string,
): Promise<ServerIntegrity> {
  assertOwner(user);
  await assertGodownAccess(db, user, godownId);
  const k = cols(db);
  const [lines, vouchers] = await Promise.all([
    k.ledgerLines.find({ godownId }).toArray(),
    k.vouchers.find({ godownId }).toArray(),
  ]);
  const wire = lines.map(fromDbLine);
  const tb = trialOf(wire);
  return {
    godownId,
    accounts: accountTotals(wire),
    debitPaise: tb.debitPaise.toString(),
    creditPaise: tb.creditPaise.toString(),
    balanced: tb.balanced,
    voucherCount: vouchers.filter((v) => v.status === "active").length,
    repostMismatches: repostMismatches(vouchers as Doc[], wire),
  };
}

// ── Profit analysis (D62) ───────────────────────────────────────────────────

/**
 * The server's own profit of one Gola for a range, from the server's copy of its documents and
 * the same pure engine the devices run (`domain/v2/profit`): a device can compare its figures
 * with it. Not for the `entry` role.
 */
export async function serverProfit(
  db: Db,
  user: UserDoc,
  godownId: string,
  from?: string,
  to?: string,
): Promise<Record<string, string | number>> {
  await assertGodownAccess(db, user, godownId);
  if (roleIn(user, godownId) === "entry") throw new ApiError(403, "FORBIDDEN");
  const docs = (await cols(db)
    .vouchers.find({ godownId, type: { $in: [...PROFIT_DOC_TYPES] } })
    .toArray()) as Doc[];
  return {
    godownId,
    ...serialisePeriod(periodProfit(profitBook(docs), from, to)),
  };
}

/** Cron: refresh every godown's integrity summary (trial balance + counts). */
export async function recomputeIntegritySummaries(db: Db): Promise<number> {
  const k = cols(db);
  let n = 0;
  for (const g of await k.godowns.find({}).toArray()) {
    const [agg] = await k.ledgerLines
      .aggregate<{ dr: bigint | number; cr: bigint | number }>([
        { $match: { godownId: g._id } },
        { $group: { _id: null, dr: { $sum: "$debitPaise" }, cr: { $sum: "$creditPaise" } } },
      ])
      .toArray();
    const dr = BigInt(agg?.dr ?? 0);
    const cr = BigInt(agg?.cr ?? 0);
    await k.integritySummary.replaceOne(
      { _id: g._id },
      {
        at: new Date().toISOString(),
        balanced: dr === cr,
        totalDebitPaise: dr,
        totalCreditPaise: cr,
        voucherCount: await k.vouchers.countDocuments({ godownId: g._id, status: "active" }),
      },
      { upsert: true },
    );
    n++;
  }
  return n;
}

// ── Storage usage (§9.16, §17.3) ─────────────────────────────────────────────

const GODOWN_COLLECTIONS = [
  "vouchers",
  "ledgerLines",
  "stockMoves",
  "parties",
  "reminders",
  "dueNotes",
  "dueNotePayments",
  "changelog",
] as const;

export interface StorageUsage {
  totalBytes: number;
  limitBytes: number;
  godowns: Array<{ godownId: string; docs: number; approxBytes: number }>;
}

/**
 * Owner: database size and an approximate share of each of HIS Golas (documents × average
 * size). The database is shared by every business; only the owner's own Golas are listed.
 */
export async function storageUsage(db: Db, user: UserDoc): Promise<StorageUsage> {
  assertOwner(user);
  const stats = (await db.command({ dbStats: 1 })) as { dataSize?: number; indexSize?: number };
  const k = cols(db);
  const avg: Record<string, number> = {};
  for (const c of GODOWN_COLLECTIONS) {
    const count = await db.collection(c).estimatedDocumentCount();
    const [s] = await db
      .collection(c)
      .aggregate<{ size: number }>([
        { $sample: { size: 50 } },
        { $group: { _id: null, size: { $avg: { $bsonSize: "$$ROOT" } } } },
      ])
      .toArray();
    avg[c] = count > 0 ? (s?.size ?? 0) : 0;
  }
  const godowns = [];
  for (const g of await k.godowns.find({ businessId: user.businessId }).toArray()) {
    let docs = 0;
    let bytes = 0;
    for (const c of GODOWN_COLLECTIONS) {
      const n = await db.collection(c).countDocuments({ godownId: g._id });
      docs += n;
      bytes += n * (avg[c] ?? 0);
    }
    godowns.push({ godownId: g._id, docs, approxBytes: Math.round(bytes) });
  }
  return {
    totalBytes: (stats.dataSize ?? 0) + (stats.indexSize ?? 0),
    limitBytes: 512 * 1024 * 1024,
    godowns,
  };
}

// ── Users & devices (§9.16 App) ──────────────────────────────────────────────

export const AccessSchema = z.array(
  z.strictObject({
    godownId: z.string().min(1).max(64),
    role: GodownRoleSchema,
    consolidated: z.boolean().optional(),
  }),
);

export const CreateUserSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  phone: z.string().min(10).max(15),
  password: z.string().min(6).max(200),
  language: z.enum(["bn", "en"]).optional(),
  godownAccess: AccessSchema,
});

/** Owner: the users of HIS business and their devices (never another business's). */
export async function listUsers(db: Db, owner: UserDoc) {
  assertOwner(owner);
  const k = cols(db);
  const users = await k.users.find({ businessId: owner.businessId }).toArray();
  const devices = await k.devices.find({ userId: { $in: users.map((u) => u._id) } }).toArray();
  return {
    users: users.map(publicUser),
    devices: devices.map((d) => publicDoc(d)),
  };
}

export async function addUser(db: Db, owner: UserDoc, input: z.infer<typeof CreateUserSchema>) {
  assertOwner(owner);
  await assertAccessInBusiness(db, owner, input.godownAccess);
  const settings = await getAppSettings(db, owner.businessId);
  const existing = await cols(db).users.findOne({
    phone: input.phone.replace(/\D/g, "").slice(-10),
  });
  if (existing) throw new ApiError(409, "BAD_REQUEST", "phone");
  const u = await createUser(db, {
    businessId: owner.businessId,
    name: input.name,
    phone: input.phone,
    password: input.password,
    language: input.language ?? settings.defaultLanguage,
    godownAccess: input.godownAccess,
  });
  await audit(db, undefined, {
    userId: owner._id,
    deviceId: "server",
    entity: "user",
    entityId: u._id,
    action: "create",
  });
  return publicUser(u);
}

export async function updateUserAccess(
  db: Db,
  owner: UserDoc,
  userId: string,
  access: z.infer<typeof AccessSchema>,
  active?: boolean,
) {
  assertOwner(owner);
  const k = cols(db);
  const u = await userOfBusiness(db, owner, userId);
  if (u.isOwner) throw new ApiError(400, "BAD_REQUEST", "owner");
  await assertAccessInBusiness(db, owner, access);
  await setGodownAccess(db, userId, access);
  if (active !== undefined && active !== u.active) {
    const client = await getMongoClient();
    await client.withSession((session) =>
      session.withTransaction(async () => {
        const fresh = await k.users.findOne({ _id: userId }, { session });
        const rev = (fresh?.rev ?? 1) + 1;
        await k.users.updateOne(
          { _id: userId },
          { $set: { active, rev, updatedAt: new Date().toISOString() } },
          { session },
        );
        await logChanges(db, session, [{ godownId: null, entity: "user", entityId: userId, rev }]);
      }),
    );
    if (!active) await k.refreshTokens.deleteMany({ userId } as never);
  }
  await audit(db, undefined, {
    userId: owner._id,
    deviceId: "server",
    entity: "user",
    entityId: userId,
    action: "edit",
    detail: "access",
  });
}

export async function resetUserPassword(db: Db, owner: UserDoc, userId: string, password: string) {
  assertOwner(owner);
  if (password.length < 6) throw new ApiError(400, "BAD_REQUEST", "password");
  await userOfBusiness(db, owner, userId);
  await cols(db).users.updateOne(
    { _id: userId, businessId: owner.businessId },
    { $set: { passwordHash: await hashPassword(password) } },
  );
  // The user's devices sign in again with the new password, told why (D60).
  await signOutDevices(db, { userId }, "PASSWORD_CHANGED");
  await audit(db, undefined, {
    userId: owner._id,
    deviceId: "server",
    entity: "user",
    entityId: userId,
    action: "edit",
    detail: "password-reset",
  });
}

export async function revokeUserDevice(db: Db, owner: UserDoc, deviceId: string) {
  assertOwner(owner);
  const d = await cols(db).devices.findOne({ _id: deviceId });
  if (!d) throw new ApiError(404, "NOT_FOUND");
  await userOfBusiness(db, owner, d.userId);
  await revokeDevice(db, deviceId, owner._id);
}

// ── Me: synced settings + password ───────────────────────────────────────────

export const PrefsSchema = z.strictObject({
  /** Settings changed on a device, each with the time the user changed it (D57). */
  changes: z.array(PrefChangeSchema).max(20).default([]),
  name: z.string().trim().min(1).max(80).optional(),
});

/**
 * Settings that follow the user to every device (D57): merged per setting, the latest change
 * wins (`mergePrefChanges`); a change that loses to a newer one from another device is dropped.
 * Published as a new user revision, so the user's other devices pick it up on their next pull.
 * Returns the user as stored, so the device can line up at once.
 */
export async function setMyPrefs(
  db: Db,
  user: UserDoc,
  input: z.input<typeof PrefsSchema>,
): Promise<UserDoc> {
  const body = PrefsSchema.parse(input);
  return updateUserRecord(db, user._id, (cur) => {
    const merged = mergePrefChanges(
      {
        values: {
          language: cur.language,
          digits: cur.digits,
          ...(cur.theme ? { theme: cur.theme } : {}),
        },
        at: cur.prefsAt ?? {},
      },
      body.changes,
      new Date().toISOString(),
    );
    const nameChanged = body.name !== undefined && body.name !== cur.name;
    if (merged.changed.length === 0 && !nameChanged) return null;
    const set: Partial<UserDoc> = { prefsAt: merged.at };
    for (const key of merged.changed) {
      (set as Record<string, unknown>)[key] = (merged.values as PrefValues)[key];
    }
    if (nameChanged) set.name = body.name!;
    return { set };
  });
}

/**
 * Change my password. Normally needs the current one. An account whose password was set by the
 * operator (`mustChangePassword`) has just signed in with it, so the current one isn't asked
 * again; the new one must differ from it. Clears the flag (published to all the user's devices).
 */
export async function changeMyPassword(
  db: Db,
  user: UserDoc,
  current: string | undefined,
  next: string,
  deviceId = "server",
): Promise<UserDoc> {
  if (next.length < 8) throw new ApiError(400, "BAD_REQUEST", "password");
  const forced = user.mustChangePassword === true;
  if (!forced || current !== undefined) {
    if (current === undefined || !(await verifyPassword(user.passwordHash, current))) {
      throw new ApiError(401, "BAD_CREDENTIALS");
    }
  }
  if (await verifyPassword(user.passwordHash, next)) throw new ApiError(400, "PASSWORD_SAME");
  const passwordHash = await hashPassword(next);
  const stored = await updateUserRecord(db, user._id, () => ({
    set: { passwordHash, passwordChangedAt: new Date().toISOString() },
    unset: ["mustChangePassword"],
  }));
  // My other devices sign in again with the new password (told why); this one stays (D60).
  await signOutDevices(db, { userId: user._id, exceptDeviceId: deviceId }, "PASSWORD_CHANGED");
  await audit(db, undefined, {
    userId: user._id,
    deviceId,
    entity: "user",
    entityId: user._id,
    action: "edit",
    detail: forced ? "password-first" : "password",
  });
  return stored;
}

export const AppSettingsSchema = z.strictObject({
  digestHour: z.number().int().min(0).max(23),
  defaultLanguage: z.enum(["bn", "en"]),
});

/** Owner: HIS business's app settings (digest hour, default language for new staff). */
export async function setAppSettings(
  db: Db,
  owner: UserDoc,
  input: z.infer<typeof AppSettingsSchema>,
) {
  assertOwner(owner);
  await cols(db).appSettings.updateOne(
    { _id: owner.businessId },
    { $set: { ...input, updatedAt: new Date().toISOString() } },
    { upsert: true },
  );
}

// ── Client error reports (§16) ───────────────────────────────────────────────

export const ClientErrorsSchema = z.strictObject({
  errors: z
    .array(
      z.strictObject({
        at: z.string().max(40),
        route: z.string().max(200),
        message: z.string().max(1000),
        stack: z.string().max(4000).optional(),
        appVersion: z.string().max(40).optional(),
      }),
    )
    .max(50),
});

export async function recordClientErrors(
  db: Db,
  user: UserDoc,
  deviceId: string,
  input: z.infer<typeof ClientErrorsSchema>,
): Promise<number> {
  if (input.errors.length === 0) return 0;
  await cols(db).clientErrors.insertMany(
    input.errors.map((e) => ({
      _id: uuidv7(),
      at: new Date(e.at),
      businessId: user.businessId,
      userId: user._id,
      deviceId,
      route: e.route,
      message: e.message,
      ...(e.stack ? { stack: e.stack } : {}),
      ...(e.appVersion ? { appVersion: e.appVersion } : {}),
    })),
  );
  return input.errors.length;
}

/** Owner: error reports from HIS business's devices (older reports matched by user). */
export async function listClientErrors(db: Db, owner: UserDoc) {
  assertOwner(owner);
  const userIds = await businessUserIds(db, owner.businessId);
  return cols(db)
    .clientErrors.find({
      $or: [
        { businessId: owner.businessId },
        { businessId: { $exists: false }, userId: { $in: userIds } },
      ],
    })
    .sort({ at: -1 })
    .limit(100)
    .toArray();
}

// ── Backup / restore (§17.1–17.2) ────────────────────────────────────────────

export const BACKUP_FORMAT = "dhan-gola-backup";

/** Business collections in a backup; derived rows (lines/moves) are rebuilt on restore. */
const BACKUP_COLLECTIONS = [
  "businesses",
  "godowns",
  "godownSettings",
  "accounts",
  "locations",
  "parties",
  "varieties",
  "bankAccounts",
  "vehicles",
  "places",
  "expenseCategories",
  "vouchers",
  "reminders",
  "dueNotes",
  "dueNotePayments",
  "dayStatus",
] as const;
type BackupCollection = (typeof BACKUP_COLLECTIONS)[number];

export interface Backup {
  format: typeof BACKUP_FORMAT;
  version: 2;
  createdAt: string;
  godownIds: string[];
  collections: Record<BackupCollection, unknown[]>;
}

/** Owner: full backup of one godown or all godowns (JSON-safe; amounts stay decimal strings). */
export async function makeBackup(db: Db, owner: UserDoc, godownId?: string): Promise<Backup> {
  assertOwner(owner);
  const ids = godownId ? [godownId] : await godownIdsFor(db, owner);
  if (godownId) await assertGodownAccess(db, owner, godownId);
  const collections = {} as Record<BackupCollection, unknown[]>;
  for (const c of BACKUP_COLLECTIONS) {
    const filter =
      c === "businesses"
        ? { _id: owner.businessId }
        : c === "godowns"
          ? { _id: { $in: ids } }
          : { godownId: { $in: ids } };
    const docs = await db
      .collection(c)
      .find(filter as never)
      .toArray();
    collections[c] = docs.map((d) => {
      const { serverSeq: _s, ...rest } = publicDoc(d) as Record<string, unknown>;
      return rest;
    });
  }
  await audit(db, undefined, {
    userId: owner._id,
    deviceId: "server",
    ...(godownId ? { godownId } : {}),
    entity: "backup",
    entityId: godownId ?? "all",
    action: "export",
  });
  return {
    format: BACKUP_FORMAT,
    version: 2,
    createdAt: new Date().toISOString(),
    godownIds: ids,
    collections,
  };
}

/**
 * Restore a backup (spec §17.2): inserts every document, rebuilds ledger lines and stock moves by
 * re-posting in canonical order, and writes changelog entries so devices download everything.
 * Returns per-collection counts. Where it goes (D57: many businesses share the database):
 *  - an owner (in-app) restores into HIS business, which must have no Gola yet;
 *  - the CLI with `businessId` restores into that business (no Gola yet);
 *  - the CLI without it restores a whole deployment into a database with no Golas at all.
 * Restored into a business, every record takes that business's id and the backup's business
 * profile is not applied. Records whose ids already exist (e.g. another business's) abort the
 * whole restore: nothing is written.
 */
export async function restoreBackup(
  db: Db,
  owner: UserDoc | null,
  backup: Backup,
  opts: { businessId?: string } = {},
): Promise<Record<string, number>> {
  if (owner) assertOwner(owner);
  if (backup.format !== BACKUP_FORMAT || backup.version !== 2) {
    throw new ApiError(400, "BAD_REQUEST", "format");
  }
  const k = cols(db);
  const target = owner?.businessId ?? opts.businessId;
  if (target) {
    if (!(await k.businesses.findOne({ _id: target }))) throw new ApiError(404, "NOT_FOUND");
    if ((await k.godowns.countDocuments({ businessId: target })) > 0) {
      throw new ApiError(409, "BAD_REQUEST", "not-empty");
    }
  } else if ((await k.godowns.countDocuments({})) > 0) {
    throw new ApiError(409, "BAD_REQUEST", "not-empty");
  }
  // Every record as it will be stored (restored into a business: that business's id).
  const prepared = {} as Record<BackupCollection, Array<Record<string, unknown>>>;
  for (const c of BACKUP_COLLECTIONS) {
    prepared[c] =
      target && c === "businesses"
        ? []
        : ((backup.collections[c] ?? []) as Array<Record<string, unknown>>).map((d) =>
            target && "businessId" in d ? { ...d, businessId: target } : d,
          );
  }
  const counts: Record<string, number> = {};
  const client = await getMongoClient();
  try {
    await client.withSession((session) =>
      session.withTransaction(async () => {
        const entries: ChangeEntry[] = [];
        for (const c of BACKUP_COLLECTIONS) {
          const docs = prepared[c];
          counts[c] = docs.length;
          if (docs.length === 0) continue;
          await db.collection(c).insertMany(docs as never[], { session });
          if (c === "accounts" || c === "locations") continue;
          for (const d of docs) {
            const global = c === "godowns" || c === "businesses";
            entries.push({
              godownId: global ? null : String(d.godownId),
              entity: c === "godowns" ? "godown" : (ENTITY_OF[c] ?? c),
              entityId: String(d._id),
              rev: Number(d.rev ?? 1),
            });
          }
        }
        // Re-post every document per Gola (canonical order) → ledger lines + stock moves.
        const vouchers = prepared.vouchers as unknown as Doc[];
        const byGodown = new Map<string, Doc[]>();
        for (const v of vouchers) {
          byGodown.set(v.godownId, [...(byGodown.get(v.godownId) ?? []), v]);
        }
        let lines = 0;
        for (const vs of byGodown.values()) {
          for (const r of replayDocs(vs).results) {
            const d = serializeDerived(r.doc, { lines: r.lines, moves: r.moves });
            if (d.lines.length) await k.ledgerLines.insertMany(d.lines.map(toDbLine), { session });
            if (d.moves.length) await k.stockMoves.insertMany(d.moves.map(toDbMove), { session });
            lines += d.lines.length;
          }
        }
        counts.ledgerLines = lines;
        // Changelog in chunks (pull feed) + serverSeq on the docs.
        for (let i = 0; i < entries.length; i += 1000) {
          const chunk = entries.slice(i, i + 1000);
          const seqs = await logChanges(db, session, chunk);
          for (let j = 0; j < chunk.length; j++) {
            const e = chunk[j]!;
            const coll = e.entity === "godown" ? "godowns" : COLLECTION_OF[e.entity];
            if (coll) {
              await db
                .collection(coll)
                .updateOne(
                  { _id: e.entityId } as never,
                  { $set: { serverSeq: seqs[j] } },
                  { session },
                );
            }
          }
        }
      }),
    );
  } catch (e) {
    // A record id that already exists (another business's, or restored before): nothing written.
    if (e instanceof MongoServerError && e.code === 11000) {
      throw new ApiError(409, "BAD_REQUEST", "ids-exist");
    }
    throw e;
  }
  if (owner) {
    await audit(db, undefined, {
      userId: owner._id,
      deviceId: "server",
      entity: "backup",
      entityId: "restore",
      action: "edit",
      detail: JSON.stringify(counts),
    });
  }
  return counts;
}

const ENTITY_OF: Record<string, string> = {
  businesses: "business",
  godownSettings: "godownSettings",
  parties: "party",
  varieties: "variety",
  bankAccounts: "bankAccount",
  vehicles: "vehicle",
  places: "place",
  expenseCategories: "expenseCategory",
  vouchers: "voucher",
  reminders: "reminder",
  dueNotes: "dueNote",
  dueNotePayments: "dueNotePayment",
  dayStatus: "dayStatus",
};
const COLLECTION_OF: Record<string, string> = Object.fromEntries(
  Object.entries(ENTITY_OF).map(([c, e]) => [e, c]),
);

// ── Year close (§17.4) ───────────────────────────────────────────────────────

/**
 * "বছর বন্ধ": keep only the latest changelog entry per document (devices with any cursor still
 * receive every document's current state) and drop appliedOps older than 30 days. Vouchers and
 * ledger lines are kept. Only the owner's OWN business is touched (D57). Returns the number of
 * changelog entries removed.
 */
export async function compactSyncLogs(
  db: Db,
  owner: UserDoc,
): Promise<{ changelog: number; appliedOps: number }> {
  assertOwner(owner);
  const k = cols(db);
  const godownIds = (
    await k.godowns.find({ businessId: owner.businessId }, { projection: { _id: 1 } }).toArray()
  ).map((g) => g._id);
  const userIds = await businessUserIds(db, owner.businessId);
  const scope: Filter<ChangeLogDoc> = {
    $or: [
      { godownId: { $in: godownIds } },
      { godownId: null, entity: "godown", entityId: { $in: godownIds } },
      { godownId: null, entity: "user", entityId: { $in: userIds } },
      { godownId: null, entity: "business", entityId: owner.businessId },
    ],
  };
  const latest = await k.changelog
    .aggregate<{ _id: unknown; keep: number }>([
      { $match: scope },
      { $group: { _id: { e: "$entity", id: "$entityId" }, keep: { $max: "$serverSeq" } } },
    ])
    .toArray();
  const keep = new Set(latest.map((l) => l.keep));
  const all = await k.changelog.find(scope, { projection: { serverSeq: 1 } }).toArray();
  const drop = all.filter((c) => !keep.has(c.serverSeq)).map((c) => c.serverSeq);
  let removed = 0;
  for (let i = 0; i < drop.length; i += 5000) {
    removed += (await k.changelog.deleteMany({ serverSeq: { $in: drop.slice(i, i + 5000) } }))
      .deletedCount;
  }
  const cutoff = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  const ops = (
    await k.appliedOps.deleteMany({ appliedAt: { $lt: cutoff }, userId: { $in: userIds } })
  ).deletedCount;
  await audit(db, undefined, {
    userId: owner._id,
    deviceId: "server",
    entity: "changelog",
    entityId: todayIST(),
    action: "edit",
    detail: `compact ${removed}/${ops}`,
  });
  return { changelog: removed, appliedOps: ops };
}
