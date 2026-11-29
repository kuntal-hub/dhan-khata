# Restore (spec §17.2)

There are two kinds of backup. Use the matching restore path.

| Backup | Made by | Restore with |
|---|---|---|
| **Nightly archive** `client-a-YYYY-MM-DD.archive.gz.age` | GitHub Actions `nightly-backup.yml` (`mongodump`, encrypted with `age`) | `mongorestore` (exact copy of the whole database) |
| **In-app full backup** `dhan-khata-backup-<all\|CODE>-YYYY-MM-DD.json` | Owner → Settings → Backup & export | `pnpm restore --file=… [--owner-phone=…]`, or Settings → Backup → Restore (owner with no godown yet) |

Always restore into a **new, empty** database first, check it, then point the app at it.

## A. From a nightly archive (preferred for disaster recovery)

1. Download the artifact: GitHub → Actions → *Nightly backup* → the run → Artifacts.
2. Decrypt with your private age key:
   `age -d -i ~/dhan-khata-backup.key -o dump.gz client-a-2026-11-24.archive.gz.age`
3. Restore into an empty database (new Atlas cluster, or a new database name):
   `mongorestore --uri="mongodb+srv://USER:PASS@NEW-CLUSTER/" --archive=dump.gz --gzip`
4. Set the Netlify env var `MONGODB_URI` (and `MONGODB_DB` if renamed) and redeploy.
5. On every phone: Settings → About → *Download everything again from the server*. This works only
   when nothing is waiting to sync on that phone; otherwise let it sync first.
6. Owner → Settings → Integrity check → *Compare with the server* for each godown. It must say
   “✅ সার্ভারের সাথে মিলেছে”.

## B. From an in-app JSON backup

The JSON holds godowns, masters, vouchers, reminders, day status and transfers. Ledger lines and
stock moves are **rebuilt** by re-posting every voucher, so the totals are identical to the source.

- CLI, whole deployment (any machine with the repo and Node 24): put the target `MONGODB_URI` in
  `.env.local`, then `pnpm restore --file=dhan-khata-backup-all-2026-11-24.json [--db=dhankhata]`.
  Refuses when the database has any godown.
- CLI, one owner on a shared deployment (D57): create the owner first (`pnpm owner:create …
  --apply`, no godown), then `pnpm restore --file=… --owner-phone=98xxxxxxxx`. Everything goes into
  that owner's business; no other business is touched. Refuses when that owner already has a
  godown (`not-empty`) or when the backup's records already exist in the database, e.g. the source
  business is still there (`ids-exist`; nothing is written).
- In the app: the owner logs in (still without a godown); Settings → Backup & export →
  *Restore from a backup* restores into their own business, with the same rules.

Users are **not** part of the JSON backup: re-create staff after a restore.

## Test restore (Definition of Done §19.3)

Before go-live, and then monthly per client: restore last night's archive into a scratch database
(step A.3 with `--nsFrom="dhankhata.*" --nsTo="restoretest.*"`), point a local `pnpm dev` at it
(`MONGODB_DB=restoretest`), run the integrity check and compare a few party balances with the live
app, then drop the scratch database. The automated equivalent runs in CI
(`tests/sync/phase5.test.ts`, “backup → restore”).
