/**
 * Send this device's setting changes to the server (D57), as part of every sync. The server
 * merges them (latest change wins per setting) and answers with the user record as stored; a
 * pending change is removed only once the server has answered for exactly that change (a newer
 * change made meanwhile stays pending). Network / sign-in problems keep everything pending.
 */
import type { User } from "@/domain/schemas";
import type { PendingPrefs } from "@/domain/userPrefs";
import { authedCall } from "../auth/session";
import { db } from "../db/dexie";
import { META, deleteMeta, getMeta, getSession, setMeta, type SessionMeta } from "../db/meta";
import { ApiCallError } from "./transport";

export async function flushPrefs(): Promise<boolean> {
  const pending = (await getMeta<PendingPrefs>(META.prefsPending)) ?? {};
  const changes = Object.entries(pending).map(([key, p]) => ({ key, value: p!.value, at: p!.at }));
  if (changes.length === 0) return false;
  let user: User;
  try {
    ({ user } = await authedCall<{ user: User }>("/api/me/prefs", { body: { changes } }));
  } catch (e) {
    // A change the server can't read (e.g. from an older app) would block forever: drop it.
    if (e instanceof ApiCallError && e.code === "BAD_REQUEST") {
      await deleteMeta(META.prefsPending);
      return false;
    }
    throw e;
  }
  const d = db();
  await d.transaction("rw", d.meta, async () => {
    const now = (await getMeta<PendingPrefs>(META.prefsPending)) ?? {};
    for (const c of changes) {
      const k = c.key as keyof PendingPrefs;
      if (now[k]?.at === c.at) delete now[k];
    }
    if (Object.keys(now).length) await setMeta(META.prefsPending, now);
    else await deleteMeta(META.prefsPending);
    const s = await getSession();
    if (s && s.user._id === user._id) {
      await setMeta(META.session, { ...s, user } satisfies SessionMeta);
    }
  });
  return true;
}
