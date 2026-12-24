import {ChainForkConfig} from "@lodestar/config";
import {Db, Repository} from "@lodestar/db";
import {ForkAll, ForkPostIzar} from "@lodestar/params";
import {AttesterSlashing, ValidatorIndex, ssz} from "@lodestar/types";
import {Bucket, getBucketNameByValue} from "../buckets.js";

/** The fixed size part of an Izar indexed attestation: the data between the offsets of the indices and signatures */
const IZAR_INDEXED_ATTESTATION_FIXED_SIZE = 4 + (ssz.phase0.AttestationDataBigint.fixedSize as number) + 4;

/**
 * AttesterSlashing indexed by root
 *
 * Added via gossip or api
 * Removed when included on chain or old
 */
export class AttesterSlashingRepository extends Repository<Uint8Array, AttesterSlashing<ForkAll>> {
  constructor(config: ChainForkConfig, db: Db) {
    const bucket = Bucket.allForks_attesterSlashing;
    /**
     * We are using `ssz.electra.AttesterSlashing` type since it is backward compatible with `ssz.phase0.AttesterSlashing`
     * But this also means the length of `attestingIndices` is not checked/enforced here. Need to make sure length
     * is correct before writing to db.
     */
    const type = ssz.electra.AttesterSlashing;
    super(config, db, bucket, type, getBucketNameByValue(bucket));
  }

  // [Modified in PQ:EIP8558] Izar attestations carry a list of leanXMSS signatures
  encodeValue(value: AttesterSlashing<ForkAll>): Uint8Array {
    return Array.isArray(value.attestation1.signature)
      ? ssz.izar.AttesterSlashing.serialize(value as AttesterSlashing<ForkPostIzar>)
      : ssz.electra.AttesterSlashing.serialize(value as AttesterSlashing);
  }

  decodeValue(data: Uint8Array): AttesterSlashing<ForkAll> {
    // An attestation starts with the offset of its first variable size field, which is the size of its fixed size part
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const attestation1Offset = view.getUint32(0, true);
    return view.getUint32(attestation1Offset, true) === IZAR_INDEXED_ATTESTATION_FIXED_SIZE
      ? ssz.izar.AttesterSlashing.deserialize(data)
      : ssz.electra.AttesterSlashing.deserialize(data);
  }

  async hasAll(attesterIndices: ValidatorIndex[] = []): Promise<boolean> {
    const attesterSlashings = (await this.values()) ?? [];
    const indices = new Set<ValidatorIndex>();
    for (const slashing of attesterSlashings) {
      for (const index of slashing.attestation1.attestingIndices) indices.add(index);
      for (const index of slashing.attestation2.attestingIndices) indices.add(index);
    }
    for (const attesterIndice of attesterIndices) {
      if (!indices.has(attesterIndice)) {
        return false;
      }
    }
    return true;
  }
}
