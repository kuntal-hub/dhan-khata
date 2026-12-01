/**
 * Editing a party's contact details (farmer / customer account pages): name, mobile and address
 * change; roles, other fields and the books stay as they are; Gola isolation holds.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/client/db/dexie";
import { partyLedger } from "@/client/queries/purchases";
import {
  RepoError,
  saveBillWithInitialPayment,
  updatePartyDetails,
  upsertMaster,
} from "@/client/repo";
import { RS, TODAY, purchaseDraft, setupDevice, type LocalGodown } from "../helpers/local";

let A: LocalGodown;
const GA = "GA";
const GB = "GB";

beforeEach(async () => {
  const gs = await setupDevice("repo-party-details", {
    godowns: [
      { id: GA, code: "PA" },
      { id: GB, code: "PB" },
    ],
  });
  A = gs[GA]!;
});

describe("updatePartyDetails", () => {
  it("changes name, mobile and address, keeps roles and other fields, queues one op", async () => {
    const p = await upsertMaster(GA, "party", {
      name: "Rahim",
      roles: ["CUSTOMER", "FARMER"],
      phone: "9876543210",
      village: "Kalna",
    });
    const before = await db().outbox.count();
    const next = await updatePartyDetails(GA, p._id, {
      name: "  Rahim Sk  ",
      phone: "9123456780",
      address: "Bardhaman",
    });
    expect(next.name).toBe("Rahim Sk");
    expect(next.phone).toBe("9123456780");
    expect(next.address).toBe("Bardhaman");
    expect(next.roles).toEqual(["CUSTOMER", "FARMER"]);
    expect(next.village).toBe("Kalna");
    expect(next.rev).toBe(p.rev + 1);
    expect(next.searchKey).not.toBe(p.searchKey);
    expect(next.searchKey).toContain("9123456780");
    expect(await db().parties.get(p._id)).toEqual(next);
    expect(await db().outbox.count()).toBe(before + 1);
  });

  it("removes the mobile and address when cleared", async () => {
    const p = await upsertMaster(GA, "party", {
      name: "Karim",
      roles: ["CUSTOMER"],
      phone: "9876543210",
      address: "Old road",
    });
    const next = await updatePartyDetails(GA, p._id, { name: "Karim", address: "  " });
    expect(next.phone).toBeUndefined();
    expect(next.address).toBeUndefined();
  });

  it("leaves the books unchanged", async () => {
    const f = await upsertMaster(GA, "party", { name: "Farmer", roles: ["FARMER"] });
    await saveBillWithInitialPayment(
      GA,
      purchaseDraft(f._id, A.variety.SWARNA!, 100_000n, 2500n * RS, TODAY),
      null,
    );
    const ledger = await partyLedger(GA, f._id);
    await updatePartyDetails(GA, f._id, { name: "Farmer renamed", phone: "9123456780" });
    expect(await partyLedger(GA, f._id)).toEqual(ledger);
  });

  it("refuses an empty name and another Gola's party", async () => {
    const p = await upsertMaster(GA, "party", { name: "X", roles: ["CUSTOMER"] });
    await expect(updatePartyDetails(GA, p._id, { name: " " })).rejects.toBeInstanceOf(RepoError);
    await expect(updatePartyDetails(GB, p._id, { name: "Y" })).rejects.toMatchObject({
      code: "GODOWN_IMMUTABLE",
    });
    expect((await db().parties.get(p._id))?.name).toBe("X");
  });
});
