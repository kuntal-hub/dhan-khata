/**
 * Advance adjustment (DECISIONS D59, requirement_v2 §7.5): money given to a farmer / supplier
 * before the goods (on-account `PARTY_ADVANCE` payments) that a later purchase takes off what it
 * owes, when the user says "অগ্রিম থেকে কাটবেন? হ্যাঁ".
 *
 * The adjustment is NON-CASH and posts nothing. The advance payment (Dr PARTY / Cr CASH) and the
 * purchase (Dr STOCK / Cr PARTY) already meet in the party's one ledger account, so the party
 * balance, the cashbook, the profit and the stock are the same with or without it. It only
 * decides which bill the advance settles: the purchase counts it as paid (`Bill.advancePaise`) and
 * the party's outstanding advance goes down by it. It lives on the purchase
 * (`advanceAdjustment.amountPaise`), so editing the purchase recalculates it and reversing the
 * purchase gives the advance back.
 *
 * A party's outstanding advance runs through its events in date order (on one day: advances
 * given, then deductions, then money received back):
 *   given (PARTY_ADVANCE OUT)       → + amount
 *   deducted on a purchase          → − amount; it must find at least that much outstanding
 *   received back (PARTY_ADVANCE IN) → − amount, never below zero (more is a deposit with us, which
 *                                      the ledger balance already shows; it is no over-use)
 * So an advance is only taken by purchases on or after the day it was given, and no rupee of it
 * is taken twice (two offline devices included: the server refuses the later one). Pure; shared by
 * the device and the server.
 */
import { DomainError } from "../errors";
import { maxBig } from "../rounding";
import { advanceAdjustedOf, billsOf, formAdvanceOf, paidFor, takesAdvance } from "./payments";
import type { Doc, Payment, Purchase } from "./schemas";

export { advanceAdjustedOf, takesAdvance };

export interface AdvanceInfo {
  /** Σ active on-account advances paid to the party (OUT). */
  givenPaise: bigint;
  /** Σ active on-account money received from the party (IN). */
  returnedPaise: bigint;
  /** Σ advance taken off the party's active purchases. */
  adjustedPaise: bigint;
  /** What is still outstanding (see the module note); ≥ 0 unless the advance is over-used. */
  remainingPaise: bigint;
}

export const NO_ADVANCE: AdvanceInfo = Object.freeze({
  givenPaise: 0n,
  returnedPaise: 0n,
  adjustedPaise: 0n,
  remainingPaise: 0n,
});

/** Does this document change a party's advance (an on-account advance, or a settlement)? */
export function isAdvanceDoc(d: Doc): boolean {
  return (
    (d.type === "PAYMENT" && d.source.type === "PARTY_ADVANCE") ||
    (d.type === "PURCHASE" && takesAdvance(d))
  );
}

/** 0 = given, 1 = settled on a purchase, 2 = received back: the order within one day. */
type Kind = 0 | 1 | 2;
interface AdvanceEvent {
  partyId: string;
  date: string;
  kind: Kind;
  amount: bigint;
}

/**
 * A document's advance events. A purchase has one per settlement: the one made on its form
 * (dated the purchase) and each later one on its own date (D61). `skipForm`: leave the form
 * settlement out (that form is being edited; the later ones stay taken).
 */
function eventsOfDoc(d: Doc, skipForm = false): AdvanceEvent[] {
  if (d.status !== "active") return [];
  if (d.type === "PAYMENT" && d.source.type === "PARTY_ADVANCE" && d.partyId) {
    return [
      {
        partyId: d.partyId,
        date: d.paymentDate,
        kind: d.direction === "OUT" ? 0 : 2,
        amount: BigInt(d.amountPaise),
      },
    ];
  }
  if (d.type === "PURCHASE") {
    const out: AdvanceEvent[] = [];
    const form = formAdvanceOf(d);
    if (form > 0n && !skipForm)
      out.push({ partyId: d.partyId, date: d.transactionDate, kind: 1, amount: form });
    for (const s of d.advanceSettlements ?? [])
      out.push({ partyId: d.partyId, date: s.date, kind: 1, amount: BigInt(s.amountPaise) });
    return out;
  }
  return [];
}

const byOrder = (a: AdvanceEvent, b: AdvanceEvent) =>
  a.date < b.date ? -1 : a.date > b.date ? 1 : a.kind - b.kind;

/**
 * One party's advance events in order. `exceptId`: a purchase whose FORM settlement is left out
 * (it is being edited; its later settlements stay, they are still taken).
 */
function eventsOf(partyId: string, docs: Iterable<Doc>, exceptId?: string): AdvanceEvent[] {
  const out: AdvanceEvent[] = [];
  for (const d of docs) {
    for (const e of eventsOfDoc(d, d._id === exceptId)) if (e.partyId === partyId) out.push(e);
  }
  return out.sort(byOrder);
}

/** Run ordered events (up to `asOf`): the advance, and whether every deduction found enough. */
function run(ev: readonly AdvanceEvent[], asOf?: string): { info: AdvanceInfo; ok: boolean } {
  let given = 0n;
  let returned = 0n;
  let adjusted = 0n;
  let left = 0n;
  let ok = true;
  for (const e of ev) {
    if (asOf !== undefined && e.date > asOf) break;
    if (e.kind === 0) {
      given += e.amount;
      left += e.amount;
    } else if (e.kind === 1) {
      adjusted += e.amount;
      left -= e.amount;
      if (left < 0n) ok = false;
    } else {
      returned += e.amount;
      left = maxBig(left - e.amount, 0n);
    }
  }
  return {
    info: {
      givenPaise: given,
      returnedPaise: returned,
      adjustedPaise: adjusted,
      remainingPaise: left,
    },
    ok,
  };
}

/** Every party's advance (events dated on or before `asOf` when given). */
export function advanceBook(docs: Iterable<Doc>, asOf?: string): Map<string, AdvanceInfo> {
  const byParty = new Map<string, AdvanceEvent[]>();
  for (const d of docs) {
    for (const e of eventsOfDoc(d)) {
      const list = byParty.get(e.partyId);
      if (list) list.push(e);
      else byParty.set(e.partyId, [e]);
    }
  }
  const out = new Map<string, AdvanceInfo>();
  for (const [partyId, ev] of byParty) out.set(partyId, run(ev.sort(byOrder), asOf).info);
  return out;
}

/** One party's advance (events dated on or before `asOf` when given). */
export function advanceOf(partyId: string, docs: Iterable<Doc>, asOf?: string): AdvanceInfo {
  return run(eventsOf(partyId, docs), asOf).info;
}

/** Is a party's advance over-used: some deduction found less outstanding than it takes? */
export function advanceOverused(partyId: string, docs: Iterable<Doc>): boolean {
  return !run(eventsOf(partyId, docs)).ok;
}

/**
 * The most a purchase of `partyId` may take from the advance on `date`, every other settlement
 * staying valid. `exceptId`: the purchase whose FORM settlement is being edited (given back
 * first). For a later settlement on a saved purchase leave it out: what that purchase already
 * took stays taken. 0 when nothing is free.
 */
export function availableAdvance(
  partyId: string,
  docs: Iterable<Doc>,
  date: string,
  exceptId?: string,
): bigint {
  const ev = eventsOf(partyId, docs, exceptId);
  if (!run(ev).ok) return 0n;
  const fits = (amount: bigint) => {
    const extra: AdvanceEvent = { partyId, date, kind: 1, amount };
    return run([...ev, extra].sort(byOrder)).ok;
  };
  // Taking more never leaves more for later deductions, so the largest amount that fits is found
  // by halving (integer paise; a party has few advance events).
  let lo = 0n;
  let hi = ev.reduce((s, e) => (e.kind === 0 ? s + e.amount : s), 0n);
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    if (fits(mid)) lo = mid;
    else hi = mid - 1n;
  }
  return lo;
}

/**
 * The most a settlement may be (and what the form proposes): as much of the available advance as
 * is still due on the purchase (the farmer's bill less the cash already paid and any other
 * advance already settled on it), never below zero. The user may lower it, never raise it (D61).
 */
export function proposedAdjustment(
  availablePaise: bigint,
  farmerNetPaise: bigint,
  cashPaidPaise = 0n,
  otherAdvancePaise = 0n,
): bigint {
  const due = farmerNetPaise - cashPaidPaise - otherAdvancePaise;
  return maxBig(availablePaise < due ? availablePaise : due, 0n);
}

/** Parties whose advance a write (`next` replacing `prev`) can change for the worse. */
export function advancePartiesOf(next: Doc, prev?: Doc | null): string[] {
  const out = new Set<string>();
  // An on-account advance edited, moved, reversed or received back.
  for (const d of [prev, next]) {
    if (d && d.type === "PAYMENT" && d.source.type === "PARTY_ADVANCE" && d.partyId)
      out.add(d.partyId);
  }
  // A purchase that takes (more of) an advance, maybe on another date or from another party.
  if (next.type === "PURCHASE" && next.status === "active" && takesAdvance(next))
    out.add(next.partyId);
  return [...out];
}

const EDIT_META = new Set(["rev", "updatedAt", "updatedBy", "editReason", "serverSeq"]);

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/**
 * When a purchase edit changes NOTHING but its later advance settlements (D61): the days of the
 * settlements it adds or removes. null for any other change. A settlement made today on an old
 * purchase is then checked against its own day (day lock), not the purchase's closed day.
 */
export function settlementOnlyDates(prev: Doc, next: Doc): string[] | null {
  if (prev.type !== "PURCHASE" || next.type !== "PURCHASE") return null;
  if (prev.status !== "active" || next.status !== "active") return null;
  const rest = (p: Purchase) =>
    canonical(
      Object.fromEntries(
        Object.entries(p).filter(([k]) => k !== "advanceSettlements" && !EDIT_META.has(k)),
      ),
    );
  if (rest(prev) !== rest(next)) return null;
  const a = new Map((prev.advanceSettlements ?? []).map((s) => [s.id, canonical(s)] as const));
  const b = new Map((next.advanceSettlements ?? []).map((s) => [s.id, canonical(s)] as const));
  const dates = new Set<string>();
  for (const s of prev.advanceSettlements ?? []) if (b.get(s.id) !== a.get(s.id)) dates.add(s.date);
  for (const s of next.advanceSettlements ?? []) if (a.get(s.id) !== b.get(s.id)) dates.add(s.date);
  return [...dates];
}

/** The party's documents as they will be after `next` is written (it replaces its old version). */
export function withWrite(docs: readonly Doc[], next: Doc): Doc[] {
  return [...docs.filter((d) => d._id !== next._id), next];
}

/**
 * Device + server guard for one party: the documents after the write must not over-use its
 * advance. A purchase is refused with ADVANCE_EXCEEDED (detail: what it may still take), anything
 * else (reversing, cutting or moving an advance a purchase took) with ADVANCE_USED.
 */
export function advanceWriteError(
  partyId: string,
  after: readonly Doc[],
  next: Doc,
): DomainError | null {
  if (!advanceOverused(partyId, after)) return null;
  if (next.type === "PURCHASE" && next.partyId === partyId && takesAdvance(next)) {
    const may = availableAdvance(partyId, after, next.transactionDate, next._id);
    return new DomainError("ADVANCE_EXCEEDED", may.toString());
  }
  return new DomainError("ADVANCE_USED", partyId);
}

/**
 * A purchase's deduction plus the cash already paid on the farmer's bill can't be more than that
 * bill (`payments`: active payments of the purchase).
 */
export function advanceBillError(p: Purchase, payments: readonly Payment[]): DomainError | null {
  const adjusted = advanceAdjustedOf(p);
  if (p.status !== "active" || adjusted === 0n) return null;
  const bill = billsOf(p)[0];
  if (!bill) return null;
  const cash = paidFor(bill, payments);
  if (adjusted + cash <= bill.totalPaise) return null;
  return new DomainError("ADVANCE_EXCEEDED", maxBig(bill.totalPaise - cash, 0n).toString());
}

/**
 * A farmer's / supplier's outstanding advance is shown apart from its bills, never netted
 * silently (D59): `advancePaise` (> 0) is the advance part of the balance, `restPaise` the rest
 * (bills, opening balance …). Their sum is always the ledger balance. Other roles: no split.
 */
export function separateAdvance(
  roles: readonly string[],
  balancePaise: bigint,
  info: AdvanceInfo | undefined,
): { advancePaise: bigint; restPaise: bigint } {
  const buySide = roles.includes("FARMER") || roles.includes("SUPPLIER");
  const adv = buySide && info && info.remainingPaise > 0n ? info.remainingPaise : 0n;
  return { advancePaise: adv, restPaise: balancePaise - adv };
}
