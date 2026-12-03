/**
 * Due & Advance reads (requirement_v2.1 §12.6): one unified view over parties, their bills and
 * payments. Nothing here is stored.
 *  - The remaining amount of a party IS its ledger balance (so "Due totals == ledger" always).
 *  - Bill totals / paid / earliest due / overdue come from the party's open bills (`dueBillsOf`:
 *    an order is not owed (D3); a mill dispatch is netted by its returns and final settlement).
 *  - A farmer's / supplier's outstanding advance (given, not yet deducted from a purchase) is
 *    its own অগ্রিম row, apart from the bills: never netted silently (D59). Rows of one party
 *    still add up to its ledger balance.
 *  - Categories follow the balance SIGN first (> 0 they owe us, < 0 we owe them), then the
 *    party's role picks the tab (DECISIONS D41, v2.1). A mill is a debtor: a positive mill
 *    balance is "মিলের কাছে পাওনা"; a negative one (it paid too much) is "মিলকে ফেরত দিতে হবে"
 *    under অন্যান্য, never a receivable.
 *  - Reminders: automatic from open deals' due dates (purchase, sale, mill dispatch: D54) + manual
 *    ones. An automatic reminder's date is always the deal's; the owner's stored done / snooze
 *    state counts only while it was made for that same date (`autoReminderState`).
 */
import { addDays, diffDays, todayIST } from "@/domain/dates";
import { AGING_BUCKETS, agingBucketOf, type AgingBucket } from "@/domain/aging";
import { advanceBook, separateAdvance, type AdvanceInfo } from "@/domain/v2/advance";
import { autoReminderState } from "@/domain/v2/dueDate";
import { billState, dueBillsOf, millCredits, type BillState } from "@/domain/v2/payments";
import type { Doc, Party, PartyRole, Payment, Reminder } from "@/domain/schemas";
import { db } from "../db/dexie";
import { godownBalances } from "./ledger";

export type DueCategory = "receivable" | "payable" | "mill" | "advance" | "other";
export const DUE_CATEGORIES: readonly DueCategory[] = [
  "receivable",
  "payable",
  "mill",
  "advance",
  "other",
];

const CUSTOMER_SIDE: readonly PartyRole[] = ["CUSTOMER", "VEHICLE_CUSTOMER", "GOLA"];
const BUY_SIDE: readonly PartyRole[] = ["FARMER", "SUPPLIER"];
const has = (roles: readonly PartyRole[], list: readonly PartyRole[]) =>
  roles.some((r) => list.includes(r));

/** Which Due & Advance tab a party belongs to (null when settled). Sign first, then role. */
export function dueCategory(roles: readonly PartyRole[], balancePaise: bigint): DueCategory | null {
  if (balancePaise === 0n) return null;
  if (balancePaise > 0n) {
    // They owe us (পাওনা).
    if (roles.includes("MILL")) return "mill";
    if (has(roles, CUSTOMER_SIDE)) return "receivable";
    if (has(roles, BUY_SIDE)) return "advance";
    return "other";
  }
  // We owe them (দেনা). A mill here paid more than it owed: to refund, shown under অন্যান্য.
  if (roles.includes("MILL")) return "other";
  if (has(roles, BUY_SIDE)) return "payable";
  // A vehicle owner we still owe purchase fares to (D56).
  if (roles.includes("TRANSPORTER")) return "payable";
  if (roles.includes("CUSTOMER") || roles.includes("VEHICLE_CUSTOMER")) return "advance";
  return "other";
}

/** A mill that paid more than it owed (the "মিলকে ফেরত দিতে হবে" label). */
export function isMillRefundDue(roles: readonly PartyRole[], balancePaise: bigint): boolean {
  return balancePaise < 0n && roles.includes("MILL");
}

export interface OpenBill {
  doc: Doc;
  state: BillState;
}

export interface PartyDue {
  party: Party;
  category: DueCategory;
  /**
   * This row's part of the ledger balance: > 0 they owe us, < 0 we owe them. A farmer / supplier
   * with an outstanding advance AND other dues has two rows (অগ্রিম + the rest), never netted
   * silently (D59); the rows of a party always add up to its ledger balance.
   */
  balancePaise: bigint;
  /** On the advance row (or the party's only row): advance given / deducted / outstanding. */
  advance?: AdvanceInfo;
  /** On the other row of a split party: the outstanding advance shown on its অগ্রিম row. */
  separateAdvancePaise?: bigint;
  /** Opening (initial) balance entered for the party, signed like the balance. */
  openingPaise: bigint;
  /** Σ bill totals of the party (active bills). */
  totalPaise: bigint;
  /** Σ payments against those bills. */
  paidPaise: bigint;
  earliestDue?: string;
  overdueDays: number;
  lastDate?: string;
  open: OpenBill[];
}

async function golaDocs(godownId: string): Promise<Doc[]> {
  return (await db().vouchers.where("godownId").equals(godownId).toArray()).filter(
    (d) => d.status === "active",
  );
}

function bySource(docs: readonly Doc[]): Map<string, Payment[]> {
  const m = new Map<string, Payment[]>();
  for (const p of docs) {
    if (p.type !== "PAYMENT" || !p.source.id) continue;
    m.set(p.source.id, [...(m.get(p.source.id) ?? []), p]);
  }
  return m;
}

function dateOf(d: Doc): string {
  switch (d.type) {
    case "EXPENSE":
      return d.expenseDate;
    case "MILL_DISPATCH":
      return d.dispatchDate;
    case "MILL_RETURN":
      return d.returnDate;
    case "CONVERSION":
      return d.conversionDate;
    case "PAYMENT":
      return d.paymentDate;
    case "DAY_CLOSE":
      return d.date;
    default:
      return d.transactionDate;
  }
}

function partyOf(d: Doc): string | undefined {
  switch (d.type) {
    case "PURCHASE":
    case "SALE":
    case "PAYMENT":
    case "EXPENSE":
    case "SECOND_PARTY":
      return d.partyId;
    case "MILL_DISPATCH":
    case "MILL_RETURN":
    case "MILL_SETTLEMENT":
      return d.millPartyId;
    case "TRIP":
      return d.customerPartyId;
    default:
      return undefined;
  }
}

/** Every party with a non-zero balance, with its bills and category. */
export async function partyDues(godownId: string, today = todayIST()): Promise<PartyDue[]> {
  const d = db();
  const [parties, docs, balances] = await Promise.all([
    d.parties.where("godownId").equals(godownId).toArray(),
    golaDocs(godownId),
    godownBalances(godownId),
  ]);
  const pays = bySource(docs);
  const credits = millCredits(docs);
  const advances = advanceBook(docs);
  const bills = new Map<string, OpenBill[]>();
  const totals = new Map<string, { total: bigint; paid: bigint }>();
  const opening = new Map<string, bigint>();
  const last = new Map<string, string>();
  for (const doc of docs) {
    const dt = dateOf(doc);
    for (const pid of [
      partyOf(doc),
      doc.type === "PURCHASE" ? doc.vehicleFare?.ownerPartyId : undefined,
    ]) {
      if (pid && (last.get(pid) ?? "") < dt) last.set(pid, dt);
    }
    if (doc.type === "OPENING") {
      for (const it of doc.items) {
        if (it.kind === "PARTY" && it.refId)
          opening.set(it.refId, (opening.get(it.refId) ?? 0n) + BigInt(it.amountPaise));
      }
    }
    for (const b of dueBillsOf(doc, credits)) {
      if (!b.partyId) continue;
      const st = billState(b, pays.get(b.sourceId) ?? [], today);
      const t = totals.get(b.partyId) ?? { total: 0n, paid: 0n };
      t.total += b.totalPaise;
      t.paid += st.paidPaise;
      totals.set(b.partyId, t);
      if (st.duePaise > 0n)
        bills.set(b.partyId, [...(bills.get(b.partyId) ?? []), { doc, state: st }]);
    }
  }
  const out: PartyDue[] = [];
  for (const party of parties) {
    const bal = balances.get(`PARTY:${party._id}`) ?? 0n;
    const adv = advances.get(party._id);
    const buySide = party.roles.includes("FARMER") || party.roles.includes("SUPPLIER");
    const shownAdv = buySide && adv && adv.givenPaise > 0n ? { advance: adv } : {};
    const open = (bills.get(party._id) ?? []).sort((a, b) =>
      a.state.bill.date < b.state.bill.date ? -1 : 1,
    );
    const dues = open
      .map((o) => o.state.bill.dueDate)
      .filter((x): x is string => !!x)
      .sort();
    const earliest = dues[0];
    const t = totals.get(party._id) ?? { total: 0n, paid: 0n };
    const lastDate = last.get(party._id) ? { lastDate: last.get(party._id) } : {};
    const rest = {
      party,
      openingPaise: opening.get(party._id) ?? 0n,
      totalPaise: t.total,
      paidPaise: t.paid,
      ...(earliest ? { earliestDue: earliest } : {}),
      overdueDays: earliest && earliest < today ? diffDays(earliest, today) : 0,
      ...lastDate,
      open,
    };
    // An outstanding advance stays apart from the bills it was not deducted from (D59).
    const split = separateAdvance(party.roles, bal, adv);
    const restCategory = dueCategory(party.roles, split.restPaise);
    if (split.advancePaise > 0n && restCategory && restCategory !== "advance") {
      out.push({
        party,
        category: "advance",
        balancePaise: split.advancePaise,
        ...shownAdv,
        openingPaise: 0n,
        totalPaise: 0n,
        paidPaise: 0n,
        overdueDays: 0,
        ...lastDate,
        open: [],
      });
      out.push({
        ...rest,
        category: restCategory,
        balancePaise: split.restPaise,
        separateAdvancePaise: split.advancePaise,
      });
      continue;
    }
    const category = dueCategory(party.roles, bal);
    if (!category) continue;
    out.push({ ...rest, category, balancePaise: bal, ...shownAdv });
  }
  return out.sort((a, b) => {
    const x = a.balancePaise < 0n ? -a.balancePaise : a.balancePaise;
    const y = b.balancePaise < 0n ? -b.balancePaise : b.balancePaise;
    return x === y ? a.party.name.localeCompare(b.party.name) : x > y ? -1 : 1;
  });
}

export interface DueSummary {
  /** Σ |balance| per category. */
  totals: Record<DueCategory, bigint>;
  counts: Record<DueCategory, number>;
  /** Open bills by age (bill date), split by who pays. */
  aging: { collect: Record<AgingBucket, bigint>; pay: Record<AgingBucket, bigint> };
  top: PartyDue[];
}

export function dueSummary(rows: readonly PartyDue[], today = todayIST()): DueSummary {
  const zero = () =>
    Object.fromEntries(DUE_CATEGORIES.map((c) => [c, 0n])) as Record<DueCategory, bigint>;
  const totals = zero();
  const counts = Object.fromEntries(DUE_CATEGORIES.map((c) => [c, 0])) as Record<
    DueCategory,
    number
  >;
  const bucket = () =>
    Object.fromEntries(AGING_BUCKETS.map((b) => [b, 0n])) as Record<AgingBucket, bigint>;
  const aging = { collect: bucket(), pay: bucket() };
  for (const r of rows) {
    totals[r.category] += r.balancePaise < 0n ? -r.balancePaise : r.balancePaise;
    counts[r.category]++;
    for (const o of r.open) {
      const side = o.state.bill.direction === "IN" ? aging.collect : aging.pay;
      side[agingBucketOf(o.state.bill.date, today)] += o.state.duePaise;
    }
  }
  return { totals, counts, aging, top: rows.slice(0, 5) };
}

/** A party's open bills in one direction, oldest first (for paying across bills, FIFO). */
export async function openBillsOf(
  godownId: string,
  partyId: string,
  direction: "IN" | "OUT",
  today = todayIST(),
): Promise<OpenBill[]> {
  const docs = await golaDocs(godownId);
  const pays = bySource(docs);
  const credits = millCredits(docs);
  const out: OpenBill[] = [];
  for (const doc of docs) {
    for (const b of dueBillsOf(doc, credits)) {
      if (b.partyId !== partyId || b.direction !== direction) continue;
      const st = billState(b, pays.get(b.sourceId) ?? [], today);
      if (st.duePaise > 0n) out.push({ doc, state: st });
    }
  }
  return out.sort(
    (a, b) =>
      (a.state.bill.date < b.state.bill.date
        ? -1
        : a.state.bill.date > b.state.bill.date
          ? 1
          : 0) || (a.state.bill.sourceId < b.state.bill.sourceId ? -1 : 1),
  );
}

// ── Reminders ────────────────────────────────────────────────────────────────────────────────

export interface ReminderRow {
  /** `auto:<sourceId>` for an automatic reminder, else the manual reminder id. */
  id: string;
  kind: Reminder["kind"];
  auto: boolean;
  party?: Party;
  dueDate: string;
  amountPaise?: bigint;
  title: string;
  status: Reminder["status"];
  snoozeUntil?: string;
  source?: { type: string; id: string };
  doc?: Doc;
}

export type ReminderWhen = "overdue" | "today" | "upcoming" | "later" | "done";

export function reminderWhen(r: ReminderRow, today = todayIST()): ReminderWhen {
  if (r.status === "done") return "done";
  if (r.status === "snoozed" && r.snoozeUntil && r.snoozeUntil > today) return "later";
  if (r.dueDate < today) return "overdue";
  if (r.dueDate === today) return "today";
  return r.dueDate <= addDays(today, 7) ? "upcoming" : "later";
}

export async function reminderRows(godownId: string, today = todayIST()): Promise<ReminderRow[]> {
  const d = db();
  const [docs, stored, parties] = await Promise.all([
    golaDocs(godownId),
    d.reminders.where("godownId").equals(godownId).toArray(),
    d.parties.where("godownId").equals(godownId).toArray(),
  ]);
  const p = new Map(parties.map((x) => [x._id, x] as const));
  const state = new Map(stored.map((r) => [r._id, r] as const));
  const pays = bySource(docs);
  const credits = millCredits(docs);
  const out: ReminderRow[] = [];
  for (const doc of docs) {
    for (const b of dueBillsOf(doc, credits)) {
      if (!b.dueDate) continue;
      const st = billState(b, pays.get(b.sourceId) ?? [], today);
      if (st.duePaise <= 0n) continue;
      const id = `auto:${b.sourceId}`;
      const s = autoReminderState(b.dueDate, state.get(id));
      out.push({
        id,
        kind: b.direction === "IN" ? "COLLECT" : "PAY",
        auto: true,
        ...(b.partyId && p.get(b.partyId) ? { party: p.get(b.partyId) } : {}),
        dueDate: b.dueDate,
        amountPaise: st.duePaise,
        title: "",
        status: s.status,
        ...(s.snoozeUntil ? { snoozeUntil: s.snoozeUntil } : {}),
        source: { type: b.sourceType, id: b.sourceId },
        doc,
      });
    }
  }
  for (const r of stored) {
    if (r._id.startsWith("auto:")) continue;
    out.push({
      id: r._id,
      kind: r.kind,
      auto: false,
      ...(r.partyId && p.get(r.partyId) ? { party: p.get(r.partyId) } : {}),
      dueDate: r.dueDate,
      ...(r.amountPaise ? { amountPaise: BigInt(r.amountPaise) } : {}),
      title: r.title,
      status: r.status,
      ...(r.snoozeUntil ? { snoozeUntil: r.snoozeUntil } : {}),
    });
  }
  return out.sort((a, b) => (a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : 0));
}
