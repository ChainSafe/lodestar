import {ChainForkConfig} from "@lodestar/config";
import {Db, Repository} from "@lodestar/db";
import {isForkPostGloas} from "@lodestar/params";
import {Root, SignedExecutionPayloadEnvelope, ssz, sszTypesFor} from "@lodestar/types";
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
    const fork = this.config.getForkName(value.message.payload.slotNumber);
    const sszType = isForkPostGloas(fork)
      ? sszTypesFor(fork).SignedExecutionPayloadEnvelope
      : ssz.gloas.SignedExecutionPayloadEnvelope;
    return sszType.serialize(value) as Buffer;
  }

  decodeValue(data: Buffer): SignedExecutionPayloadEnvelope {
    const slot = getSlotFromExecutionPayloadEnvelopeSerialized(data);
    if (slot === null) {
      throw new Error(`Invalid serialized SignedExecutionPayloadEnvelope length=${data.length}`);
    }
    const fork = this.config.getForkName(slot);
    const sszType = isForkPostGloas(fork)
      ? sszTypesFor(fork).SignedExecutionPayloadEnvelope
      : ssz.gloas.SignedExecutionPayloadEnvelope;
    return sszType.deserialize(data);
  }
}
