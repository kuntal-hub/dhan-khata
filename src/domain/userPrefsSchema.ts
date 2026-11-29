/**
 * Wire schema of a synced-setting change (D57), for the server route. Kept apart from
 * `userPrefs.ts` so the start-up path never loads zod.
 */
import { z } from "zod";
import { PREF_KEYS, isValidPrefValue, type PrefChange } from "./userPrefs";

export const PrefChangeSchema: z.ZodType<PrefChange> = z
  .strictObject({
    key: z.enum(PREF_KEYS),
    value: z.string().max(20),
    at: z.iso.datetime({ offset: true }),
  })
  .refine((c) => isValidPrefValue(c.key, c.value), { path: ["value"] });
