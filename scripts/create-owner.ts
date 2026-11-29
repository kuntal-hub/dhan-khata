/**
 * Create a new OWNER (a new, independent business) on this deployment (D57). Operator only:
 * there is no sign-up page and no public endpoint for this.
 *
 *   pnpm owner:create --phone=98300xxxxx --name="Owner Name" [--business="Business Name"]
 *                     [--address=…] [--language=bn|en] [--password=…]
 *                     [--godown-name=Rampur --godown-code=RP] [--db=<database>]
 *   → dry run: checks everything, writes nothing
 *   add --apply to create it
 *
 * Without --password a temporary one is generated (no look-alike characters). Share the mobile
 * number and the password with the owner: at the first login the app makes them choose their own
 * password before anything else. The first Gola is optional (the owner can create it in the app).
 * Reads `.env` / `.env.local` (MONGODB_URI, MONGODB_DB). Never touches another business.
 */
import { existsSync } from "node:fs";
import { closeMongo, ensureIndexes, getDb, getMongoClient, upgradeMultiOwner } from "@/server/db";
import { createOwner, planOwner, type OwnerInput } from "@/server/provision";

function args(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const a of process.argv.slice(2)) {
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(a);
    if (m) out[m[1]!] = m[2] ?? "true";
  }
  return out;
}

const USAGE =
  'Usage: pnpm owner:create --phone=<10-digit mobile> --name="<owner name>" ' +
  '[--business="<business name>"] [--address=…] [--language=bn|en] [--password=…] ' +
  "[--godown-name=… --godown-code=…] [--db=…] [--apply]";

/** Where we are writing, without the credentials in the URI. */
function target(dbName: string): string {
  const uri = process.env.MONGODB_URI ?? "";
  const host = /@([^/?]+)/.exec(uri)?.[1] ?? /\/\/([^/?]+)/.exec(uri)?.[1] ?? "?";
  return `${host} / ${dbName}`;
}

async function main() {
  for (const f of [".env", ".env.local"]) if (existsSync(f)) process.loadEnvFile(f);
  const a = args();
  if (!a.phone || !a.name || a.help) {
    console.error(USAGE);
    process.exit(2);
  }
  if (a.language && a.language !== "bn" && a.language !== "en") {
    console.error("--language must be bn or en");
    process.exit(2);
  }
  if (Boolean(a["godown-name"]) !== Boolean(a["godown-code"])) {
    console.error("--godown-name and --godown-code go together");
    process.exit(2);
  }
  let db;
  if (a.db) {
    db = (await getMongoClient()).db(a.db);
    await ensureIndexes(db);
    await upgradeMultiOwner(db);
  } else db = await getDb();

  const input: OwnerInput = {
    phone: a.phone,
    name: a.name,
    ...(a.business ? { businessName: a.business } : {}),
    ...(a.address ? { businessAddress: a.address } : {}),
    ...(a.language ? { language: a.language as "bn" | "en" } : {}),
    ...(a.password ? { password: a.password } : {}),
    ...(a["godown-name"]
      ? { godown: { name: a["godown-name"], code: a["godown-code"]!.toUpperCase() } }
      : {}),
  };
  const plan = await planOwner(db, input);
  console.log(`Target:    ${target(db.databaseName)}`);
  console.log(`Owner:     ${plan.name} · ${plan.phone || a.phone}`);
  console.log(`Business:  ${plan.businessName}`);
  if (input.godown) console.log(`First Gola: ${input.godown.name} [${input.godown.code}]`);
  if (plan.problems.length) {
    console.error("\nCannot create this owner:");
    for (const p of plan.problems) console.error(`  - ${p}`);
    process.exitCode = 1;
    return;
  }
  if (a.apply !== "true") {
    console.log("\nDry run: nothing was written. Add --apply to create this owner.");
    return;
  }
  const r = await createOwner(db, input);
  console.log(`\nCreated business ${r.business._id} and owner ${r.owner._id}.`);
  if (r.godown) console.log(`Created Gola ${r.godown.name} [${r.godown.code}] (${r.godown._id}).`);
  console.log("\nShare with the owner (the password is shown only now):");
  console.log(`  Mobile:   ${r.owner.phone}`);
  console.log(`  Password: ${r.password}${r.generated ? "  (temporary)" : ""}`);
  console.log("At the first login the app asks them to choose their own password.");
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => closeMongo());
