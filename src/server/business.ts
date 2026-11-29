/**
 * The owner's business (requirement_v2 §2.1). One deployment serves many independent owners
 * (D57): each business is created together with its owner account by the operator's script
 * (`pnpm owner:create`), never through a public endpoint. Its profile (name, address, mobile,
 * logo, mon size, deductions switch) is used on receipts, invoices and reports.
 */
import type { Db } from "mongodb";
import { v7 as uuidv7 } from "uuid";
import { DEFAULT_MON_KG } from "@/domain/units";
import type { Business } from "@/domain/schemas";
import { logChanges } from "./changelog";
import { cols, getMongoClient, type UserDoc } from "./db";
import { createUser } from "./users";

export interface NewBusinessInput {
  ownerName: string;
  mobile: string;
  password: string;
  businessName: string;
  businessAddress?: string;
  recoveryCodeHash?: string;
  language?: "bn" | "en";
  /** The operator chose the password: the owner must replace it at first login. */
  mustChangePassword?: boolean;
}

export async function createBusinessWithOwner(
  db: Db,
  input: NewBusinessInput,
): Promise<{ business: Business; owner: UserDoc }> {
  const now = new Date().toISOString();
  const businessId = uuidv7();
  const owner = await createUser(db, {
    businessId,
    name: input.ownerName,
    phone: input.mobile,
    password: input.password,
    isOwner: true,
    ...(input.language ? { language: input.language } : {}),
    ...(input.recoveryCodeHash ? { recoveryCodeHash: input.recoveryCodeHash } : {}),
    ...(input.mustChangePassword ? { mustChangePassword: true } : {}),
  });
  const business: Business = {
    _id: businessId,
    name: input.businessName.trim(),
    ...(input.businessAddress?.trim() ? { address: input.businessAddress.trim() } : {}),
    mobile: owner.phone,
    ownerUserId: owner._id,
    monKg: DEFAULT_MON_KG,
    settings: { deductionsEnabled: false },
    rev: 1,
    createdAt: now,
    updatedAt: now,
  };
  const client = await getMongoClient();
  await client.withSession((session) =>
    session.withTransaction(async () => {
      const [seq] = await logChanges(db, session, [
        { godownId: null, entity: "business", entityId: businessId, rev: 1 },
      ]);
      await cols(db).businesses.insertOne({ ...business, serverSeq: seq! }, { session });
    }),
  );
  return { business, owner };
}

export async function getBusiness(db: Db, businessId: string): Promise<Business | null> {
  return cols(db).businesses.findOne({ _id: businessId });
}

/**
 * The owner of the business a Gola belongs to: the editor recorded by operator repairs, so a
 * repair of one business never names another business's owner (D57).
 */
export async function ownerIdOfGodown(db: Db, godownId: string): Promise<string | null> {
  const g = await cols(db).godowns.findOne({ _id: godownId }, { projection: { businessId: 1 } });
  if (!g) return null;
  const b = await cols(db).businesses.findOne(
    { _id: g.businessId },
    { projection: { ownerUserId: 1 } },
  );
  return b?.ownerUserId ?? null;
}
