/**
 * List the owners (businesses) on this deployment (D57), read-only:
 *   pnpm owner:list [--db=<database>]
 * One line per business: owner name and mobile, business name, Golas, staff, records, when it
 * was created and whether the owner still has to replace the temporary password.
 * Reads `.env` / `.env.local` (MONGODB_URI, MONGODB_DB).
 */
import { existsSync } from "node:fs";
import { closeMongo, cols, getMongoClient } from "@/server/db";
import { serverEnv } from "@/server/env";

async function main() {
  for (const f of [".env", ".env.local"]) if (existsSync(f)) process.loadEnvFile(f);
  const dbArg = process.argv.slice(2).find((a) => a.startsWith("--db="));
  const db = (await getMongoClient()).db(dbArg?.slice("--db=".length) || serverEnv().dbName);
  const k = cols(db);
  const businesses = await k.businesses.find({}).sort({ createdAt: 1 }).toArray();
  console.log(`database: ${db.databaseName} · ${businesses.length} business(es)\n`);
  for (const b of businesses) {
    const owner = await k.users.findOne({ _id: b.ownerUserId });
    const golas = await k.godowns.find({ businessId: b._id }).toArray();
    const staff = await k.users.countDocuments({ businessId: b._id, isOwner: false });
    const records = await k.vouchers.countDocuments({ businessId: b._id });
    const flags = [
      owner?.mustChangePassword ? "must change password" : null,
      owner && !owner.active ? "INACTIVE" : null,
    ].filter(Boolean);
    console.log(`${b.name}  (${b._id})`);
    console.log(
      `  owner:   ${owner?.name ?? "?"} · ${owner?.phone ?? "?"}${flags.length ? ` · ${flags.join(", ")}` : ""}`,
    );
    console.log(
      `  golas:   ${golas.map((g) => `${g.name} [${g.code}]${g.status === "archived" ? " (archived)" : ""}`).join(", ") || "none"}`,
    );
    console.log(
      `  staff:   ${staff} · records: ${records} · created: ${b.createdAt.slice(0, 10)}\n`,
    );
  }
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => closeMongo());
