/**
 * MongoDB access (spec §15): one MongoClient cached on `globalThis` across invocations,
 * `maxPoolSize: 5`, `serverSelectionTimeoutMS: 8000`. Int64 values come back as `bigint`
 * (`useBigInt64`) — derived money/weight fields are stored as Int64 (Long) and summed in Mongo.
 */
import { MongoClient, type ClientSession, type Collection, type Db } from "mongodb";
import type {
  BankAccount,
  Business,
  DayStatus,
  Doc,
  Device,
  ExpenseCategory,
  Godown,
  GodownSettings,
  Party,
  Place,
  PushOpResult,
  Reminder,
  User,
  Variety,
  Vehicle,
} from "@/domain/schemas";
import type { DueNote, DueNotePayment } from "@/domain/dueNotebook";
import { serverEnv } from "./env";

/** Server-only bookkeeping kept on master documents (never sent to clients). */
export interface ServerMeta {
  /** field → rev at which it last changed (field-level merge, spec §12.5). */
  fieldRev?: Record<string, number>;
}

type WithMeta<T> = T & { _m?: ServerMeta };

export interface DbLedgerLine {
  _id: string;
  businessId: string;
  godownId: string;
  voucherId: string;
  voucherRev: number;
  voucherType: string;
  date: string;
  account: string;
  debitPaise: bigint;
  creditPaise: bigint;
  partyId?: string;
  varietyId?: string;
  vehicleId?: string;
  fy: string;
}

export interface DbStockMove {
  _id: string;
  businessId: string;
  godownId: string;
  voucherId: string;
  voucherRev: number;
  voucherType: string;
  date: string;
  product: "PADDY" | "RICE" | "OTHER";
  otherProductName?: string;
  varietyId?: string;
  location: "WAREHOUSE" | "MILL" | "TRANSIT";
  millPartyId?: string;
  groupId?: string;
  qtyG: bigint;
  valuePaise: bigint;
  bags?: number;
  ord: string;
}

export interface ChangeLogDoc {
  serverSeq: number;
  godownId: string | null;
  entity: string;
  entityId: string;
  rev: number;
  at: Date;
}

export interface UserDoc extends User {
  passwordHash: string;
  /** Hash of the account recovery code (shown to the owner once). */
  recoveryCodeHash?: string;
}

export interface RefreshTokenDoc {
  _id: string; // SHA-256 of the token (before D60: HMAC with AUTH_REFRESH_SECRET)
  userId: string;
  deviceId: string;
  familyId: string;
  createdAt: Date;
  expiresAt: Date;
  usedAt?: Date;
}

export interface AppliedOpDoc {
  _id: string; // opId
  deviceId: string;
  userId: string;
  /** The business it was applied for (absent on ops applied before D57). */
  businessId?: string;
  appliedAt: Date;
  result: Pick<PushOpResult, "opId" | "result" | "serverSeq" | "rev">;
}

export interface AuditDoc {
  _id: string;
  at: Date;
  userId: string;
  deviceId: string;
  godownId?: string;
  entity: string;
  entityId: string;
  action:
    | "create"
    | "edit"
    | "void"
    | "unlock"
    | "login"
    | "logout"
    | "export"
    | "archive"
    | "register"
    | "password_reset"
    | "recovery_regenerate"
    | "business_edit"
    | "due_date"
    | "delete";
  opId?: string;
  rev?: number;
  detail?: string;
}

export interface PushSubscriptionDoc {
  /** = the subscription endpoint (unique per browser install). */
  _id: string;
  userId: string;
  deviceId: string;
  keys: { p256dh: string; auth: string };
  createdAt: string;
}

/**
 * Per-business app settings (owner), `_id` = businessId (D57). Before multi-owner there was one
 * deployment-wide document `_id: "app"`; `migrateMultiOwner` copies it to the original business.
 */
export interface AppSettingsDoc {
  _id: string;
  /** Hour (IST, 0–23) of the daily reminder digest. */
  digestHour: number;
  defaultLanguage: "bn" | "en";
  /** IST date the last digest went out (the cron is idempotent per day). */
  lastDigestDate?: string;
  updatedAt: string;
}

export interface ClientErrorDoc {
  _id: string;
  at: Date;
  /** Absent on reports saved before multi-owner (those are matched by userId). */
  businessId?: string;
  userId: string;
  deviceId: string;
  route: string;
  message: string;
  stack?: string;
  appVersion?: string;
}

export interface IntegritySummaryDoc {
  /** = godownId */
  _id: string;
  at: string;
  balanced: boolean;
  totalDebitPaise: bigint;
  totalCreditPaise: bigint;
  voucherCount: number;
}

export interface ConflictDoc {
  _id: string;
  at: Date;
  godownId: string;
  entity: string;
  entityId: string;
  field: string;
  mine: unknown;
  server: unknown;
  opId: string;
  userId: string;
  deviceId: string;
  resolved: boolean;
}

export interface Collections {
  businesses: Collection<Business>;
  godowns: Collection<WithMeta<Godown>>;
  users: Collection<UserDoc>;
  devices: Collection<Device>;
  vouchers: Collection<Doc>;
  parties: Collection<WithMeta<Party>>;
  varieties: Collection<WithMeta<Variety>>;
  bankAccounts: Collection<WithMeta<BankAccount>>;
  vehicles: Collection<WithMeta<Vehicle>>;
  places: Collection<WithMeta<Place>>;
  expenseCategories: Collection<WithMeta<ExpenseCategory>>;
  godownSettings: Collection<WithMeta<GodownSettings>>;
  dayStatus: Collection<DayStatus>;
  transfers: Collection<{ _id: string; godownId: string }>;
  pushSubscriptions: Collection<PushSubscriptionDoc>;
  appSettings: Collection<AppSettingsDoc>;
  clientErrors: Collection<ClientErrorDoc>;
  integritySummary: Collection<IntegritySummaryDoc>;
  reminders: Collection<WithMeta<Reminder>>;
  /** Due Notebook memo (D58): outside the books. */
  dueNotes: Collection<DueNote>;
  dueNotePayments: Collection<DueNotePayment>;
  ledgerLines: Collection<DbLedgerLine>;
  stockMoves: Collection<DbStockMove>;
  changelog: Collection<ChangeLogDoc>;
  counters: Collection<{ _id: string; value: number | bigint }>;
  appliedOps: Collection<AppliedOpDoc>;
  audit: Collection<AuditDoc>;
  conflicts: Collection<ConflictDoc>;
  refreshTokens: Collection<RefreshTokenDoc>;
  loginAttempts: Collection<{ _id: string; key: string; at: Date; expiresAt: Date }>;
  accounts: Collection<{
    _id: string;
    godownId: string;
    key: string;
    type: string;
    i18nKey: string;
  }>;
  locations: Collection<{
    _id: string;
    godownId: string;
    code: string;
    system: boolean;
    i18nKey: string;
  }>;
}

interface MongoCache {
  uri: string;
  client: MongoClient;
  connecting: Promise<MongoClient>;
  indexes?: Promise<void>;
}

declare global {
  var __dkMongo: MongoCache | undefined;
}

export function mongoClientOptions() {
  return {
    maxPoolSize: 5,
    serverSelectionTimeoutMS: 8000,
    useBigInt64: true,
    ignoreUndefined: true,
    appName: "dhan-gola",
  } as const;
}

export async function getMongoClient(): Promise<MongoClient> {
  const { mongoUri } = serverEnv();
  let cache = globalThis.__dkMongo;
  if (!cache || cache.uri !== mongoUri) {
    const client = new MongoClient(mongoUri, mongoClientOptions());
    cache = { uri: mongoUri, client, connecting: client.connect() };
    globalThis.__dkMongo = cache;
  }
  return cache.connecting;
}

export async function getDb(): Promise<Db> {
  const client = await getMongoClient();
  const db = client.db(serverEnv().dbName);
  const cache = globalThis.__dkMongo!;
  if (!cache.indexes) {
    cache.indexes = ensureIndexes(db)
      .then(() => upgradeQuietly(db))
      .catch((e) => {
        cache.indexes = undefined;
        throw e;
      });
  }
  await cache.indexes;
  return db;
}

export function cols(db: Db): Collections {
  const c = <T extends object>(name: string) => db.collection<T>(name);
  return {
    businesses: c("businesses"),
    godowns: c("godowns"),
    users: c("users"),
    devices: c("devices"),
    vouchers: c("vouchers"),
    parties: c("parties"),
    varieties: c("varieties"),
    bankAccounts: c("bankAccounts"),
    vehicles: c("vehicles"),
    places: c("places"),
    expenseCategories: c("expenseCategories"),
    godownSettings: c("godownSettings"),
    dayStatus: c("dayStatus"),
    transfers: c("transfers"),
    pushSubscriptions: c("pushSubscriptions"),
    appSettings: c("appSettings"),
    clientErrors: c("clientErrors"),
    integritySummary: c("integritySummary"),
    reminders: c("reminders"),
    dueNotes: c("dueNotes"),
    dueNotePayments: c("dueNotePayments"),
    ledgerLines: c("ledgerLines"),
    stockMoves: c("stockMoves"),
    changelog: c("changelog"),
    counters: c("counters"),
    appliedOps: c("appliedOps"),
    audit: c("audit"),
    conflicts: c("conflicts"),
    refreshTokens: c("refreshTokens"),
    loginAttempts: c("loginAttempts"),
    accounts: c("accounts"),
    locations: c("locations"),
  };
}

/** Indexes per spec §8.5 (every business index starts with godownId) plus auth/sync helpers. */
export async function ensureIndexes(db: Db): Promise<void> {
  const k = cols(db);
  await Promise.all([
    // Every business index starts with businessId + godownId (requirement_v2 §10).
    k.vouchers.createIndexes([
      { key: { businessId: 1, godownId: 1, type: 1 } },
      { key: { businessId: 1, godownId: 1, partyId: 1 } },
      { key: { businessId: 1, godownId: 1, transactionDate: -1 } },
      { key: { businessId: 1, godownId: 1, paymentDate: -1 } },
      { key: { businessId: 1, godownId: 1, expenseDate: -1 } },
      { key: { businessId: 1, godownId: 1, "source.id": 1 } },
      { key: { businessId: 1, godownId: 1, dispatchId: 1 } },
      // Unique per business (D57): two owners may both have a Gola "RP", and one phone may be
      // used by both, so the same number can exist in two businesses. Replaces `number_1`.
      { key: { businessId: 1, number: 1 }, unique: true },
      { key: { godownId: 1, groupId: 1 } },
      { key: { serverSeq: 1 } },
    ]),
    k.ledgerLines.createIndexes([
      { key: { businessId: 1, godownId: 1, account: 1, date: 1 } },
      { key: { businessId: 1, godownId: 1, partyId: 1, date: 1 } },
      { key: { voucherId: 1 } },
    ]),
    k.stockMoves.createIndexes([
      { key: { businessId: 1, godownId: 1, product: 1, location: 1, date: 1 } },
      { key: { businessId: 1, godownId: 1, product: 1, location: 1, ord: 1 } },
      { key: { voucherId: 1 } },
    ]),
    k.changelog.createIndexes([
      { key: { serverSeq: 1 }, unique: true },
      { key: { godownId: 1, serverSeq: 1 } },
    ]),
    k.appliedOps.createIndexes([{ key: { appliedAt: 1 }, expireAfterSeconds: 180 * 24 * 3600 }]),
    k.parties.createIndexes([
      { key: { godownId: 1, name: 1 } },
      { key: { godownId: 1, phone: 1 } },
      { key: { godownId: 1, roles: 1 } },
      { key: { godownId: 1, searchKey: 1 } },
    ]),
    // A Gola code is unique within its business (D57); replaces the deployment-wide `code_1`.
    k.godowns.createIndexes([{ key: { businessId: 1, code: 1 }, unique: true }]),
    k.users.createIndexes([{ key: { phone: 1 }, unique: true }, { key: { businessId: 1 } }]),
    k.devices.createIndexes([{ key: { userId: 1 } }]),
    k.varieties.createIndexes([{ key: { godownId: 1 } }]),
    k.bankAccounts.createIndexes([{ key: { godownId: 1 } }]),
    k.vehicles.createIndexes([{ key: { godownId: 1, number: 1 } }]),
    k.places.createIndexes([{ key: { godownId: 1 } }]),
    k.expenseCategories.createIndexes([{ key: { godownId: 1, code: 1 }, unique: true }]),
    k.dayStatus.createIndexes([{ key: { godownId: 1, date: 1 } }]),
    k.transfers.createIndexes([{ key: { godownId: 1, status: 1 } }]),
    k.pushSubscriptions.createIndexes([{ key: { userId: 1 } }]),
    k.clientErrors.createIndexes([
      { key: { at: -1 } },
      { key: { at: 1 }, expireAfterSeconds: 90 * 24 * 3600 },
    ]),
    k.reminders.createIndexes([
      { key: { godownId: 1, dueDate: 1 } },
      { key: { godownId: 1, status: 1 } },
    ]),
    k.dueNotes.createIndexes([{ key: { businessId: 1, godownId: 1, status: 1 } }]),
    k.dueNotePayments.createIndexes([
      { key: { businessId: 1, godownId: 1 } },
      { key: { noteId: 1 } },
    ]),
    k.audit.createIndexes([{ key: { godownId: 1, at: -1 } }]),
    k.conflicts.createIndexes([{ key: { godownId: 1, at: -1 } }]),
    k.refreshTokens.createIndexes([
      { key: { expiresAt: 1 }, expireAfterSeconds: 0 },
      { key: { familyId: 1 } },
    ]),
    k.loginAttempts.createIndexes([
      { key: { expiresAt: 1 }, expireAfterSeconds: 0 },
      { key: { key: 1, at: 1 } },
    ]),
    k.accounts.createIndexes([{ key: { godownId: 1, key: 1 }, unique: true }]),
    k.businesses.createIndexes([{ key: { createdAt: 1 } }]),
  ]);
}

/**
 * The multi-owner upgrade steps (D57), after the indexes. A failure here must never stop the app
 * from serving: it is logged and retried at the next start. Until then the old, stricter
 * deployment-wide uniqueness simply stays (safe: it only refuses, never loses data).
 */
async function upgradeQuietly(db: Db): Promise<void> {
  try {
    await upgradeMultiOwner(db);
  } catch (e) {
    console.error(
      JSON.stringify({
        event: "MULTI_OWNER_UPGRADE_FAILED",
        error: e instanceof Error ? e.message : String(e),
      }),
    );
  }
}

/** The multi-owner upgrade (D57), throwing: for scripts and tests (call after `ensureIndexes`). */
export async function upgradeMultiOwner(db: Db): Promise<void> {
  await dropLegacyIndexes(db);
  await migrateMultiOwner(db);
}

/**
 * The per-business unique indexes (`ensureIndexes`) replace the old deployment-wide ones, which
 * can go once the new ones exist. Dropping an index never touches a document.
 */
export async function dropLegacyIndexes(db: Db): Promise<void> {
  const k = cols(db);
  await dropIndexIfExists(k.godowns, "code_1");
  await dropIndexIfExists(k.vouchers, "number_1");
}

async function dropIndexIfExists(
  coll: { indexExists(name: string): Promise<boolean>; dropIndex(name: string): Promise<unknown> },
  name: string,
): Promise<void> {
  try {
    if (!(await coll.indexExists(name))) return;
    await coll.dropIndex(name);
  } catch (e) {
    // Another instance dropped it first (IndexNotFound 27) / no collection yet (26).
    const code = (e as { code?: number }).code;
    if (code !== 27 && code !== 26) throw e;
  }
}

/**
 * Multi-owner upgrade (D57), run once per server start after the indexes, idempotent and
 * additive: the old deployment-wide app settings (`_id: "app"`, digest hour, default language,
 * last digest date) are copied to the ORIGINAL business, the earliest created one: before D57
 * a deployment had exactly one. Nothing is deleted or rewritten.
 */
export async function migrateMultiOwner(db: Db): Promise<void> {
  const k = cols(db);
  const legacy = await k.appSettings.findOne({ _id: "app" });
  if (!legacy) return;
  const [first] = await k.businesses.find({}).sort({ createdAt: 1, _id: 1 }).limit(1).toArray();
  if (!first) return;
  if (await k.appSettings.findOne({ _id: first._id })) return;
  try {
    await k.appSettings.insertOne({ ...legacy, _id: first._id });
  } catch (e) {
    if ((e as { code?: number }).code !== 11000) throw e; // another instance copied it
  }
}

/** Allocate `n` consecutive serverSeq values; returns the first. Call inside a transaction. */
export async function nextServerSeq(db: Db, session: ClientSession, n = 1): Promise<number> {
  const doc = await cols(db).counters.findOneAndUpdate(
    { _id: "serverSeq" },
    { $inc: { value: n } },
    { upsert: true, returnDocument: "after", session },
  );
  const last = doc ? doc.value : n;
  // A sequence counter, not money: safe integer conversion.
  return (typeof last === "bigint" ? Number(last) : last) - n + 1;
}

/** Test helper: close the cached client. */
export async function closeMongo(): Promise<void> {
  const cache = globalThis.__dkMongo;
  globalThis.__dkMongo = undefined;
  if (cache) await (await cache.connecting).close();
}
