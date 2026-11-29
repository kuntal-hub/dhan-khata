/**
 * D57: owners are created only by the operator's script. No API route, route module or screen may
 * create a business or an owner, and the old sign-up endpoints and screen must not come back.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

const CREATORS = /\b(createBusinessWithOwner|createOwner)\b|server\/(provision|business)["']/;

describe("no public way to create an owner", () => {
  it("the sign-up endpoints and screen are gone", () => {
    for (const p of [
      "src/app/api/auth/register",
      "src/app/api/auth/status",
      "src/app/(auth)/register",
    ]) {
      expect(existsSync(p), p).toBe(false);
    }
  });

  it("no route, route module, screen or client code can reach the owner creators", () => {
    const reachable = [...files("src/app"), ...files("src/server/routes"), ...files("src/client")]
      .filter((f) => /\.(ts|tsx)$/.test(f))
      .filter((f) => CREATORS.test(readFileSync(f, "utf8")));
    expect(reachable).toEqual([]);
  });
});
