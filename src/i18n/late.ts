/**
 * Late Bengali strings (`v2/bnLate.ts`): namespaces only screens off the Home route use, so the
 * start-up dictionary stays within the Home JS budget. Call `registerLateStrings()` at the top
 * level of every module that renders one of their keys (a call, never a bare side-effect import,
 * so the bundler can't drop it); `@/i18n/translateAll` calls it too. Idempotent.
 */
import { bn } from "./bn";
import { bnLate } from "./v2/bnLate";

let done = false;

export function registerLateStrings(): void {
  if (done) return;
  done = true;
  Object.assign(bn, bnLate);
}
