/**
 * The Due Notebook is a memo OUTSIDE the books (DECISIONS D58). Guarded statically, both ways:
 *  1. nothing the notebook runs (domain, repo, queries, server apply, screens, routes) can reach
 *     the posting / payment / stock / ledger code — its whole value-import graph is crawled;
 *  2. no other module of the app touches the notebook's tables or records, so no dashboard,
 *     cashbook, balance, stock, report or export can ever include them.
 * Plus the pure rules of `domain/dueNotebook`.
 */
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";
import {
  byRemainingDesc,
  checkNoteAmounts,
  checkPayment,
  matchesFilter,
  noteState,
  notebookTotals,
  type DueNotePayment,
} from "@/domain/dueNotebook";
import { DomainError } from "@/domain/errors";

const ROOT = resolve(__dirname, "../..");
const SRC = join(ROOT, "src");
const rel = (f: string) => relative(ROOT, f).split(sep).join("/");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(n) ? [p] : [];
  });
}

function resolveImport(from: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith("@/")) base = join(SRC, spec.slice(2));
  else if (spec.startsWith(".")) base = resolve(dirname(from), spec);
  else return null; // a package
  for (const c of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    join(base, "index.ts"),
    join(base, "index.tsx"),
  ]) {
    if (existsSync(c) && statSync(c).isFile()) return c;
  }
  return null;
}

/** Imports that load code at run time (type-only imports are erased). */
function valueImports(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const out: string[] = [];
  const re =
    /(?:^|\n)\s*(import|export)\s+(type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)|(?:^|\n)\s*import\s+["']([^"']+)["']/g;
  for (const m of text.matchAll(re)) {
    if (m[5] || m[6]) {
      out.push((m[5] ?? m[6])!);
      continue;
    }
    if (m[2]) continue; // import type / export type
    const clause = m[3] ?? "";
    // `import { type A, type B }` only: erased too.
    const names = clause
      .replace(/[{}]/g, "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (clause.startsWith("{") && names.length > 0 && names.every((n) => n.startsWith("type ")))
      continue;
    out.push(m[4]!);
  }
  return out;
}

function graph(entries: string[]): Set<string> {
  const seen = new Set<string>();
  const stack = [...entries];
  while (stack.length) {
    const f = stack.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    for (const spec of valueImports(f)) {
      const r = resolveImport(f, spec);
      if (r && !seen.has(r)) stack.push(r);
    }
  }
  return seen;
}

/** The books: posting, payments, stock, ledger, cashbook, dashboards, reports, voucher writes. */
const FORBIDDEN = [
  /^src\/domain\/v2\/(post|derive|replay|stock|cashbook|payments|recompute|links|accounts)\.ts$/,
  /^src\/domain\/posting\//,
  /^src\/client\/repo\/(?!notebook\.ts$|context\.ts$|notify\.ts$)/,
  /^src\/client\/queries\/(?!notebook\.ts$|consolidated\/notebook\.ts$)/,
  /^src\/client\/reports\//,
  /^src\/server\/apply\/(applyOp|mongoStore)\.ts$/,
];

const NOTEBOOK_ENTRIES = [
  "src/domain/dueNotebook.ts",
  "src/client/repo/notebook.ts",
  "src/client/queries/notebook.ts",
  "src/client/queries/consolidated/notebook.ts",
  "src/server/apply/notebook.ts",
  ...walk(join(SRC, "components/notebook")).map(rel),
  ...walk(join(SRC, "app/(app)/notebook")).map(rel),
];

describe("Due Notebook stays outside the books", () => {
  it("nothing the notebook runs can reach posting, payment, stock or ledger code", () => {
    expect(NOTEBOOK_ENTRIES.length).toBeGreaterThan(8);
    const reached = [...graph(NOTEBOOK_ENTRIES.map((f) => join(ROOT, f)))].map(rel);
    const bad = reached.filter((f) => FORBIDDEN.some((re) => re.test(f)));
    expect(bad).toEqual([]);
    // Sanity: the crawl really follows imports.
    expect(reached).toContain("src/client/db/dexie.ts");
    expect(reached).toContain("src/client/repo/context.ts");
  });

  it("the guard catches a violation (negative control: the shared entry fields reach posting)", () => {
    const reached = [...graph([join(SRC, "components/entry/Fields.tsx")])].map(rel);
    expect(reached.filter((f) => FORBIDDEN.some((re) => re.test(f)))).toContain(
      "src/domain/v2/post.ts",
    );
  });

  it("only the notebook itself and the sync / storage plumbing touch its records", () => {
    const ALLOWED = new Set([
      // the notebook
      ...NOTEBOOK_ENTRIES,
      // storage + wire format
      "src/client/db/dexie.ts",
      "src/client/db/migrations.ts",
      "src/domain/schemas/sync.ts",
      "src/server/db.ts",
      // sync plumbing (pull / push acknowledgement / discard / Gola purge)
      "src/client/sync/pull.ts",
      "src/client/sync/push.ts",
      "src/client/sync/resolve.ts",
      "src/server/pull.ts",
      "src/server/apply/applyOp.ts",
      // owner backup / restore / storage report / delete an empty Gola
      "src/server/admin.ts",
      "src/server/routes/account.ts",
    ]);
    const users = walk(SRC)
      .filter((f) => /dueNote|DueNote|dueNotebook/.test(readFileSync(f, "utf8")))
      .map(rel)
      .filter((f) => !f.startsWith("src/i18n/"));
    expect(users.filter((f) => !ALLOWED.has(f))).toEqual([]);
  });
});

describe("domain/dueNotebook rules", () => {
  const pay = (noteId: string, amount: bigint): DueNotePayment => ({
    _id: `${noteId}-${amount}`,
    businessId: "B",
    godownId: "G",
    noteId,
    amountPaise: amount.toString(),
    date: "2026-12-01",
    rev: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    createdBy: "U",
    updatedAt: "2026-12-01T00:00:00.000Z",
    updatedBy: "U",
  });
  const note = { _id: "N", totalPaise: "2500000", initialPaidPaise: "500000" };
  const code = (f: () => void) => {
    try {
      f();
      return "ok";
    } catch (e) {
      return (e as DomainError).code;
    }
  };

  it("state = total − (initial + Σ own payments); settled at zero", () => {
    expect(noteState(note, [])).toEqual({
      totalPaise: 2_500_000n,
      paidPaise: 500_000n,
      remainingPaise: 2_000_000n,
      settled: false,
    });
    const s = noteState(note, [pay("N", 700_000n), pay("OTHER", 1n), pay("N", 1_300_000n)]);
    expect(s).toMatchObject({ paidPaise: 2_500_000n, remainingPaise: 0n, settled: true });
  });

  it("amount rules", () => {
    expect(code(() => checkNoteAmounts(0n, 0n))).toBe("VALIDATION_FAILED");
    expect(code(() => checkNoteAmounts(1n, -1n))).toBe("VALIDATION_FAILED");
    expect(code(() => checkNoteAmounts(100n, 100n))).toBe("ok");
    expect(code(() => checkNoteAmounts(100n, 101n))).toBe("NOTEBOOK_PAID_OVER_TOTAL");
    expect(code(() => checkNoteAmounts(2_000_000n, 500_000n, 2_000_000n))).toBe(
      "NOTEBOOK_PAID_OVER_TOTAL",
    );
    const s = noteState(note, [pay("N", 700_000n)]); // 13,000 left
    expect(code(() => checkPayment(1_400_000n, s))).toBe("NOTEBOOK_OVERPAYMENT");
    expect(code(() => checkPayment(1_300_000n, s))).toBe("ok");
    expect(code(() => checkPayment(0n, s))).toBe("VALIDATION_FAILED");
  });

  it("filters, totals and order", () => {
    const open = noteState(note, []);
    const done = noteState(note, [pay("N", 2_000_000n)]);
    expect([matchesFilter(open, "pending"), matchesFilter(open, "settled")]).toEqual([true, false]);
    expect([matchesFilter(done, "pending"), matchesFilter(done, "settled")]).toEqual([false, true]);
    expect(matchesFilter(done, "all") && matchesFilter(open, "all")).toBe(true);
    expect(notebookTotals([open, done])).toEqual({
      totalPaise: 5_000_000n,
      paidPaise: 3_000_000n,
      remainingPaise: 2_000_000n,
    });
    const rows = [
      { state: done, note: { name: "A" } },
      { state: open, note: { name: "B" } },
      { state: open, note: { name: "A" } },
    ].sort(byRemainingDesc);
    expect(rows.map((r) => `${r.note.name}${r.state.remainingPaise}`)).toEqual([
      "A2000000",
      "B2000000",
      "A0",
    ]);
  });
});
