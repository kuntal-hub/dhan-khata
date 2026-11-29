/**
 * Change the signed-in user's password (online). For an account the operator created or reset
 * (`user.mustChangePassword`, D57) the current password is not asked again. The device's copy of
 * the user is updated from the server's answer at once, so the app opens without waiting for a
 * sync, and a sync starts right away.
 */
import type { User } from "@/domain/schemas";
import { META, getSession, setMeta, type SessionMeta } from "../db/meta";
import { authedCall, emit } from "./session";

export const MIN_PASSWORD_LENGTH = 8;

export async function changePassword(next: string, current?: string): Promise<User> {
  const { user } = await authedCall<{ user: User }>("/api/me/password", {
    body: { next, ...(current ? { current } : {}) },
  });
  const s = await getSession();
  if (s && s.user._id === user._id) {
    await setMeta(META.session, { ...s, user } satisfies SessionMeta);
  }
  emit("signed-in"); // the sync engine starts (it waits while a password change is required)
  return user;
}
