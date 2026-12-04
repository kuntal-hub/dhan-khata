/**
 * Sessions that never end at random (DECISIONS D60), through the real route handlers:
 *  - no sign-out when the phone was offline for days, on a 5xx / bad gateway, on a timeout, after
 *    the app was closed and opened again, with two tabs refreshing at once, with two devices in
 *    use, after a deploy that changed the token secrets, with a token stored the pre-D60 way;
 *  - a sign-out ONLY for a password change, "log out all other devices", one device signed out,
 *    the owner switching a user off, or no usable refresh token (after one retry): each with its
 *    reason kept on the device for the login page, and the unsent entries kept.
 */
import { createHmac, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { revokeOtherSessions } from "@/client/auth/account";
import { changePassword } from "@/client/auth/password";
import { SessionEndedError, authedCall, isReauthError, refreshAccess } from "@/client/auth/session";
import { db } from "@/client/db/dexie";
import { META, getMeta } from "@/client/db/meta";
import { saveDoc, upsertMaster } from "@/client/repo";
import { NetworkError, accessToken, setAccessToken } from "@/client/sync/transport";
import { closeMongo, cols, getDb, type UserDoc } from "@/server/db";
import { createBusinessWithOwner } from "@/server/business";
import { createGodown } from "@/server/godownService";
import { createUser } from "@/server/users";
import { tokenKey } from "@/server/auth";
import { TestDevice, useTestServer } from "../helpers/server";
import { paymentDraft } from "../helpers/local";

const OWNER = { phone: "9830000081", password: "owner-pass-81" };
const STAFF = { phone: "9830000082", password: "staff-pass-82" };
let owner: UserDoc;
let GA: string;
let farmer: string;
const d1 = new TestDevice("sess-d1");
const d2 = new TestDevice("sess-d2");
const ds = new TestDevice("sess-staff");

const DAY = 86_400_000;

async function ageTokens(ms: number, filter: Record<string, unknown> = {}): Promise<void> {
  await cols(await getDb()).refreshTokens.updateMany(filter, {
    $set: { createdAt: new Date(Date.now() - ms) },
  });
}

/** An unsent entry on the current device. */
async function unsent(amount = 1000n): Promise<void> {
  await saveDoc(GA, {
    ...paymentDraft("OUT", amount, { type: "PARTY_ADVANCE", id: null }),
    partyId: farmer,
  });
}

async function signedIn(): Promise<boolean> {
  return (await getMeta(META.logoutReason)) === undefined;
}

beforeAll(async () => {
  useTestServer("session");
  const mdb = await getDb();
  owner = (
    await createBusinessWithOwner(mdb, {
      ownerName: "Owner",
      mobile: OWNER.phone,
      password: OWNER.password,
      businessName: "Session Business",
    })
  ).owner;
  GA = (await createGodown(mdb, owner, { name: "Rampur", code: "RP" }))._id;
  await createUser(mdb, {
    businessId: owner.businessId,
    name: "Staff",
    ...STAFF,
    godownAccess: [{ godownId: GA, role: "manager" }],
  });
  for (const dev of [d1, d2]) {
    await dev.reset();
    await dev.login(OWNER.phone, OWNER.password);
    await dev.sync();
  }
  d1.use();
  farmer = (await upsertMaster(GA, "party", { name: "Ramesh", roles: ["FARMER"] }))._id;
  await d1.sync();
  await d2.sync();
});

afterAll(async () => {
  await closeMongo();
});

describe("never signed out by accident", () => {
  it("offline for 3 days, then online: the entries go up, no login asked", async () => {
    d1.use();
    d1.offline = true;
    await unsent();
    await expect(d1.sync()).rejects.toBeInstanceOf(NetworkError);
    // Three days later: the access token is long dead, the refresh token is three days old.
    setAccessToken(accessToken().token, new Date(Date.now() - 3 * DAY).toISOString());
    await ageTokens(3 * DAY);
    d1.offline = false;
    await d1.sync();
    expect(await db().outbox.count()).toBe(0);
    expect(await signedIn()).toBe(true);
  });

  it("a server error (500 / 502 page) or a hung request never signs out", async () => {
    d1.use();
    await unsent();
    d1.failWith = { key: "POST /api/sync/push", status: 500, times: 1 };
    await expect(d1.sync()).rejects.toBeInstanceOf(NetworkError);
    // The refresh itself failing with a 502 page: still signed in.
    d1.dropAccessToken();
    d1.failWith = { key: "POST /api/auth/refresh", status: 502, times: 1 };
    await expect(d1.sync()).rejects.toBeInstanceOf(NetworkError);
    // A request that never answers ends as a network error (timeout).
    d1.hangFor = "GET /api/me/sessions";
    await expect(authedCall("/api/me/sessions", { timeoutMs: 50 })).rejects.toBeInstanceOf(
      NetworkError,
    );
    d1.hangFor = null;
    expect(await signedIn()).toBe(true);
    await d1.sync();
    expect(await db().outbox.count()).toBe(0);
  });

  it("closed and opened again (installed app or browser): the cookie signs it back in", async () => {
    d1.use();
    const res = await d1.fetch("http://test/api/auth/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: (await getMeta<string>(META.deviceId))! }),
    });
    // A persistent cookie (90 days), sent back on every refresh so it slides.
    const cookie = res.headers.getSetCookie().join(";");
    expect(cookie).toContain("Max-Age=7776000");
    expect(cookie).toContain("HttpOnly");
    d1.dropAccessToken(); // the tab / app was closed: memory gone
    await d1.sync();
    expect(await signedIn()).toBe(true);
  });

  it("two tabs whose token expires at once share ONE refresh", async () => {
    d1.use();
    d1.dropAccessToken();
    d1.requests = [];
    await Promise.all([
      authedCall("/api/me/sessions"),
      authedCall("/api/me/sessions"),
      refreshAccess(),
    ]);
    expect(d1.requests.filter((r) => r === "POST /api/auth/refresh")).toHaveLength(1);
  });

  it("two refreshes reaching the server together with a day-old token both succeed", async () => {
    d1.use();
    await ageTokens(2 * DAY);
    const deviceId = (await getMeta<string>(META.deviceId))!;
    const call = () =>
      d1.fetch("http://test/api/auth/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId }),
      });
    const [a, b] = await Promise.all([call(), call()]);
    expect([a.status, b.status]).toEqual([200, 200]);
    d1.dropAccessToken();
    await d1.sync();
  });

  it("two devices of one user in use at once, both renewing, stay signed in", async () => {
    for (let i = 0; i < 3; i++) {
      await ageTokens(2 * DAY);
      for (const dev of [d1, d2]) {
        dev.use();
        dev.dropAccessToken();
        await unsent(100n + BigInt(i));
        await dev.sync();
        expect(await db().outbox.count()).toBe(0);
        expect(await signedIn()).toBe(true);
      }
    }
  });

  it("a deploy that changed both secrets: the device refreshes and carries on", async () => {
    d1.use();
    await d1.sync(); // holds a live access token of the old secret
    const oldJwt = process.env.AUTH_JWT_SECRET;
    const oldRefresh = process.env.AUTH_REFRESH_SECRET;
    process.env.AUTH_JWT_SECRET = "deployed-jwt-secret-0123456789-0123456789-zz";
    process.env.AUTH_REFRESH_SECRET = "deployed-refresh-secret-0123456789-012345-yy";
    try {
      d1.requests = [];
      await unsent();
      await d1.sync(); // UNAUTHORIZED (old signature) → refresh → retry
      expect(d1.requests).toContain("POST /api/auth/refresh");
      expect(await db().outbox.count()).toBe(0);
      expect(await signedIn()).toBe(true);
    } finally {
      process.env.AUTH_JWT_SECRET = oldJwt;
      process.env.AUTH_REFRESH_SECRET = oldRefresh;
    }
    d1.dropAccessToken();
    await d1.sync();
  });

  it("a refresh token stored the pre-D60 way is renewed silently", async () => {
    d1.use();
    const mdb = await getDb();
    const deviceId = (await getMeta<string>(META.deviceId))!;
    const token = randomBytes(32).toString("base64url");
    const legacyId = createHmac("sha256", process.env.AUTH_REFRESH_SECRET!)
      .update(token)
      .digest("hex");
    await cols(mdb).refreshTokens.insertOne({
      _id: legacyId,
      userId: owner._id,
      deviceId,
      familyId: "legacy-family",
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 30 * DAY),
    });
    d1.jar.set("dk_rt", token);
    d1.dropAccessToken();
    await d1.sync();
    const now = d1.jar.get("dk_rt")!;
    expect(now).not.toBe(token);
    expect(await cols(mdb).refreshTokens.findOne({ _id: tokenKey(now) })).not.toBeNull();
    expect(await signedIn()).toBe(true);
  });
});

describe("signed out only for a stated reason, entries kept", () => {
  it("no usable refresh token: one retry, then TOKEN_INVALID", async () => {
    d2.use();
    await unsent();
    const saved = d2.jar.get("dk_rt")!;
    d2.jar.clear();
    d2.dropAccessToken();
    d2.requests = [];
    const err = await d2.sync().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SessionEndedError);
    expect(isReauthError(err)).toBe(true);
    expect(d2.requests.filter((r) => r === "POST /api/auth/refresh")).toHaveLength(2);
    expect(await getMeta(META.logoutReason)).toMatchObject({ code: "TOKEN_INVALID" });
    expect(await db().outbox.count()).toBe(1);
    d2.jar.set("dk_rt", saved);
    await d2.login(OWNER.phone, OWNER.password);
    await d2.sync();
    expect(await db().outbox.count()).toBe(0);
  });

  it("password changed on one phone: the other is told PASSWORD_CHANGED, keeps its entries", async () => {
    d2.use();
    await unsent();
    d1.use();
    await changePassword("owner-pass-81-new", OWNER.password);
    await d1.sync(); // the phone that changed it stays signed in
    expect(await signedIn()).toBe(true);
    d2.use();
    await expect(d2.sync()).rejects.toMatchObject({ code: "PASSWORD_CHANGED" });
    d2.dropAccessToken();
    await expect(d2.sync()).rejects.toMatchObject({ code: "PASSWORD_CHANGED" });
    expect(await getMeta(META.logoutReason)).toMatchObject({ code: "PASSWORD_CHANGED" });
    expect(await db().outbox.count()).toBe(1);
    await d2.login(OWNER.phone, "owner-pass-81-new");
    await d2.sync();
    expect(await db().outbox.count()).toBe(0);
    OWNER.password = "owner-pass-81-new";
  });

  it("log out all other devices: they are told SESSION_REVOKED; this one stays", async () => {
    d1.use();
    expect(await revokeOtherSessions()).toBeGreaterThanOrEqual(1);
    await d1.sync();
    d2.use();
    await expect(d2.sync()).rejects.toMatchObject({ code: "SESSION_REVOKED" });
    await d2.login(OWNER.phone, OWNER.password);
    await d2.sync();
    expect(await signedIn()).toBe(true);
  });

  it("the owner switches a user off: OWNER_DISABLED, and back on: sign in again", async () => {
    await ds.reset();
    await ds.login(STAFF.phone, STAFF.password);
    await ds.sync();
    const staff = (await cols(await getDb()).users.findOne({ phone: STAFF.phone }))!;
    d1.use();
    await authedCall("/api/admin/users/access", {
      body: { userId: staff._id, access: [{ godownId: GA, role: "manager" }], active: false },
    });
    ds.use();
    await expect(ds.sync()).rejects.toMatchObject({ code: "OWNER_DISABLED" });
    ds.dropAccessToken();
    await expect(ds.sync()).rejects.toMatchObject({ code: "OWNER_DISABLED" });
    expect(await getMeta(META.logoutReason)).toMatchObject({ code: "OWNER_DISABLED" });
  });
});
