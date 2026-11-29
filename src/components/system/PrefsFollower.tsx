"use client";

import { useEffect } from "react";
import { META, getMeta, setMeta } from "@/client/db/meta";
import { useSessionMeta } from "@/client/hooks";
import { prefsToApply, type PendingPrefs } from "@/domain/userPrefs";
import { useI18n } from "@/i18n/I18nProvider";
import { useTheme } from "./theme";

/**
 * Settings follow the user (D57, spec §11.4): whenever the synced user record changes (first
 * login on a new phone, or a change made on another device), this device shows the stored
 * language, digits and theme, except a setting this device changed and hasn't sent yet (it is
 * newer). Changes made here are recorded by `useUserPrefs` and sent on the next sync.
 *
 * Accounts from before D57 have no change times yet: their language / digits are applied once
 * per value (as before), their theme is left as each device has it, until the user changes a
 * setting once; from then on it follows them everywhere.
 */
export function PrefsFollower() {
  const session = useSessionMeta();
  const { setLang, setDigits } = useI18n();
  const { setTheme } = useTheme();
  const user = session?.user;
  const language = user?.language;
  const digits = user?.digits;
  const theme = user?.theme;
  const at = JSON.stringify(user?.prefsAt ?? {});

  useEffect(() => {
    if (!language || !digits) return;
    let alive = true;
    void (async () => {
      const stored = {
        values: { language, digits, ...(theme ? { theme } : {}) },
        at: JSON.parse(at) as Record<string, string>,
      };
      const pending = (await getMeta<PendingPrefs>(META.prefsPending)) ?? {};
      if (!alive) return;
      const apply = prefsToApply(stored, pending);
      if (apply.language) setLang(apply.language);
      if (apply.digits) setDigits(apply.digits);
      if (apply.theme) setTheme(apply.theme);
      // Legacy accounts (no change times): language / digits once per server value.
      if (!stored.at.language && !pending.language && !pending.digits) {
        const sig = `${language}|${digits}`;
        if ((await getMeta<string>(META.prefsSeen)) === sig || !alive) return;
        await setMeta(META.prefsSeen, sig);
        setLang(language);
        setDigits(digits);
      }
    })();
    return () => {
      alive = false;
    };
  }, [language, digits, theme, at, setLang, setDigits, setTheme]);
  return null;
}
