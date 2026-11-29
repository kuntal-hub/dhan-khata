"use client";

import { useCallback, useMemo } from "react";
import { recordPrefChange } from "@/client/prefs";
import type { DigitStyle } from "@/domain/digits";
import { useI18n } from "@/i18n/I18nProvider";
import type { Lang } from "@/i18n/translate";
import { useTheme, type Theme } from "./theme";

/**
 * Change a setting AS THE USER (D57): shown at once on this device and sent to the user's other
 * devices on the next sync. Screens use these, never the raw `setLang` / `setTheme` (those only
 * change this device, e.g. on the sign-in screen or when applying the synced value).
 */
export function useUserPrefs() {
  const { setLang, setDigits } = useI18n();
  const { setTheme } = useTheme();
  const changeLanguage = useCallback(
    (l: Lang) => {
      setLang(l);
      void recordPrefChange("language", l);
    },
    [setLang],
  );
  const changeDigits = useCallback(
    (d: DigitStyle) => {
      setDigits(d);
      void recordPrefChange("digits", d);
    },
    [setDigits],
  );
  const changeTheme = useCallback(
    (th: Theme) => {
      setTheme(th);
      void recordPrefChange("theme", th);
    },
    [setTheme],
  );
  return useMemo(
    () => ({ changeLanguage, changeDigits, changeTheme }),
    [changeLanguage, changeDigits, changeTheme],
  );
}
