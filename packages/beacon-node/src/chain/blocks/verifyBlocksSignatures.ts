import {BeaconConfig} from "@lodestar/config";
import {ForkAll, ForkPostIzar, ForkSeq} from "@lodestar/params";
import {
  EpochShuffling,
  IBeaconStateView,
  SyncCommitteeCacheEmpty,
  getBlockSignatureSets,
  isStatePostAltair,
} from "@lodestar/state-transition";
import {IndexedAttestation, SignedBeaconBlock} from "@lodestar/types";
import {Logger} from "@lodestar/utils";
import {Metrics} from "../../metrics/metrics.js";
import {nextEventLoop} from "../../util/eventLoop.js";
import {IBlsVerifier} from "../bls/index.js";
import {BlockError, BlockErrorCode} from "../errors/blockError.js";
import {
  IPqVerifier,
  XmssProofSet,
  XmssPubkeyGetter,
  getBlockAttestationsProofSet,
  getIndexedAttestationProofSet,
} from "../pq/index.js";
import {ImportBlockOpts} from "./types.js";

/**
 * Verifies 1 or more block's signatures from a group of blocks in the same epoch.
 * getBlockSignatureSets() guarantees to return the correct signingRoots as long as all blocks belong in the same
 * epoch as `preState0`. Otherwise the shufflings won't be correct.
 *
 * Since all data is known in advance all signatures are verified at once in parallel.
 */
export async function verifyBlocksSignatures(
  config: BeaconConfig,
  bls: IBlsVerifier,
  pq: {verifier: IPqVerifier; getXmssPubkey: XmssPubkeyGetter},
  logger: Logger,
  metrics: Metrics | null,
  preState0: IBeaconStateView,
  blocks: SignedBeaconBlock<ForkAll>[],
  indexedAttestationsByBlock: IndexedAttestation<ForkAll>[][],
  attestationShufflingsByBlock: EpochShuffling[][],
  opts: ImportBlockOpts
): Promise<{verifySignaturesTime: number}> {
  // [Modified in PQ:EIP8530] Izar signatures are leanXMSS, which the native state transition verifies. The proofs
  // of the attestations and attester slashings of a block are leanVM proofs, verified here.
  // TODO pq-devnet-5: if the native process_stark verifies the proof once leanVM is linked there, drop this
  if (blocks.length > 0 && config.getForkSeq(blocks[0].message.slot) >= ForkSeq.izar) {
    if (!opts.validSignatures) {
      const isValid = await Promise.all(
        blocks.map((block, i) =>
          verifyIzarBlockProofs(
            config,
            pq,
            block as SignedBeaconBlock<ForkPostIzar>,
            indexedAttestationsByBlock[i] as IndexedAttestation<ForkPostIzar>[]
          ).catch(() => false)
        )
      );
      const invalidIndex = isValid.indexOf(false);
      if (invalidIndex >= 0) {
        throw new BlockError(blocks[invalidIndex], {code: BlockErrorCode.INVALID_SIGNATURE, state: preState0});
      }
    }
    return {verifySignaturesTime: Date.now()};
  }

  const isValidPromises: Promise<boolean>[] = [];
  const recvToValLatency = Date.now() / 1000 - (opts.seenTimestampSec ?? Date.now() / 1000);
  const currentSyncCommitteeIndexed = isStatePostAltair(preState0)
    ? preState0.currentSyncCommitteeIndexed
    : new SyncCommitteeCacheEmpty();

  // Runs concurrently with the state transition. Signature sets are built from preState0, which
  // verifyBlocksInEpoch() guarantees is in the same epoch as every block, so the proposer and attester shufflings
  // and the sync committee are the ones the blocks were signed under.
  for (const [i, block] of blocks.entries()) {
    // Use [i] to make clear that the index has to be correct to blame the right block below on BlockError()
    isValidPromises[i] = opts.validSignatures
      ? // Skip all signature verification
        Promise.resolve(true)
      : //
        // Verify signatures per block to track which block is invalid
        bls.verifySignatureSets(
          getBlockSignatureSets(
            config,
            currentSyncCommitteeIndexed,
            preState0,
            block as SignedBeaconBlock,
            indexedAttestationsByBlock[i] as IndexedAttestation[],
            {
              skipProposerSignature: opts.validProposerSignature,
              attestationShufflings: attestationShufflingsByBlock[i],
            }
          ),
          // Prioritize block verification over attestations, since
          // attestations already buffer up to `MAX_BUFFER_WAIT_MS`
          {priority: true}
        );
    // Handlers are attached after the loop, which yields. A rejection in between, e.g. the verifier closing,
    // must not be unhandled. `rejectFirstInvalidResolveAllValid()` still observes it.
    isValidPromises[i].catch(() => {});

    // getBlockSignatureSets() takes 45ms in benchmarks for 2022Q2 mainnet blocks (100 sigs). When syncing a 32 blocks
    // segments it will block the event loop for 1400 ms, which is too much. This call will allow the event loop to
    // yield, which will cause one block's state transition to run. However, the tradeoff is okay and doesn't slow sync
    if ((i + 1) % 8 === 0) {
      await nextEventLoop();
    }
  }

  // `rejectFirstInvalidResolveAllValid()` returns on isValid result with its index
  const res = await rejectFirstInvalidResolveAllValid(isValidPromises);
  if (!res.allValid) {
    throw new BlockError(blocks[res.index], {code: BlockErrorCode.INVALID_SIGNATURE, state: preState0});
  }

  const verifySignaturesTime = Date.now();
  if (blocks.length === 1 && opts.seenTimestampSec !== undefined) {
    const recvToValidation = verifySignaturesTime / 1000 - opts.seenTimestampSec;
    const validationTime = recvToValidation - recvToValLatency;

    metrics?.gossipBlock.signatureVerification.recvToValidation.observe(recvToValidation);
    metrics?.gossipBlock.signatureVerification.validationTime.observe(validationTime);

    logger.debug("Verified block signatures", {
      slot: blocks[0].message.slot,
      recvToValLatency,
      recvToValidation,
      validationTime,
    });
  }

  return {verifySignaturesTime};
}

/**
 * [New in PQ:EIP8530] One proof covers the signatures of every attester of an Izar block's attestations, and each
 * indexed attestation of an attester slashing carries a proof of its attesters' signatures
 */
async function verifyIzarBlockProofs(
  config: BeaconConfig,
  pq: {verifier: IPqVerifier; getXmssPubkey: XmssPubkeyGetter},
  block: SignedBeaconBlock<ForkPostIzar>,
  indexedAttestations: IndexedAttestation<ForkPostIzar>[]
): Promise<boolean> {
  const {body} = block.message;
  const proofSets: XmssProofSet[] = [
    getBlockAttestationsProofSet(
      config,
      pq.getXmssPubkey,
      body,
      indexedAttestations.map(({attestingIndices}) => attestingIndices)
    ),
  ];
  for (const {attestation1, attestation2} of body.attesterSlashings) {
    proofSets.push(getIndexedAttestationProofSet(config, pq.getXmssPubkey, attestation1));
    proofSets.push(getIndexedAttestationProofSet(config, pq.getXmssPubkey, attestation2));
  }
  return pq.verifier.verifyProofSets(proofSets);
}

type AllValidRes = {allValid: true} | {allValid: false; index: number};

/**
 * From an array of promises that resolve a boolean isValid
 * - if all valid, await all and return
 * - if one invalid, abort immediately and return index of invalid
 */
export function rejectFirstInvalidResolveAllValid(isValidPromises: Promise<boolean>[]): Promise<AllValidRes> {
  return new Promise<AllValidRes>((resolve, reject) => {
    let validCount = 0;

    for (let i = 0; i < isValidPromises.length; i++) {
      isValidPromises[i]
        .then((isValid) => {
          if (isValid) {
            if (++validCount >= isValidPromises.length) {
              resolve({allValid: true});
            }
          } else {
            resolve({allValid: false, index: i});
          }
        })
        .catch((e) => {
          reject(e);
        });
    }
  });
}
