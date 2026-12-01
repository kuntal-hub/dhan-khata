/**
 * Party contact details (farmer, customer / buyer, mill, second party): name, mobile, address.
 * Only those fields change; roles and every other field are kept. Same write path as all
 * masters (`upsertMasterInTx`: permission check, same-Gola check, IndexedDB + outbox in one
 * transaction). Money and books are not touched: documents refer to the party by id.
 */
import type { Party } from "@/domain/schemas";
import { db, writeTables } from "../db/dexie";
import { RepoError, writeContext } from "./context";
import { upsertMasterInTx } from "./masters";
import { emitLocalWrite } from "./notify";

export interface PartyDetailsInput {
  name: string;
  /** Normalised 10-digit mobile; empty / undefined removes it. */
  phone?: string;
  /** Empty / undefined removes it. */
  address?: string;
}

export async function updatePartyDetails(
  godownId: string,
  partyId: string,
  input: PartyDetailsInput,
): Promise<Party> {
  const name = input.name.trim();
  if (!name) throw new RepoError("VALIDATION_FAILED", "name");
  const phone = input.phone?.trim() || undefined;
  const address = input.address?.trim() || undefined;
  const d = db();
  const out = await d.transaction("rw", writeTables(d), async () => {
    const ctx = await writeContext(godownId);
    const existing = await d.parties.get(partyId);
    if (!existing || existing.status !== "active") throw new RepoError("NOT_FOUND", partyId);
    if (existing.godownId !== godownId) throw new RepoError("GODOWN_IMMUTABLE");
    const {
      serverSeq: _seq,
      searchKey: _key,
      phone: _phone,
      address: _address,
      ...rest
    } = existing as Party & { serverSeq?: number };
    return upsertMasterInTx(ctx, "party", {
      ...rest,
      name,
      ...(phone ? { phone } : {}),
      ...(address ? { address } : {}),
    } as never);
  });
  emitLocalWrite();
  return out;
}
