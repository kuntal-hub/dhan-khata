# Operations — per-client setup and running (spec §17–18)

One codebase. **One deployment can serve many owners** (D57): each owner is an independent
business with its own Golas, records, staff and settings, fully separated from the others. Small
clients are simply added as owners to the shared deployment (§4); a client who wants (and pays
for) their own site still gets one with the steps below. Deploy every site on each release (same
git tag).

## 1. MongoDB Atlas (free M0, region Mumbai `ap-south-1`)
1. New Atlas **project** per client (e.g. `dhan-khata-client-a`) → create a free **M0** cluster in
   **Mumbai**.
2. Database Access → add user `dhan_khata_app` with **readWrite on `dhankhata` only** and a long
   generated password. Optionally a second user `dhan_khata_backup` with `read` for backups.
3. Network Access → `0.0.0.0/0` (serverless hosts have no fixed IP; the strong password compensates).
4. Copy the SRV connection string → `MONGODB_URI`.

## 2. Secrets for the app (Netlify → Site configuration → Environment variables)
Generate fresh values per client (never reuse between clients):
```
MONGODB_URI=mongodb+srv://dhan_khata_app:<password>@cluster0.xxxx.mongodb.net/
MONGODB_DB=dhankhata
AUTH_JWT_SECRET=<node -e "console.log(require('crypto').randomBytes(48).toString('base64'))">
AUTH_REFRESH_SECRET=<another one>
CRON_SECRET=<node -e "console.log(require('crypto').randomBytes(32).toString('hex'))">
VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY=<node -e "console.log(require('web-push').generateVAPIDKeys())">
VAPID_SUBJECT=mailto:<your email>
NEXT_PUBLIC_APP_NAME=ধান খাতা
NEXT_PUBLIC_CLIENT_SLUG=client-a
TZ=Asia/Kolkata
```
Changing `AUTH_*` logs everybody out (their offline data stays and syncs after the next login).
Changing VAPID keys means each phone must turn phone reminders on again.

## 3. Netlify site
1. New site from the private GitHub repo. Build settings come from `deploy/netlify.toml`
   (copy it to the repo root as `netlify.toml`, or point the site's config path at it).
2. Add the environment variables above. Node 24, `pnpm build`.
3. Optional custom domain. HTTPS is automatic.
4. Open `https://<site>/api/health` → `{"ok":true}`.

## 4. Adding an owner (a new client on a deployment)
**Step-by-step operator guide with every option and error: `docs/OWNER-CLI.md`.**

There is no sign-up page and no public way to create an owner: only you create owners, from your
own machine, with that deployment's `MONGODB_URI` / `MONGODB_DB` in `.env.local`.
```
pnpm owner:create --phone=98xxxxxxxx --name="Owner name" --business="Business name"
# optional: --address="…" --language=bn|en --godown-name=Rampur --godown-code=RP --password=…
# → dry run: checks the number and the Gola code, writes nothing; it prints the target database
pnpm owner:create … --apply        # creates the owner and prints the mobile + temporary password
pnpm owner:list                    # every business on this database (read-only)
```
- A mobile number can have only one account on a deployment (owner or staff); the script refuses
  a number already in use.
- Share the mobile number and the printed password with the owner. At the first login the app
  asks them to choose their own password (it can't open anything before that), then a PIN.
- Without `--godown-*` the owner creates their first Gola in the app. Gola codes only need to be
  unique within one business.
- The owner gets no recovery code from the script: they can make one in Profile. If they are
  locked out: `pnpm admin:reset-password --mobile=…` (temporary password + new recovery code,
  every session signed out, must change it again at the next login).
- Moving a client from their own deployment to the shared one: create the owner (without a Gola),
  then `pnpm restore --file=<their full backup>.json --owner-phone=<their mobile>` (see
  `docs/RESTORE.md`). `pnpm seed` is for local development only.
## 5. GitHub Actions (repository → Settings → Secrets and variables → Actions)
Per client (suffix `CLIENT_A`, `CLIENT_B`, … — add a matrix entry in each workflow):

| Secret | Used by | Value |
|---|---|---|
| `MONGODB_URI_CLIENT_A` | nightly-backup | the client's URI (the read-only backup user is enough) |
| `APP_URL_CLIENT_A` | daily-cron, storage-check | `https://client-a.netlify.app` (no trailing slash) |
| `CRON_SECRET_CLIENT_A` | daily-cron, storage-check | same as the site's `CRON_SECRET` |
| `BACKUP_AGE_RECIPIENT` | nightly-backup | your `age` public key (`age-keygen -o dhan-khata-backup.key`) |

Workflows:
- `nightly-backup.yml` — 02:00 IST `mongodump --archive --gzip` → encrypted with `age` → artifact,
  kept 30 days. **Keep the private age key safe and offline**; without it backups can't be read.
- `daily-cron.yml` — every hour 06:00–22:00 IST `POST /api/cron/daily`: pings the DB (prevents the
  Atlas free cluster's 30-day pause), sends the reminder digest once a day at the owner's chosen
  hour (Settings → App settings, default 08:00), refreshes the integrity summary.
- `storage-check.yml` — Mondays: fails (→ GitHub emails you) when the database is above 400 MB of
  the 512 MB free tier.
- `ci.yml` — typecheck, lint, tests, build, e2e on every push / PR.

GitHub's free private-repo minutes (2,000/month) cover two clients: ~510 cron runs + ~30 backups
per client per month.

## 6. Release checklist
1. `pnpm typecheck && pnpm lint && pnpm check:no-float && pnpm test && pnpm build && pnpm test:e2e`
2. Bump `version` in `package.json` (shown in Settings → About), update `docs/CHANGELOG.md`, tag.
3. Deploy every client site (Netlify → Deploys → Trigger deploy, or push to the release branch).
4. Phones show “নতুন সংস্করণ” and update when the user taps it (never in the middle of a sync).
5. Check `/api/health` and one owner login per client.
Keep Next.js patched: check its security releases monthly and redeploy all clients.

## 6a. Mill direction fix (v2.1, one-off per client)
The v2.1 release changes how mill dispatches post (the mill pays the broker; see
`docs/BUGFIX_MILL_DIRECTION.md`). Existing data is repaired once, right after deploying v2.1:
1. Copy the database (`mongodump` → `mongorestore` into `<db>_fixcopy`).
2. Dry run on the copy: `pnpm fix:mill-direction --db=<db>_fixcopy`. Read `docs/MILL_FIX_REVIEW.md`
   with the owner and fill in `docs/mill-fix-decisions.json` (payments wrongly entered as paid to a
   mill, the real price of old "for milling" dispatches, old return values).
3. `pnpm fix:mill-direction --db=<db>_fixcopy --apply`; check `docs/MILL_FIX_RECONCILIATION.md`:
   every stock check must be OK, and cash/bank may change only by 2 × each flipped payment.
4. Same command on production with `--apply`. Phones re-download every voucher of the repaired
   Golas on their next sync (their local ledger lines, stock moves and daily totals follow).
   A phone with unsynced mill entries should sync **before** step 4.
5. Run it again: every Gola must report `unchanged`.

## 6b. Due dates fix (D54, one-off per client)
Before D54, "তারিখ বদলান" on the reminders tab saved the new date only in the reminder, not on the
purchase / sale / mill dispatch. After deploying D54 (which reads due dates from the deal only):
1. `pnpm fix:due-dates` (dry run): lists each deal whose reminder holds a different date, and the
   ones skipped (a date before the deal, a reversed deal, or an expense / trip / second-party record,
   which no longer has a due date).
2. `pnpm fix:due-dates --apply`: copies the dates onto the deals (only `dueDate`; no money, stock or
   revision change; audited). Phones get them on their next sync.
3. Run the dry run again: nothing left to change. (`--db=<copy>` / `--godown=<id>` as in §6a.)

## 6c. Multi-owner upgrade (D57, once per existing deployment)
Nothing to run by hand. Existing data is kept as it is; the server upgrades itself at its first
start on the new version:
- the deployment-wide unique indexes on Gola code and voucher number are replaced by per-business
  ones (the new ones are built first; dropping an index never changes a document);
- the old app settings (digest hour, default language) are copied to the existing business.
The existing owner and staff keep logging in as before (no password prompt). Order:
1. Take a backup (Settings → full backup, and the nightly `mongodump`).
2. Deploy the new version and open `/api/health` once (the first request runs the upgrade).
3. Only then create new owners with `pnpm owner:create` (§4). Running the script against the
   database also runs the same upgrade, so doing it before deploying is harmless, but deploy first.
4. Check: `pnpm owner:list` shows the existing business with its Golas and record count.
Removed: the `ALLOW_REGISTRATION` variable (delete it from the site's environment; it is ignored).

## 7. Year close and archival (spec §17.4)
1. Owner → Settings → Backup & export → **Download full backup (All godowns)**; keep the file
   (and the nightly archive of the same day) somewhere safe.
2. Owner → Settings → App settings → **Year close — shrink old sync logs**: keeps only the latest
   change entry per document and removes processed-op records older than 30 days. Vouchers,
   ledger lines and balances are **not** touched; phones with any cursor still get every document.
3. If the database still nears 512 MB: create a second free project ("archive"), restore the
   closed year's backup there (docs/RESTORE.md, path B) as a read-only reference, then — only
   with the owner — upgrade the live cluster (Atlas Flex/M10) rather than deleting history.
   Moving old ledger lines out of the live database is **not** automated in v1.

## 8. Troubleshooting
- A phone shows “অন্য ফোনের তথ্য …” / stuck items: Sync screen lists every waiting item with retry;
  Settings → About → *Export unsynced data* saves them; *Import data from another phone* re-queues
  them on a working phone.
- Problem reports: owner → Settings → App settings → Problem reports (sent from the error screen).
- Integrity: owner → Settings → Integrity check (device checks + comparison with the server).
