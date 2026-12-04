# Dhan Khata (ধান খাতা): project guide for Claude Code

Dhan Khata is an offline-first, bilingual (বাংলা / English) PWA for a paddy broker in West Bengal who runs several godowns. **Each godown is an independent business with its own books.** It is built with Next.js 16, Dexie (IndexedDB), MongoDB Atlas (free tier) and Serwist, and hosted on Netlify Free.

**Source of truth (v2 upgrade, branch `feat/dhan-gola-v2`): `requirement_v2.md`** ("Dhan Gola"). Where the old `requirement.md` (v1.1) or the v1 phase notes below conflict with v2, v2 wins. v2 progress: `docs/PROGRESS.md` → "v2 plan"; gaps: `docs/GAP_ANALYSIS.md`; decisions: `docs/DECISIONS.md`. `requirement.md` (v1.1) is about 1,280 lines, so **never read it whole**. Find a section with Grep, then Read it with `offset`/`limit`.

---

## How sessions work: "start phase N" / "continue phase N"

The build is split into 5 phases. Each one is described in `docs/phases/PHASE-N.md`.

When the user says **"start phase N"**:
1. Read `docs/PROGRESS.md`. If phase N-1 is not marked ✅, stop and tell the user what is still missing.
2. Read `docs/phases/PHASE-N.md` fully. Then read the `requirement.md` sections it lists, and only those (use Grep + offset reads).
3. Also read the **Handoff log** entries of earlier phases in `docs/PROGRESS.md`. They record deviations and decisions you must respect.
4. Mark phase N as 🟡 in `docs/PROGRESS.md`. Work through the checklist **in order**. Tick each item (`- [ ]` → `- [x]`) in PHASE-N.md as soon as it is done, so a cut-off session can resume.
5. When you implement a [CONFIRM] default, fill in its "Where in code" cell in `docs/CLIENT-DEFAULTS.md`.
6. Run every exit-criteria command in PHASE-N.md and fix failures until all are green. Never mark a phase done with failing tests. If something truly can't be done, record it under "Known issues".
7. Append a handoff entry to `docs/PROGRESS.md`: what was built, deviations from the spec or plan, known issues, and notes for the next phase. Mark the phase ✅.
8. Commit locally, one commit per phase. Never push:
   `git add -A` then `git commit -m "Phase N: <title>"`, with the Co-Authored-By trailer.

When the user says **"continue phase N"**: do steps 1–3, then resume from the first unticked checklist item.

Don't pull work forward from later phases (each phase file has a "Do NOT do in this phase" list). If a later phase needs a small stub now, add it and note it in the handoff.

---

## Non-negotiables (violating any of these is a bug)
1. **No floating-point math on money, weight, rate or percent.** Use `bigint` paise, grams, paise-per-quintal and basis points, through `src/domain` helpers (`divRoundHalfUp`). In JSON and IndexedDB these values are decimal strings. No `parseFloat`, `toFixed`, or `Number()` on amounts.
2. Every financial document produces **balanced ledger lines** via one pure `postLedger` / `postStock` in `src/domain/posting`, shared by client and server. The server recomputes them and rejects any mismatch (`CALC_MISMATCH`).
3. Every write goes to **IndexedDB + the outbox in one Dexie transaction** (through `src/client/repo` only). The UI never waits for the network.
4. Nothing leaves the outbox until the server acknowledges it.
5. Every page works on a **cold start with the network off**. All routes are static, with **no dynamic segments**: use `?id=` search params. Pages are client components that read Dexie.
6. **Godown isolation:** every business record has a required, immutable `godownId`. Every repo/query function takes `godownId` as a required argument. Nothing mixes godowns except the read-only consolidated module `src/client/queries/consolidated`. The server enforces the same rules (`CROSS_GODOWN_REFERENCE`, `GODOWN_IMMUTABLE`).
7. **No hard-coded user-facing strings.** Everything goes through i18n (`src/i18n/bn.ts` is the canonical shape, and `en.ts` must `satisfies Dictionary`). Server errors return **codes**, never sentences. Stored system data uses codes, never UI text.
8. When something is ambiguous, prefer the option that can never lose or alter money data. After that, prefer the simplest option for a non-technical Bengali user on a cheap Android phone.

## Conventions
- Package manager: **pnpm**. Pin exact versions.
- Use Node runtime route handlers only. No Vercel-only or Edge-only APIs. Host-specific config goes only in `/deploy/*`.
- Folder layout follows `requirement.md` §20: `src/app`, `src/domain` (pure, 100% tested), `src/client` (db, repo, sync, queries), `src/server`, `src/store` (Redux: UI/session state only, never DB copies), `src/components`, `src/i18n`, `tests/`.
- IDs are UUID v7, generated on the device. Business dates are `YYYY-MM-DD` in IST (Asia/Kolkata).
- Dexie migrations are **additive only**.
- Mobile-first: design at 360 px wide, tap targets ≥ 44 px, `inputMode="decimal"`, amounts in `tabular-nums`.
- Each phase writes the tests for the code it builds.

## Commands
Keep this list up to date.
- `pnpm dev`: dev server (http://localhost:3000)
- `pnpm build` / `pnpm start`: production build (`next build && serwist build serwist.config.mjs`, writes `public/sw.js`) and server
- `pnpm typecheck`: `tsc --noEmit`
- `pnpm lint`: ESLint, including the no-float rule (`src/domain`) and the no-JSX-literal rule (`src/app`, `src/components`)
- `pnpm check:no-float`: grep guard over `src/domain`. A line may opt out only with `// float-ok: <reason>`, and only for non-money integer indices.
- `pnpm test`: Vitest (unit + property). Component tests opt in with `// @vitest-environment jsdom`.
- `pnpm format` / `pnpm format:check`: Prettier
- `pnpm test:e2e`: Playwright suite: cold-offline + §13 acceptance, full daily flow bn/en, trade flow, dashboard, two-godown, visual snapshots at 360 px (run `pnpm build` first; boots an in-memory MongoDB + `next start` on :3100 via `tests/e2e/server.ts`). Visual baselines live in `tests/e2e/visual.spec.ts-snapshots/` (per platform; a missing one is written, not failed). After an intended UI change, delete them and re-run.
- `pnpm owner:create --phone=… --name=… [--business=… --address=… --language=bn|en --password=… --godown-name=… --godown-code=… --db=…] [--apply]`: create a new owner / business (D57; dry run without `--apply`; prints a temporary password the owner must replace at first login). The ONLY way to create an owner.
- `pnpm owner:list [--db=…]`: businesses on the database (read-only)
- `pnpm admin:reset-password --mobile=…`: temporary password + new recovery code, signs out every session, forces a password change
- `pnpm seed --owner-phone=… --owner-name=… [--owner-password=…] [--godown-name=… --godown-code=…]`: local development seed only (no forced password change)
- `pnpm icons`: regenerate PWA icons in `public/icons`
- `pnpm check:bundle`: Home route JS size (gzipped) after `pnpm build`; `node scripts/bundle-size.mjs --why` marks the libraries per chunk
- `pnpm lighthouse`: Lighthouse mobile audit of Home, logged in (after `pnpm build`; boots the e2e server). Fails below Performance 85 or when Chrome reports the app not installable
- `pnpm restore --file=backup.json [--owner-phone=…] [--db=…]`: restore an in-app JSON backup into an EMPTY database, or with `--owner-phone` into that owner's business (no Gola yet) (`docs/RESTORE.md`)
- `pnpm fix:due-dates [--apply] [--db=…] [--godown=…]`: one-off D54 repair, copies due dates set on the old reminders tab onto their deals (dry run by default)
- `pnpm fix:mill-direction [--apply] [--db=…] [--godown=…] [--decisions=…]`: one-off v2.1 repair of mill data (dry run by default; run on a copy first)

## Key building blocks (from Phase 1)
- Money and weight: `src/domain/{money,weight,decimal,rounding,digits}.ts`, plus `divRoundHalfUp` and `allocateProportional`.
- Voucher calcs: `src/domain/calc/*`. `recomputeVoucher`, `verifyVoucher` (returns CALC_MISMATCH paths) and `validateVoucherRules` are in `calc/recompute.ts`. Linked-voucher builders (`paidNowPaymentDraft`, `saleLinkedDrafts`, `loadLinkedDrafts`) return drafts.
- Posting: `src/domain/posting`. `post`, `postLedger` and `postStock` take a `PostingContext` (stock position before the voucher). `replay` + `StockBook` rebuild everything in canonical order. `toLedgerLineDocs` / `toStockMoveDocs` serialize the results.
- Scope: `src/domain/scope.ts` provides `collectRefs`, `checkSameGodown` and `assertGodownUnchanged`.
- i18n: `useI18n()` / `useT()` from `src/i18n/I18nProvider.tsx`, plus framework-free `translate()` (`src/i18n/translate.ts`) and formatters (`src/i18n/format.ts`). Cross-script search lives in `src/i18n/translit.ts`.
- Test factories: `tests/helpers/factory.ts` (`mk`, `line`) and `tests/property/arbitraries.ts`.
## Key building blocks (Phases 2–3)
- Writes: `src/client/repo` only. Single vouchers `createVoucher`/`editVoucher`/`voidVoucher`; screens use `savePurchase`/`saveSale`/`saveLoad`/`saveMoney`/`saveMillSettlement` (built on `saveVoucherWithLinked`). Masters: `upsertMaster`. Errors: `RepoError` → `t(errorKey(e))`.
- Reads: `src/client/queries/*` (all take `godownId`) + Dexie `useLiveQuery`; hooks in `src/client/hooks.ts` (`useActiveGodown`, `useGodownRole`).
- UI kit: `src/components/forms/*` (`FormShell`, pickers, fields), `src/components/money/*`, `src/components/lists/common.tsx`, `src/components/system/page.tsx` (`Fresh`, `PageSuspense`, `useParam`, `useWriteGodown`).
- Routes are static; ids via `?id=`. Wrap entry-form routes in `<Fresh>` (Next keeps visited routes alive with React Activity). In e2e use `vis(page, testId)`.
## Key building blocks (Phase 4)
- Writes: `saveSimple` (EXPENSE/CONTRA/TRIP/STOCK_ADJUST/OPENING), `closeDay` / `unlockDay` (`repo/daily.ts`), `saveTransfer` / `voidTransfer` / `acceptTransfer` (`repo/transfer.ts`). Dexie schema v2 adds `transfers` (pending receipts from the server).
- Reads: `queries/{dashboard,cashbank,expenses,vehicles,search}.ts`, `stockSummary` / `stockRegister`; all-godown views only in `queries/consolidated`.
- UI: `src/components/daily/*` (forms, DateNav, DayBanners), `src/components/dashboard/*`, `src/components/godown/GodownWizard.tsx`; generic voucher view `/voucher/view`.
- e2e helpers: `switchGodown`, `createGodownViaWizard`, `createParty`, `switchToEnglish`, `istDate`.
## Key building blocks (Phase 5)
- Reminders: repo `setReminderState` / `createManualReminder` (bill reminders auto-close when Settled); light reads in `queries/reminders.ts`. Web push: `src/server/push.ts` (digest), `/api/push/*`, SW `push` handler, `src/client/pwa/push.ts`.
- Reports: builders in `src/client/reports/defs.ts` (+ all-godown ones in `queries/consolidated/reports.ts`), registry `reports/registry.ts`, one model rendered on screen / print (`/print/report`) / Excel (`modelToSheets`). recharts only in `components/reports/ReportChart.tsx` (lazy).
- Admin/ops: `src/server/admin.ts` (integrity, storage, users, devices, app settings, prefs, backup/restore, compaction), routes in `server/routes/admin.ts`, client calls in `src/client/admin.ts`, cron `/api/cron/daily` + `/api/cron/storage` (header `x-cron-secret`). Integrity logic shared in `src/domain/integrity.ts`.
- Role views: `src/client/access.ts` decides what the `entry` role may SEE (screens via `mayOpenPath`, own vouchers via `mayViewVoucher`); enforced by `RoleGate` and `useMayViewVoucher` (`components/system/page.tsx`); `useViewScope()` in `client/hooks`. A new route is blocked for `entry` until added to `ENTRY_PATHS`. New voucher views/forms/lists must apply `useMayViewVoucher` / `visibleVouchers`.
- Diagnostics: Dexie v3 `clientErrors`, `(app)/error.tsx` boundary, upload + quick integrity after each sync (`src/client/diagnostics.ts`).
- Keep the Home route light: never import `@/client/repo`, `@/client/sync/*` (except `constants`), `@/client/admin` or a value from `@/domain/schemas` in modules reached by the (app) layout or Home; use `queries/*`, `domain/vehicleNumber`, `domain/godownSettings`, `components/vouchers/{paths,VoucherRow}`, `LazyBottomSheet`. Also keep out of that path: `sonner` (use `lazyToast` from `components/system/IdleToaster`), Radix dialog/dropdown/tabs (header menus load on tap via `layout/lazyMenu`), `@tanstack/react-virtual` (`lists/VirtualList`, not `lists/common`), `date-fns`, and `@/i18n/en` / `@/i18n/translateAll` (English loads lazily; `translate()` falls back to Bengali until it is in). Check with `pnpm check:bundle`.

## Key building blocks (v2 Phase 5)
- Bills + payments: `saveBillWithInitialPayment`, `payBill` (OVERPAYMENT → `extraAsAdvance`), `payAdvance`, `mergeVarieties`, `saveBankAccount` in `src/client/repo`; reads in `queries/purchases.ts`.
- Entry kit `src/components/entry/*` (DateField, PartyPicker, BankPicker, VarietyPicker, WeightBlockInput, PaymentFields / PaymentList / AddPaymentSheet); `components/kit/WhatsApp.tsx`; print views in `src/app/(print)` with `components/print/ReceiptSheet.tsx`.

## Key building blocks (v2 Phases 6–8)
- Sales: `repo/sales.ts` (delivery steps, confirm order, inter-Gola transfer = one op group across two Golas), `queries/sales.ts` (incl. `stockAvailable`). Expenses: `queries/expenses.ts` (day view, unpaid, farmer-payment bills). Dashboard: `queries/dashboard.ts` (one Gola) + `queries/consolidated/dashboard.ts` (sum), `repo/daily.ts` (day close / reopen, contra, opening cash / stock, stock count).
- Shared UI: `components/entry/{PartyAccount,docPath,docLabel}`; dashboard tabs are `next/dynamic` chunks (keep heavy code off Home).

## Key building blocks (v2 Phase 9, corrected in v2.1 — DECISIONS D53)
- **Mills pay the broker.** A dispatch is a receivable (Dr PARTY:mill / Cr MILL_SALES); collections are IN; a paddy return is a credit; the final settlement is a `MILL_SETTLEMENT` doc (MILL_DEDUCTION), never a sale; the conversion is stock-only. Never add a "mill payable".
- Payment direction comes only from `domain/v2/direction.ts` (`PAYMENT_DIRECTION`, `directionFor`, `assertPaymentDirection`), enforced in `validateDocRules` + `validateLinks` (device and server). Dispatch dues are netted with `millCredits` (pass it to `dueBillsOf`).
- Mill: `repo/mill.ts` (`saveMillReturn`, `findDuplicateReturn`, `saveMillSettlement`, `saveMillRefund`); dispatches and second-party entries use `saveBillWithInitialPayment`, conversions `saveDoc`. One settlement per dispatch (`settlementGuard`). Reads in `queries/mill.ts` (`dispatchMoney`, `dispatchBalance`). UI in `components/mill/*` (forms, `MillTabs`, `SettleForm` = `FinalSettlementForm`, `RefundSheet`, `common.tsx`), routes under `/mill/*`.
- On-account second-party money: `payAdvance(..., "SECOND_PARTY")` / `AdvanceSheet sourceType`.
- Data repair for v2.0 mill data: `pnpm fix:mill-direction` (`src/server/fixMillDirection.ts`; `docs/OPERATIONS.md` §6a).

## Key building blocks (due dates, D54)
- Only PURCHASE / SALE / MILL_DISPATCH carry `dueDate` (`domain/v2/dueDate.ts`: `isDueDateType`, `dueDateOf`, `checkDueDate`, `autoReminderState`). It is a reminder, never a rule: never use `DateField` (business dates, no future) for it; use `DueDateField` / `DueDatePanel` / `ChangeDueDateSheet` (`components/entry/DueDate`).
- Change it only with `setDueDate` (push op `dueDate`, same rev, no posting, no day lock, LWW); full edits keep the stored value (device `prepareEdit`, server `keepDueDate`). Legacy `dueDate` on other types is kept and ignored.
- `BillState` = status (UNPAID / PARTIAL / PAID) + `overdue` flag; lists use `displayStatus` / `matchesPayFilter`. Deal payments can't predate the deal (`PAYMENT_BEFORE_DEAL`, device only). `?pay=1` on a deal page opens the pay sheet.

## Key building blocks (rice switch + page actions, D55)
- Rice / other products are shown unless `business.settings.riceEnabled === false`: decide with `riceShown()` (`domain/businessSettings`) / `useRiceShown()`, never by reading the field. Display only, never alter data. Rice-only tabs, actions, reports and report columns carry `rice: true` (`SectionTab`, `SectionAction`, `ReportDef`, `Column`).
- Add buttons live in `Section.actions` (`components/shell/sections.ts`, per tab) and render in the section heading; edit buttons go in `PageTitle edit={…}`. Both use `components/shell/ActionLink`. Don't add in-tab "new" buttons for link forms.
- The app frame clips sideways overflow; the acceptance e2e checks element boxes, so still fix a too-wide row at its source.

## Key building blocks (purchase vehicle fare, D56)
- `Purchase.vehicleFare` (owner party with role `TRANSPORTER`, vehicle kind, amount, note) posts Dr PARTY:farmer / Cr PARTY:owner; purchase value and stock unchanged; never an expense. `billsOf(purchase)[0]` is the farmer's bill (total − fare); a second `VEHICLE_FARE` bill (`vehicleFareSourceId` = `${id}:fare`) is the owner's. Filter a purchase's payments by `source.id` to keep farmer and fare payments apart.
- Repo `repo/fares.ts`: `saveVehicleOwner` (no duplicates, `DUPLICATE_PARTY`), `adoptVehicleOwner`, `importVehicleOwner` (copy from another Gola), `farePaymentItem` (paid now, `extra` of `saveBillWithInitialPayment`), `payVehicleOwner` (FIFO, never over); `voidDocs` reverses a grouped payment. Edit guard `fareBillChanged` (device + server). Reads `queries/fares.ts`; other Golas only via `queries/consolidated/vehicleOwners.ts`. UI `components/fares/*`, page `/purchase/vehicle-owner`, tab `fares`.

## Key building blocks (advance deducted from a purchase, D59)
- `Purchase.advanceAdjustment.amountPaise` = the party's advance this purchase takes (absent = না). It **posts nothing** (advance + purchase already net in `PARTY:<id>`); it only counts as paid on the farmer's bill: `billsOf(purchase)[0].advancePaise`, `billState().advancePaise` (part of `paidPaise`). Net payable = `bill.totalPaise − advancePaise` (`netPayableOf`); pay sheets / payment lists for a purchase work from the net.
- Shared rules `domain/v2/advance.ts` (`advanceOf`/`advanceBook`, `availableAdvance`, `proposedAdjustment`, `advanceWriteError`, `advanceBillError`, `separateAdvance`): device `assertAdvanceGuard` (repo/docs, create / edit / void) and server `checkAdvance` (applyOp) call the same functions; `ADVANCE_EXCEEDED` / `ADVANCE_USED`. Reads `queries/advance.ts` (`partyAdvance`, `advanceForPurchase`). Never auto-fix a refused op: `resolve.dropAdvanceDeduction` is the user's Sync-screen choice.
- Due & Advance keeps a buy-side party's outstanding advance on its own অগ্রিম row (`PartyDue.advance` / `separateAdvancePaise`; key rows by party + category); dashboard `farmerAdvancePaise`; `LedgerRow.advancePaise` = non-cash memo row (no debit / credit). i18n namespace `adv`.

## Key building blocks (settle from advance later, D61)
- Later settlements: `Purchase.advanceSettlements[] {id, date, amountPaise, note?, at}` (non-cash, posts nothing), next to the form's `advanceAdjustment`. Read them only through `advanceAdjustedOf` (form + later), `formAdvanceOf`, `laterAdvanceOf`, `takesAdvance` (`domain/v2/payments`); the advance book counts each on its own date.
- Write with `settleFromAdvance` / `removeAdvanceSettlement` (`repo/advance.ts`, an edit of the purchase); the most allowed is `settlementRoom` (`queries/advance.ts`). A settlement-only edit is day-locked by the settlement dates (`settlementOnlyDates`). Full edits must carry `existing.advanceSettlements`. UI `components/purchase/AdvanceSettle.tsx`; i18n `adv` (wording "অগ্রিম থেকে সমন্বয়").

## Key building blocks (sessions, D60)
- Logout ONLY on `SESSION_END_CODES` (`server/auth.ts`) → client `SessionEndedError` / `isReauthError` (`client/auth/session.ts`); never on network errors, offline, timeouts or 5xx. Never add another path that sets `authRequired` or wipes tokens.
- Refresh is single-flight (`refreshAccess`: in-tab promise + `navigator.locks` + BroadcastChannel `dk-auth`); never call `/api/auth/refresh` directly. Refresh tokens are keyed by `tokenKey` (SHA-256) and never kill the family; sign devices out with `signOutDevices(db, …, reason)` (`server/users.ts`), not by deleting tokens. The reason shows on the login page (`META.logoutReason`).
- `apiCall` has a 60 s timeout (`CallOptions.timeoutMs` for long calls). The SW keeps every `/api/*` network-only (`client/pwa/swRules.ts`).

## Key building blocks (profit analysis, D62)
- One pure engine `domain/v2/profit.ts` (`profitBook`, `dealProfit`, `periodProfit`, `profitBy`, `profitTrend`, `stockMovement`, `serialisePeriod`): device `client/queries/profit.ts` (+ `queries/consolidated/profit.ts`), server `serverProfit` (`GET /api/admin/profit`). Never compute profit anywhere else; reports' "gross profit" uses it too. The ledger's posting is NOT changed by it.
- Costs linked to a deal: `Expense.linkedDealId` (PURCHASE → capitalised, SALE / MILL_DISPATCH → direct cost, CONVERSION → rice cost); checked by `validateLinks` + `collectRefs`. Picker `components/expenses/DealPicker`; `?link=<id>` on `/expenses/new`.
- UI: `components/profit/ProfitCard` (`ProfitCard`, `ProfitFigures`), Dashboard tab `components/dashboard/ProfitTab` (lazy). Hidden from the `entry` role.
- Late Bengali strings: namespaces used only off the Home route live in `i18n/v2/bnLate.ts` (now `prf`); every module that renders them calls `registerLateStrings()` (`@/i18n/late`) at top level. Put a new namespace there when Home JS (`pnpm check:bundle`) is tight.

## Key building blocks (multi-owner, D57)
- One deployment, many independent owners (businesses). **Every server read or write an owner can trigger must stay inside `user.businessId`**: Golas via `godownIdsFor`, users via `businessUserIds` / `userOfBusiness` (`server/admin.ts`); another business's record = `NOT_FOUND`. Unique indexes are per business (`{businessId, code}`, `{businessId, number}`); app settings are `appSettings._id = businessId` (`getAppSettings(db, businessId)`).
- Owners are created only by `server/provision.ts` (`createOwner`, `planOwner`, `temporaryPassword`) from `scripts/create-owner.ts`. Never call `createBusinessWithOwner` / `createOwner` from `src/app`, `src/server/routes` or `src/client` (`tests/unit/no-public-signup.test.ts`).
- `mustChangePassword`: `authenticate(db, req)` refuses with `PASSWORD_CHANGE_REQUIRED` unless `{ allowPasswordChange: true }` (only `/api/me/password`). Client: `/change-password` page, `client/auth/password.changePassword`, `AuthGate` + `useAfterSignIn` route there, the sync engine waits.
- Change a user record with `updateUserRecord` (`server/users.ts`: new rev + changelog, so every device of that user pulls it).
- Synced settings: `domain/userPrefs` (no zod: start-up path; wire schema in `userPrefsSchema.ts`), server `setMyPrefs`, client `client/prefs.recordPrefChange` → `sync/prefs.flushPrefs` (in the engine) → `PrefsFollower`. Screens change settings with `useUserPrefs()` (`components/system/userPrefs`), never raw `setLang` / `setTheme`. A new user-level setting = add it to `PREF_KEYS` / `PREF_VALUES` + the user schema.
- Rejected push ops carry `server` (the server's current copy); `discardOp` adopts it.
- Startup migration `migrateMultiOwner` (`server/db.ts`, after `ensureIndexes`): additive and idempotent only.

## Key building blocks (v2 Phase 12)
- Header: `layout/HeaderTools` (search → `/search`, bell → due reminders), loaded lazily. Settings `/settings` (theme, links, Excel export, JSON backup, integrity check incl. `negativePositions`).
- Tests that guard the whole app: `tests/e2e/acceptance.spec.ts` (Tests 7, 8, 11: every tab of every section at 360 / 768 / 1280 px with no horizontal scroll), `tests/repo/edit-reversal.test.ts` (Test 10), `tests/unit/i18n*.test.ts` (key + placeholder parity, no unused keys). A new tab must fit 360 px (`min-w-0` on flexible flex children).

## Key building blocks (v2 Phase 11)
- Reports: add a `ReportDef` to `src/client/reports/defs.ts` (`REPORTS`); it appears in its section's রিপোর্ট tab (`LazyReports`), prints at `/print/report?r=<id>&from&to&opt`, and exports to Excel / CSV / image from the same `ReportModel` (exact cells). `printHrefOf()` builds print links (party statements use `party-ledger`).
- Voice: `components/voice/VoiceButton` (+ `VoiceText`); number fields take `voice`.

## Key building blocks (v2 Phase 10)
- Loads: `repo/loads.ts` (link both sides in one op group; `linkFromLoadItem` + `saveBillWithInitialPayment(..., { extra })` for create-from-load), `queries/loads.ts`, `components/loads/*`.
- Dues: `queries/dues.ts` (`partyDues`: remaining = ledger balance; use `dueBillsOf`, never `billsOf`, for anything "owed"), `payParty` (FIFO across bills), `components/dues/{DueTabs,PayAcross}`.
- Vehicles: `repo/trips.ts` (`saveTrip`), `queries/vehicles.ts`, `components/vehicles/*` (`VehiclePicker`, `TripForm`, `VehicleTabs`). i18n namespaces `ld`, `dues`, `veh` (the v1 `due` namespace still exists and would shadow a v2 `due`).

## Key building blocks (UI refresh, D52)
- Design tokens + component classes live in `src/app/globals.css`: section accents `.accent-<section>` (`--sa`/`--sb`), tones `.tone-{green,gold,in,out,warn,blue,violet}`, `.hero`, `.tile-accent`, `.bg-accent-grad`, `.glass`, `.surface`. Controls: `Button` (raised), `.tabbar` + `.tab` (underline, `aria-selected`), `.chip` (`aria-pressed`), `.choice` (`aria-checked`), `.seg` (small switch). Never style a tab or chip like a button, or the reverse.
- Motion: `anim-rise` / `anim-zoom` / `anim-pop` / `anim-grow-x` (CSS only; never add a JS animation library: start-up budget).
- Kit: `Panel` takes `icon` + `tone`; `MetricCard` / `TxnCard` take `tone`; `EmptyArt`.
- Charts: `components/charts/Donut` (SVG, legend + exact amounts), `LazyTrendChart` / `LazyBarsChart` from `components/charts/lazy` (recharts, lazy). Colours `var(--chart-1…8)` in fixed order (validated for colour blindness); keep an entity's colour stable, never by rank. Dashboard trend data: `golaTrend` / `trendFor`.

## Key building blocks (QA pass, 2026-11-26)
- Sign-in: login and recover go through `signInWith` (`client/auth/session.ts`); a different user gets a wiped device and no PIN.
- Sheets + history: `client/ui/backStack.ts` defers a push while a release's `history.back()` is in flight (never call `history.pushState` for sheets yourself).
- Forms: `FormShell` scrolls the first new `role="alert"` into view after Save, so give every form warning / error `role="alert"`.
- Display helpers: `displayVehicleNumber` (domain/vehicleNumber) for any vehicle shown; `docTitle` / `docAmountPaise` (components/entry/docLabel) for mixed lists; `t()` localises every numeric placeholder; report columns that must not be summed take `noTotal`.
- `BankAccountForm` (components/entry) is the one bank-account form (page + inline in `BankPicker`).
- Party details (name / mobile / address) change only through `updatePartyDetails` (repo/parties.ts; keeps roles + other fields, books untouched); UI `PartyForm` (components/entry/Fields, add or edit) and `EditPartySheet` (PartyAccount) behind `PageTitle edit={{ onClick }}` on the farmer, customer, second-party and dues party pages.
- Small screens: big amounts use `wrap-anywhere` (never overflow / cut); `MetricCard` sizes its number to the card (container units); `LedgerTable` is a stacked grid on phones, 4 columns from `sm`; base CSS pads every table cell and keeps `td.tabular` on one line (tables scroll in their box).

## Key building blocks (Due Notebook, D58)
- পুরনো বাকির খাতা is a memo OUTSIDE the books: `domain/dueNotebook.ts` (schemas, `noteState`, `checkNoteAmounts`, `checkPayment`), repo `repo/notebook.ts` (`createDueNote`, `editDueNote`, `deleteDueNote`, `addDueNotePayment`; import it directly, not via the repo index), reads `queries/notebook.ts` (+ `queries/consolidated/notebook.ts`), server `server/apply/notebook.ts` (called from `applyOp`), UI `components/notebook/*`, routes `/notebook`, `/notebook/new`, `/notebook/edit?id=`.
- Own tables / collections `dueNotes` + `dueNotePayments` (entities `dueNote` / `dueNotePayment`). Never post ledger lines or stock moves, never create a voucher / payment / party, and never read these records from dashboard, cashbook, dues, stock, reports or exports. `tests/unit/notebook-isolation.test.ts` fails if a notebook module imports posting / payment / stock / ledger / report code or another module mentions the records: don't import `components/entry/Fields` or `@/client/repo` (index) in notebook screens.
- The ninth section (`Section.key "notebook"`, not primary). One-tab sections show no tab bar.

## Environment notes
- Windows 11. **The Bash tool fails in this environment (fork errors). Use the PowerShell tool.**
- The project folder is **inside OneDrive** (the user chose to keep it there). `pnpm-workspace.yaml` sets `nodeLinker: hoisted` to avoid symlink problems. If `pnpm install` or a build fails with EPERM / EBUSY / file-locked errors, ask the user to **pause OneDrive sync** and retry.
- PowerShell 5.1 `Set-Content -Encoding utf8` writes a BOM. Write files with the Write/Edit tools, or with `[IO.File]::WriteAllText(..., (New-Object Text.UTF8Encoding $false))`.
- Next.js **16.4** has `cacheComponents` enabled. `AGENTS.md`, which `next dev` maintains, says to read `node_modules/next/dist/docs/` before using Next APIs. Prerender must be deterministic, so `src/app/providers.tsx` gates the whole app to the client: the static HTML is a splash, and the UI renders from the device. Keep it that way, because pages must never depend on server render.
- Node 24, pnpm 10, git 2.52.
- Client [CONFIRM] questions: build with the spec defaults, which are tracked in `docs/CLIENT-DEFAULTS.md`.
