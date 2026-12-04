/**
 * Operator fallback for a locked-out user (requirement_v2 §2.2):
 *   pnpm admin:reset-password --mobile=98300xxxxx
 * Sets a random temporary password and a NEW recovery code (both printed once), and signs out
 * every session. The user logs in with the temporary password and the app makes them choose
 * their own before anything else (D57). Touches only that one account. Reads `.env` / `.env.local`.
 */
import { existsSync } from "node:fs";
import { normalizePhone } from "@/domain/phone";
import { hashPassword } from "@/server/auth";
import { audit } from "@/server/changelog";
import { closeMongo, cols, getDb } from "@/server/db";
import { temporaryPassword } from "@/server/provision";
import { generateRecoveryCode, hashRecoveryCode } from "@/server/recovery";
import { signOutDevices, updateUserRecord } from "@/server/users";

async function main() {
  for (const f of [".env", ".env.local"]) if (existsSync(f)) process.loadEnvFile(f);
  const arg = process.argv.slice(2).find((a) => a.startsWith("--mobile="));
  const mobile = normalizePhone(arg?.slice("--mobile=".length) ?? "");
  if (!mobile) {
    console.error("Usage: pnpm admin:reset-password --mobile=<10-digit mobile>");
    process.exit(2);
  }
  const db = await getDb();
  const user = await cols(db).users.findOne({ phone: mobile });
  if (!user) {
    console.error(`No user with mobile ${mobile}.`);
    await closeMongo();
    process.exit(1);
  }
  const temp = temporaryPassword();
  const code = generateRecoveryCode();
  const passwordHash = await hashPassword(temp);
  const recoveryCodeHash = await hashRecoveryCode(code);
  await updateUserRecord(db, user._id, () => ({
    set: { passwordHash, recoveryCodeHash, mustChangePassword: true },
  }));
  // Every device is told why it must sign in again (D60).
  await signOutDevices(db, { userId: user._id }, "PASSWORD_CHANGED");
  await cols(db).refreshTokens.deleteMany({ userId: user._id });
  await cols(db).loginAttempts.deleteMany({
    key: { $in: [`phone:${mobile}`, `phone:recover:${mobile}`] },
  });
  await audit(db, undefined, {
    userId: user._id,
    deviceId: "cli",
    entity: "user",
    entityId: user._id,
    action: "password_reset",
    detail: "cli",
  });
  console.log(`Password reset for ${user.name} (${mobile}).`);
  console.log(`Temporary password (shown once): ${temp}`);
  console.log(`New recovery code (shown once):  ${code}`);
  console.log("Every session was signed out. At the next login the app asks for a new password.");
  await closeMongo();
}

main().catch(async (e) => {
  console.error(e instanceof Error ? e.message : e);
  await closeMongo().catch(() => {});
  process.exit(1);
});
