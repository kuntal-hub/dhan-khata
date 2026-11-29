/**
 * Settings that follow the user (D57, `domain/userPrefs`): a change the user makes is shown at
 * once and kept in the meta table with the time it was made, then sent on the next sync
 * (`sync/prefs.flushPrefs`). Works offline; nothing is lost if the app closes before syncing.
 * Light module (meta table + write notification only): screens import it, not the sync code.
 */
import type { PendingPrefs, PrefKey } from "@/domain/userPrefs";
import { db } from "./db/dexie";
import { META, getMeta, getSession, setMeta } from "./db/meta";
import { emitLocalWrite } from "./repo/notify";

/** Remember a setting the user changed on this device, to send it to their other devices. */
export async function recordPrefChange(key: PrefKey, value: string): Promise<void> {
  // Signed out (login screen): the choice is for this device only.
  if (!(await getSession())) return;
  const d = db();
  await d.transaction("rw", d.meta, async () => {
    const pending = (await getMeta<PendingPrefs>(META.prefsPending)) ?? {};
    pending[key] = { value, at: new Date().toISOString() };
    await setMeta(META.prefsPending, pending);
  });
  emitLocalWrite(); // the sync engine sends it shortly (same trigger as any local write)
}
