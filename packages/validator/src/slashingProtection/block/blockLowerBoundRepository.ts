import {DbReqOpts, encodeKey} from "@lodestar/db";
import {BLSPubkey, Slot, ssz} from "@lodestar/types";
import {Bucket, getBucketNameByValue} from "../../buckets.js";
import {LodestarValidatorDatabaseController} from "../../types.js";

/**
 * Manages validator db storage of the slot a validator block proposal must be above, set by interchange imports.
 */
export class BlockLowerBoundRepository {
  protected bucket = Bucket.slashingProtectionBlockLowerBound;

  private readonly bucketId = getBucketNameByValue(this.bucket);
  private readonly dbReqOpts: DbReqOpts = {bucketId: this.bucketId};

  constructor(protected db: LodestarValidatorDatabaseController) {}

  async get(pubkey: BLSPubkey): Promise<Slot | null> {
    const minSlot = await this.db.get(this.encodeKey(pubkey), this.dbReqOpts);
    return minSlot && ssz.Slot.deserialize(minSlot);
  }

  async set(pubkey: BLSPubkey, minSlot: Slot): Promise<void> {
    await this.db.put(this.encodeKey(pubkey), ssz.Slot.serialize(minSlot), this.dbReqOpts);
  }

  private encodeKey(pubkey: BLSPubkey): Uint8Array {
    return encodeKey(this.bucket, pubkey);
  }
}
