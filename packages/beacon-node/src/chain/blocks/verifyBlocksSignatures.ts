import {BeaconConfig} from "@lodestar/config";
import {ForkAll, ForkSeq} from "@lodestar/params";
import {
  EpochShuffling,
  G2_POINT_AT_INFINITY,
  IBeaconStateView,
  SyncCommitteeCacheEmpty,
  computeEpochAtSlot,
  getAttestingIndices,
  getBlockSignatureSets,
  isStatePostAltair,
} from "@lodestar/state-transition";
import {IndexedAttestation, SignedBeaconBlock, altair} from "@lodestar/types";
import {byteArrayEquals} from "@lodestar/utils";
import {nextEventLoop} from "../../util/eventLoop.js";
import type {BeaconChain} from "../chain.js";
import {BlockError, BlockErrorCode} from "../errors/blockError.js";
import {ImportBlockOpts} from "./types.js";

/**
 * Verifies 1 or more block's signatures from a group of blocks in the same epoch.
 * getBlockSignatureSets() guarantees to return the correct signingRoots as long as all blocks belong in the same
 * epoch as `preState0`. Otherwise the shufflings won't be correct.
 *
 * Since all data is known in advance all signatures are verified at once in parallel.
 *
 * Returns the indexed attestations of each block to avoid recomputing them during import.
 */
export async function verifyBlocksSignatures(
  chain: Pick<BeaconChain, "config" | "bls" | "logger" | "metrics" | "shufflingCache">,
  preState0: IBeaconStateView,
  blocks: SignedBeaconBlock<ForkAll>[],
  opts: ImportBlockOpts
): Promise<{verifySignaturesTime: number; indexedAttestationsByBlock: IndexedAttestation<ForkAll>[][]}> {
  const {config, bls, logger, metrics, shufflingCache} = chain;

  // Import needs the indexed attestations as well, build them even if the signatures are not verified
  const indexedAttestationsByBlock: IndexedAttestation<ForkAll>[][] = [];
  const attestationShufflingsByBlock: EpochShuffling[][] = [];
  for (const [i, block] of blocks.entries()) {
    const fork = config.getForkSeq(block.message.slot);
    attestationShufflingsByBlock[i] = block.message.body.attestations.map((attestation) => {
      const attEpoch = computeEpochAtSlot(attestation.data.slot);
      // calling getShufflingAtEpoch may take some time for NativeBeaconStateView
      // we should have the shuffling inside ShufflingCache most of the time
      return (
        shufflingCache.getSync(attEpoch, preState0.getShufflingDecisionRoot(attEpoch)) ??
        preState0.getShufflingAtEpoch(attEpoch)
      );
    });
    // Unlike getIndexedAttestation, keep attestingIndices in committee order: sorting them dominates building
    // these on mainnet blocks. See FullyVerifiedBlock.indexedAttestations.
    indexedAttestationsByBlock[i] = block.message.body.attestations.map(
      (attestation, j) =>
        ({
          attestingIndices: getAttestingIndices(attestationShufflingsByBlock[i][j], fork, attestation),
          data: attestation.data,
          signature: attestation.signature,
        }) as IndexedAttestation<ForkAll>
    );
  }

  // Izar signatures are leanXMSS, which the native state transition verifies
  if (blocks.length > 0 && config.getForkSeq(blocks[0].message.slot) >= ForkSeq.izar) {
    return {verifySignaturesTime: Date.now(), indexedAttestationsByBlock};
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
    if (!opts.validSignatures && hasInvalidEmptySyncAggregate(config, block)) {
      throw new BlockError(block, {code: BlockErrorCode.INVALID_SIGNATURE, state: preState0});
    }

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

  return {verifySignaturesTime, indexedAttestationsByBlock};
}

/**
 * The signature of a sync aggregate without participants must be infinity. `getBlockSignatureSets()` throws a generic
 * error otherwise, and the state transition does not check it.
 */
function hasInvalidEmptySyncAggregate(config: BeaconConfig, block: SignedBeaconBlock<ForkAll>): boolean {
  if (config.getForkSeq(block.message.slot) < ForkSeq.altair) {
    return false;
  }
  const {syncCommitteeBits, syncCommitteeSignature} = (block as altair.SignedBeaconBlock).message.body.syncAggregate;
  return (
    syncCommitteeBits.uint8Array.every((byte) => byte === 0) &&
    !byteArrayEquals(syncCommitteeSignature, G2_POINT_AT_INFINITY)
  );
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
