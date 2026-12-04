/**
 * D60 rules that need no server: the service worker never caches an API (auth) answer, API
 * answers say no-store, and only explicit reasons end a session on the device.
 */
import { describe, expect, it } from "vitest";
import { SessionEndedError, isReauthError, sessionEndReason } from "@/client/auth/session";
import { isNetworkOnly } from "@/client/pwa/swRules";
import { ApiCallError, NetworkError, setAccessToken, accessToken } from "@/client/sync/transport";
import { json } from "@/server/http";

describe("service worker", () => {
  it("sends every /api request to the network", () => {
    for (const p of [
      "/api/auth/refresh",
      "/api/auth/login",
      "/api/auth/logout",
      "/api/sync/push",
    ]) {
      expect(isNetworkOnly(new URL(`https://x.test${p}`), true)).toBe(true);
    }
    expect(isNetworkOnly(new URL("https://x.test/purchase"), true)).toBe(false);
    expect(isNetworkOnly(new URL("https://x.test/apiary"), true)).toBe(false);
  });

  it("API answers are never stored by a cache", () => {
    expect(json({ ok: true }).headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("what ends a session", () => {
  it("only explicit reasons (old servers' words mapped)", () => {
    for (const code of ["SESSION_REVOKED", "PASSWORD_CHANGED", "OWNER_DISABLED", "TOKEN_INVALID"]) {
      expect(sessionEndReason(new ApiCallError(401, code as never))).toBe(code);
    }
    expect(sessionEndReason(new ApiCallError(401, "DEVICE_REVOKED"))).toBe("SESSION_REVOKED");
    expect(sessionEndReason(new ApiCallError(403, "USER_INACTIVE"))).toBe("OWNER_DISABLED");
    expect(sessionEndReason(new ApiCallError(401, "REFRESH_REUSED"))).toBe("TOKEN_INVALID");
    for (const e of [
      new NetworkError(),
      new NetworkError(500),
      new ApiCallError(401, "UNAUTHORIZED"),
      new ApiCallError(401, "TOKEN_EXPIRED"),
      new ApiCallError(429, "RATE_LIMITED"),
      new ApiCallError(403, "FORBIDDEN"),
      new Error("boom"),
    ]) {
      expect(sessionEndReason(e)).toBeNull();
      expect(isReauthError(e)).toBe(false);
    }
    expect(isReauthError(new SessionEndedError("PASSWORD_CHANGED"))).toBe(true);
  });

  it("token expiry is read against the server's clock, not a wrong phone clock", () => {
    // The phone's clock is 2 hours fast: a fresh 15-minute token must still count as valid.
    const fast = Date.now() + 2 * 3_600_000;
    const serverNow = new Date(Date.now()).toISOString();
    const exp = new Date(Date.now() + 15 * 60_000).toISOString();
    const realNow = Date.now;
    Date.now = () => fast;
    try {
      setAccessToken("t", exp, serverNow);
      expect(accessToken().expiresAt - Date.now()).toBeGreaterThan(14 * 60_000);
    } finally {
      Date.now = realNow;
      setAccessToken(null);
    }
  });
});
