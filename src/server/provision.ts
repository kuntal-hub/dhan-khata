/**
 * Owner provisioning for the operator (D57). One deployment serves many independent owners; a
 * new owner is created ONLY here, from the operator's machine (`pnpm owner:create`), never
 * through a public endpoint. The owner gets a temporary password to be shared with them and must
 * replace it at the first login (`mustChangePassword`).
 */
import { randomInt } from "node:crypto";
import type { Db } from "mongodb";
import { GODOWN_CODE_RE } from "@/domain/numbering";
import { normalizePhone } from "@/domain/phone";
import type { Business, Godown } from "@/domain/schemas";
import { audit } from "./changelog";
import { createBusinessWithOwner } from "./business";
import { cols, type UserDoc } from "./db";
import { createGodown } from "./godownService";

export interface OwnerInput {
  phone: string;
  name: string;
  businessName?: string;
  businessAddress?: string;
  language?: "bn" | "en";
  /** Omitted: a temporary password is generated. */
  password?: string;
  godown?: { name: string; code: string };
}

export interface OwnerPlan {
  phone: string;
  name: string;
  businessName: string;
  problems: string[];
}

/** No look-alike characters (0/o, 1/l/i): easy to read out and type on a phone. */
const PASSWORD_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

export function temporaryPassword(length = 10): string {
  let s = "";
  for (let i = 0; i < length; i++) s += PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)];
  return s;
}

/** Check an owner request without writing anything. `problems` empty = it can be created. */
export async function planOwner(db: Db, input: OwnerInput): Promise<OwnerPlan> {
  const problems: string[] = [];
  const phone = normalizePhone(input.phone) ?? "";
  const name = input.name.trim();
  if (!phone) problems.push("phone: not a 10-digit Indian mobile number");
  if (!name) problems.push("name: required");
  if (name.length > 80) problems.push("name: at most 80 characters");
  const businessName = (input.businessName ?? "").trim() || name;
  if (businessName.length > 120) problems.push("business: at most 120 characters");
  if (input.password !== undefined && input.password.length < 8) {
    problems.push("password: at least 8 characters");
  }
  if (input.godown) {
    if (!input.godown.name.trim()) problems.push("godown-name: required with godown-code");
    if (!GODOWN_CODE_RE.test(input.godown.code)) {
      problems.push("godown-code: 2–6 capital letters / digits, starting with a letter (e.g. RP)");
    }
  }
  if (phone) {
    const taken = await cols(db).users.findOne({ phone }, { projection: { businessId: 1 } });
    if (taken) problems.push(`phone: already used by an account (business ${taken.businessId})`);
  }
  return { phone, name, businessName, problems };
}

export interface CreatedOwner {
  business: Business;
  owner: UserDoc;
  godown: Godown | null;
  /** The password to share with the owner (temporary: changed at first login). */
  password: string;
  generated: boolean;
}

/** Create the business, its owner (must change the password) and optionally the first Gola. */
export async function createOwner(db: Db, input: OwnerInput): Promise<CreatedOwner> {
  const plan = await planOwner(db, input);
  if (plan.problems.length) throw new Error(plan.problems.join("; "));
  const generated = input.password === undefined;
  const password = input.password ?? temporaryPassword();
  const { business, owner } = await createBusinessWithOwner(db, {
    ownerName: plan.name,
    mobile: plan.phone,
    password,
    businessName: plan.businessName,
    ...(input.businessAddress?.trim() ? { businessAddress: input.businessAddress.trim() } : {}),
    ...(input.language ? { language: input.language } : {}),
    mustChangePassword: true,
  });
  await audit(db, undefined, {
    userId: owner._id,
    deviceId: "cli",
    entity: "business",
    entityId: business._id,
    action: "register",
    detail: "owner:create",
  });
  const godown = input.godown
    ? await createGodown(db, owner, { name: input.godown.name.trim(), code: input.godown.code })
    : null;
  return { business, owner, godown, password, generated };
}
