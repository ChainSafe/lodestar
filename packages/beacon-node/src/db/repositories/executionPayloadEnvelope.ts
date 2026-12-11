import {ChainForkConfig} from "@lodestar/config";
import {Db, Repository} from "@lodestar/db";
import {Root, SignedExecutionPayloadEnvelope, ssz} from "@lodestar/types";
import {getSlotFromExecutionPayloadEnvelopeSerialized} from "../../util/sszBytes.js";
import {Bucket, getBucketNameByValue} from "../buckets.js";

type BlockRoot = Root;

/**
 * Used to store unfinalized `SignedExecutionPayloadEnvelope`
 *
 * Indexed by beacon block root (root of the beacon block that contains the bid)
 */
export class ExecutionPayloadEnvelopeRepository extends Repository<BlockRoot, SignedExecutionPayloadEnvelope> {
  constructor(config: ChainForkConfig, db: Db) {
    const bucket = Bucket.gloas_executionPayloadEnvelope;
    super(config, db, bucket, ssz.gloas.SignedExecutionPayloadEnvelope, getBucketNameByValue(bucket));
  }

  /**
   * Id is the beacon block root (not execution payload hash)
   * This allows correlation with the block that contains the bid
   */
  getId(value: SignedExecutionPayloadEnvelope): BlockRoot {
    return value.message.beaconBlockRoot;
  }

  encodeValue(value: SignedExecutionPayloadEnvelope): Buffer {
    const sszTypes = this.config.getPostGloasForkTypes(value.message.payload.slotNumber);
    return sszTypes.SignedExecutionPayloadEnvelope.serialize(value) as Buffer;
  }

  decodeValue(data: Buffer): SignedExecutionPayloadEnvelope {
    const slot = getSlotFromExecutionPayloadEnvelopeSerialized(data);
    if (slot === null) {
      throw new Error(`Invalid serialized SignedExecutionPayloadEnvelope length=${data.length}`);
    }
    return this.config.getPostGloasForkTypes(slot).SignedExecutionPayloadEnvelope.deserialize(data);
  }
}
