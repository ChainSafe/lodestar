import {ChainForkConfig} from "@lodestar/config";
import {Db, DbBatch, KeyValue, Repository} from "@lodestar/db";
import {Slot} from "@lodestar/types";
import {bytesToInt} from "@lodestar/utils";
import {Bucket, getBucketNameByValue} from "../buckets.js";
import {BlobSidecarsWrapper, blobSidecarsWrapperSsz} from "./blobSidecars.js";

/**
 * blobSidecarsWrapper by slot
 *
 * Used to store finalized BlobSidecars
 */
export class BlobSidecarsArchiveRepository extends Repository<Slot, BlobSidecarsWrapper> {
  constructor(config: ChainForkConfig, db: Db) {
    const bucket = Bucket.deneb_blobSidecarsArchive;
    super(config, db, bucket, blobSidecarsWrapperSsz, getBucketNameByValue(bucket));
  }

  // Handle key as slot

  getId(value: BlobSidecarsWrapper): Slot {
    return value.slot;
  }

  decodeKey(data: Uint8Array): number {
    return bytesToInt(super.decodeKey(data) as unknown as Uint8Array, "be");
  }

  /** Archive entries and delete the hot keys (pre-encoded) in one atomic batch */
  async batchArchiveAndDeleteHot(entries: KeyValue<Slot, Uint8Array>[], hotKeys: Uint8Array[]): Promise<void> {
    const batch: DbBatch<Uint8Array, Uint8Array> = [];
    for (const {key, value} of entries) batch.push({type: "put", key: this.encodeKey(key), value});
    for (const key of hotKeys) batch.push({type: "del", key});
    await this.db.batch(batch, this.dbReqOpts);
  }
}
