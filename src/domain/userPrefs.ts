/**
 * Settings that follow the USER across devices (D57): stored on the user record on the server,
 * merged per setting by "the latest change wins". A change made offline is kept on the device
 * (with the time it was made) and sent on the next sync; a device never overwrites a newer
 * change made on another device.
 *
 * Device-only by design (not here): the PIN (a 4–6 digit secret must never leave the device),
 * push notifications (per browser), the selected Gola and the sidebar collapse (screen state).
 */
// No zod here: this module is on the start-up path (`PrefsFollower`); the wire schema lives in
// `userPrefsSchema.ts` (server + sync only).

export const PREF_KEYS = ["language", "digits", "theme"] as const;
export type PrefKey = (typeof PREF_KEYS)[number];

export interface PrefValues {
  language: "bn" | "en";
  digits: "bn" | "en";
  theme: "light" | "dark";
}

export const PREF_VALUES: { readonly [K in PrefKey]: readonly PrefValues[K][] } = {
  language: ["bn", "en"],
  digits: ["bn", "en"],
  theme: ["light", "dark"],
};

export function isPrefKey(k: string): k is PrefKey {
  return (PREF_KEYS as readonly string[]).includes(k);
}

export function isValidPrefValue<K extends PrefKey>(
  key: K,
  value: unknown,
): value is PrefValues[K] {
  return (PREF_VALUES[key] as readonly unknown[]).includes(value);
}

/** One change as a device sends it: the setting, its new value and WHEN the user made it. */
export interface PrefChange {
  key: PrefKey;
  value: string;
  at: string;
}
/** The stored side: current values (any subset) and when each was last changed. */
export interface StoredPrefs {
  values: Partial<PrefValues>;
  at: Partial<Record<PrefKey, string>>;
}

/**
 * Merge device changes into the stored settings. Per setting, a change wins only if it is
 * strictly newer than the stored one (a tie keeps the stored value, so the result never depends
 * on arrival order). A device clock running ahead can't win forever: times later than the
 * server's clock count as the server's clock.
 */
export function mergePrefChanges(
  stored: StoredPrefs,
  changes: readonly PrefChange[],
  serverNowIso: string,
): StoredPrefs & { changed: PrefKey[] } {
  const values: Partial<PrefValues> = { ...stored.values };
  const at: Partial<Record<PrefKey, string>> = { ...stored.at };
  const changed = new Set<PrefKey>();
  const nowMs = Date.parse(serverNowIso);
  for (const c of changes) {
    if (!isValidPrefValue(c.key, c.value)) continue;
    const ms = Math.min(Date.parse(c.at), nowMs);
    if (!Number.isFinite(ms)) continue;
    const prev = at[c.key];
    if (prev !== undefined && ms <= Date.parse(prev)) continue;
    (values as Record<PrefKey, string>)[c.key] = c.value;
    at[c.key] = new Date(ms).toISOString();
    changed.add(c.key);
  }
  return { values, at, changed: [...changed] };
}

/** A device's not-yet-sent changes, kept in its meta table until the server answers. */
export type PendingPrefs = Partial<Record<PrefKey, { value: string; at: string }>>;

/**
 * Which stored settings a device should show. A setting with a pending local change keeps the
 * local value (it is newer and on its way). A setting the user never changed through the synced
 * settings (no time stored: accounts from before D57) is left as the device has it.
 */
export function prefsToApply(stored: StoredPrefs, pending: PendingPrefs): Partial<PrefValues> {
  const out: Partial<PrefValues> = {};
  for (const k of PREF_KEYS) {
    if (pending[k] || !stored.at[k]) continue;
    const v = stored.values[k];
    if (v !== undefined) (out as Record<PrefKey, string>)[k] = v;
  }
  return out;
}
