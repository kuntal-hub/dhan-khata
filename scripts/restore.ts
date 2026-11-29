/**
 * Disaster recovery (spec §17.2): restore an in-app "full backup" JSON.
 *   pnpm restore --file=backup.json [--db=dhankhata]
 *     → into an EMPTY database (no Golas at all), the backup's business included
 *   pnpm restore --file=backup.json --owner-phone=98300xxxxx [--db=…]
 *     → into that owner's business (D57: many owners per database), which must have no Gola yet
 *       (create the owner first with `pnpm owner:create`); other businesses are not touched.
 * Reads `.env` / `.env.local` (MONGODB_URI, MONGODB_DB). Ledger lines and stock moves are
 * rebuilt by re-posting every voucher. For `mongodump` archives use `mongorestore` instead
 * (docs/RESTORE.md).
 */
import { existsSync, readFileSync } from "node:fs";
import { normalizePhone } from "@/domain/phone";
import { restoreBackup, type Backup } from "@/server/admin";
import { closeMongo, cols, getMongoClient } from "@/server/db";
import { serverEnv } from "@/server/env";

function args(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const a of process.argv.slice(2)) {
    const m = /^--([a-z-]+)=(.*)$/.exec(a);
    if (m) out[m[1]!] = m[2]!;
  }
  return out;
}

async function main() {
  for (const f of [".env", ".env.local"]) if (existsSync(f)) process.loadEnvFile(f);
  const a = args();
  if (!a.file) {
    console.error(
      "Usage: pnpm restore --file=<backup.json> [--owner-phone=<mobile>] [--db=<database name>]",
    );
    process.exit(2);
  }
  const backup = JSON.parse(readFileSync(a.file, "utf8")) as Backup;
  const client = await getMongoClient();
  const db = client.db(a.db ?? serverEnv().dbName);
  let businessId: string | undefined;
  if (a["owner-phone"]) {
    const owner = await cols(db).users.findOne({
      phone: normalizePhone(a["owner-phone"]) ?? "",
      isOwner: true,
    });
    if (!owner) throw new Error(`No owner with mobile ${a["owner-phone"]} in ${db.databaseName}`);
    businessId = owner.businessId;
  }
  const counts = await restoreBackup(db, null, backup, businessId ? { businessId } : {});
  console.log(
    JSON.stringify(
      { restoredInto: db.databaseName, ...(businessId ? { businessId } : {}), counts },
      null,
      2,
    ),
  );
  await closeMongo();
}

main().catch(async (e) => {
  console.error(e instanceof Error ? e.message : e);
  await closeMongo();
  process.exit(1);
});
