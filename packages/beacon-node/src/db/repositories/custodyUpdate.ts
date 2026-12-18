import {ContainerType, ValueOf} from "@chainsafe/ssz";
import {Db, encodeKey} from "@lodestar/db";
import {ssz} from "@lodestar/types";
import {Bucket, getBucketNameByValue} from "../buckets.js";

const CustodyUpdate = new ContainerType({nodeId: ssz.Bytes32, custodyGroupCount: ssz.UintNum64, slot: ssz.Slot});
export type CustodyUpdate = ValueOf<typeof CustodyUpdate>;

export class CustodyUpdateRepository {
  private readonly key = encodeKey(Bucket.custodyUpdate, 0);
  private readonly opts = {bucketId: getBucketNameByValue(Bucket.custodyUpdate)};

  constructor(private readonly db: Db) {}

  async get(): Promise<CustodyUpdate | null> {
    const bytes = await this.db.get(this.key, this.opts);
    return bytes === null ? null : CustodyUpdate.deserialize(bytes);
  }

  async set(value: CustodyUpdate): Promise<void> {
    await this.db.put(this.key, CustodyUpdate.serialize(value), this.opts);
  }
}
