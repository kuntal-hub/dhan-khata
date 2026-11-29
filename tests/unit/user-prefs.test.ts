/** Synced user settings (D57): per-setting "latest change wins" merge and what a device shows. */
import { describe, expect, it } from "vitest";
import { PrefChangeSchema } from "@/domain/userPrefsSchema";
import {
  isValidPrefValue,
  mergePrefChanges,
  prefsToApply,
  type StoredPrefs,
} from "@/domain/userPrefs";

const NOW = "2026-11-29T10:00:00.000Z";
const base: StoredPrefs = {
  values: { language: "bn", digits: "bn", theme: "light" },
  at: { language: "2026-11-29T08:00:00.000Z", digits: "2026-11-29T08:00:00.000Z" },
};

describe("mergePrefChanges", () => {
  it("a newer change wins, an older one is dropped, per setting", () => {
    const r = mergePrefChanges(
      base,
      [
        { key: "language", value: "en", at: "2026-11-29T09:00:00.000Z" },
        { key: "digits", value: "en", at: "2026-11-29T07:00:00.000Z" },
      ],
      NOW,
    );
    expect(r.values).toMatchObject({ language: "en", digits: "bn" });
    expect(r.changed).toEqual(["language"]);
    expect(r.at.language).toBe("2026-11-29T09:00:00.000Z");
    expect(r.at.digits).toBe("2026-11-29T08:00:00.000Z");
  });

  it("a setting never changed through sync takes the first change; a tie keeps the stored one", () => {
    const r = mergePrefChanges(
      base,
      [
        { key: "theme", value: "dark", at: "2026-11-29T01:00:00.000Z" },
        { key: "language", value: "en", at: "2026-11-29T08:00:00.000Z" },
      ],
      NOW,
    );
    expect(r.values).toMatchObject({ theme: "dark", language: "bn" });
    expect(r.changed).toEqual(["theme"]);
  });

  it("the result doesn't depend on the order devices arrive in", () => {
    const x = { key: "theme" as const, value: "dark", at: "2026-11-29T09:00:00.000Z" };
    const y = { key: "theme" as const, value: "light", at: "2026-11-29T09:30:00.000Z" };
    const one = mergePrefChanges(mergePrefChanges(base, [x], NOW), [y], NOW);
    const two = mergePrefChanges(mergePrefChanges(base, [y], NOW), [x], NOW);
    expect(one.values.theme).toBe("light");
    expect(two.values.theme).toBe("light");
  });

  it("a device clock running ahead counts as the server's clock (it can't win forever)", () => {
    const r = mergePrefChanges(
      base,
      [{ key: "language", value: "en", at: "2027-01-01T00:00:00.000Z" }],
      NOW,
    );
    expect(r.at.language).toBe(NOW);
    const later = mergePrefChanges(
      r,
      [{ key: "language", value: "bn", at: "2026-11-29T10:00:01.000Z" }],
      "2026-11-29T10:05:00.000Z",
    );
    expect(later.values.language).toBe("bn");
  });

  it("invalid values are ignored; the wire schema refuses them", () => {
    const r = mergePrefChanges(
      base,
      [{ key: "theme", value: "purple", at: "2026-11-29T09:00:00.000Z" }],
      NOW,
    );
    expect(r.changed).toEqual([]);
    expect(isValidPrefValue("theme", "purple")).toBe(false);
    expect(PrefChangeSchema.safeParse({ key: "theme", value: "purple", at: NOW }).success).toBe(
      false,
    );
    expect(PrefChangeSchema.safeParse({ key: "pin", value: "1234", at: NOW }).success).toBe(false);
    expect(PrefChangeSchema.safeParse({ key: "digits", value: "en", at: NOW }).success).toBe(true);
  });
});

describe("prefsToApply", () => {
  it("shows the stored settings, except ones changed here and not sent yet, and legacy ones", () => {
    const stored: StoredPrefs = {
      values: { language: "en", digits: "en", theme: "dark" },
      at: { language: NOW, theme: NOW },
    };
    expect(prefsToApply(stored, {})).toEqual({ language: "en", theme: "dark" });
    expect(prefsToApply(stored, { theme: { value: "light", at: NOW } })).toEqual({
      language: "en",
    });
  });
});
