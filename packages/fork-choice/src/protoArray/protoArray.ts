import {BitArray} from "@chainsafe/ssz";
import {EFFECTIVE_BALANCE_INCREMENT, GENESIS_EPOCH, GENESIS_SLOT, PTC_SIZE} from "@lodestar/params";
import {DataAvailabilityStatus, computeEpochAtSlot, computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {Epoch, RootHex, Slot, ValidatorIndex} from "@lodestar/types";
import {bitCount, toRootHex} from "@lodestar/utils";
import {ForkChoiceError, ForkChoiceErrorCode} from "../forkChoice/errors.js";
import {ForkChoiceSnapshotError, ForkChoiceSnapshotErrorCode} from "../snapshot/codec.js";
import {ForkChoiceSnapshot, PtcVotesSnapshot, SnapshotNode} from "../snapshot/types.js";
import {ExecutionStatusTransition, ProtoArrayError, ProtoArrayErrorCode} from "./errors.js";
import {
  ExecutionStatus,
  HEX_ZERO_HASH,
  LVHExecResponse,
  LVHInvalidJudged,
  LVHNotAppliedReason,
  LVHVerdictResult,
  PayloadExecutionStatus,
  PayloadStatus,
  ProtoBlock,
  ProtoNode,
  PtcQuorum,
  isGloasBlock,
} from "./interface.js";

const PAYLOAD_TIMELY_THRESHOLD_DENOMINATOR = 2;
const DATA_AVAILABILITY_THRESHOLD_DENOMINATOR = 2;
/**
 * Threshold for payload timeliness (>50% of PTC must vote)
 * Spec: gloas/fork-choice.md (PTC_SIZE // PAYLOAD_TIMELY_THRESHOLD_DENOMINATOR)
 */
const PAYLOAD_TIMELY_THRESHOLD = Math.floor(PTC_SIZE / PAYLOAD_TIMELY_THRESHOLD_DENOMINATOR);
/**
 * Threshold for blob data availability via PTC vote
 * Spec: gloas/fork-choice.md (PTC_SIZE // DATA_AVAILABILITY_THRESHOLD_DENOMINATOR)
 */
const DATA_AVAILABILITY_TIMELY_THRESHOLD = Math.floor(PTC_SIZE / DATA_AVAILABILITY_THRESHOLD_DENOMINATOR);

/**
 * Proposer boost deltas, back-propagated to the boosted node's ancestors in applyScoreChanges().
 * Reuse the array to avoid memory reallocation and gc, as computeDeltas does for attestation deltas.
 */
const boostDeltas = new Array<bigint>();
const EFFECTIVE_BALANCE_INCREMENT_BIGINT = BigInt(EFFECTIVE_BALANCE_INCREMENT);

/**
 * popcount(attended AND NOT yes) — explicit False-vote count.
 * Excludes PTC members who didn't attest (the None state).
 */
export function countNoVotes(attended: BitArray, yes: BitArray): number {
  const a = attended.uint8Array;
  const y = yes.uint8Array;
  let count = 0;
  for (let i = 0; i < a.length; i++) {
    let byte = a[i] & ~y[i] & 0xff;
    while (byte) {
      byte &= byte - 1;
      count++;
    }
  }
  return count;
}

function majorityVote(attended: BitArray, yes: BitArray, threshold: number): boolean | null {
  if (bitCount(yes.uint8Array) > threshold) return true;
  if (countNoVotes(attended, yes) > threshold) return false;
  return null;
}

export const DEFAULT_PRUNE_THRESHOLD = 0;
type ProposerBoost = {root: RootHex; score: bigint};

const ZERO_HASH_HEX = toRootHex(Buffer.alloc(32, 0));

/** Pre-Gloas: single element, FULL index (for backward compatibility) */
type PreGloasVariantIndex = number;
/**
 * Post-Gloas: array length is 2 or 3
 *   - Length 2: [PENDING_INDEX, EMPTY_INDEX] when payload hasn't arrived yet
 *   - Length 3: [PENDING_INDEX, EMPTY_INDEX, FULL_INDEX] when payload has arrived
 */
type GloasVariantIndices = [number, number] | [number, number, number];
type VariantIndices = PreGloasVariantIndex | GloasVariantIndices;

export class ProtoArray {
  // Do not attempt to prune the tree unless it has at least this many nodes.
  // Small prunes simply waste time
  pruneThreshold: number;
  justifiedEpoch: Epoch;
  justifiedRoot: RootHex;
  finalizedEpoch: Epoch;
  finalizedRoot: RootHex;
  nodes: ProtoNode[] = [];
  /**
   * Maps block root to array of node indices for each payload status variant
   *
   * Array structure: [PENDING, EMPTY, FULL] where indices correspond to PayloadStatus enum values
   * - number[0] = PENDING variant index (PayloadStatus.PENDING = 0)
   * - number[1] = EMPTY variant index (PayloadStatus.EMPTY = 1)
   * - number[2] = FULL variant index (PayloadStatus.FULL = 2)
   *
   * Note: undefined array elements indicate that variant doesn't exist for this block
   */
  indices = new Map<RootHex, VariantIndices>();

  private previousProposerBoost: ProposerBoost | null = null;
  /** Root read by shouldExtendPayload(), set even while the boost weight is withheld */
  private proposerBoostRoot: RootHex | null = null;

  /**
   * PTC (Payload Timeliness Committee) votes per block as bitvectors
   * Maps block root to BitArray of PTC_SIZE bits (512 mainnet, 2 minimal)
   * Spec: gloas/fork-choice.md#modified-store (payload_timeliness_vote)
   *
   * Bit i = PTC member i voted payloadPresent=true (timeliness YES vote)
   */
  private payloadTimelinessVotes = new Map<RootHex, BitArray>();
  /**
   * Blob data availability votes per block.
   * Spec: gloas/fork-choice.md#modified-store (payload_data_availability_vote)
   *
   * Bit i = PTC member i voted blobDataAvailable=true (DA YES vote)
   */
  private payloadDataAvailabilityVotes = new Map<RootHex, BitArray>();
  /**
   * Tracks which PTC members have attested at all (any payload_status).
   * Without this, we cannot tell "didn't vote" (None) from "voted false" —
   * a distinction required by payload_timeliness/payload_data_availability
   * when called with the negative parameter value.
   */
  private ptcAttested = new Map<RootHex, BitArray>();

  constructor({
    pruneThreshold,
    justifiedEpoch,
    justifiedRoot,
    finalizedEpoch,
    finalizedRoot,
  }: {
    pruneThreshold: number;
    justifiedEpoch: Epoch;
    justifiedRoot: RootHex;
    finalizedEpoch: Epoch;
    finalizedRoot: RootHex;
  }) {
    this.pruneThreshold = pruneThreshold;
    this.justifiedEpoch = justifiedEpoch;
    this.justifiedRoot = justifiedRoot;
    this.finalizedEpoch = finalizedEpoch;
    this.finalizedRoot = finalizedRoot;
  }

  static initialize(block: Omit<ProtoBlock, "targetRoot">, currentSlot: Slot): ProtoArray {
    const protoArray = new ProtoArray({
      pruneThreshold: DEFAULT_PRUNE_THRESHOLD,
      justifiedEpoch: block.justifiedEpoch,
      justifiedRoot: block.justifiedRoot,
      finalizedEpoch: block.finalizedEpoch,
      finalizedRoot: block.finalizedRoot,
    });
    protoArray.onBlock(
      {
        ...block,
        // We are using the blockROot as the targetRoot, since it always lies on an epoch boundary
        targetRoot: block.blockRoot,
      } as ProtoBlock,
      currentSlot,
      null
    );

    return protoArray;
  }

  /**
   * Rebuild a proto array from `toSnapshot()` output. Weights and best child links start empty, the next
   * `applyScoreChanges()` recomputes them for every node.
   *
   * Every post-merge node becomes Syncing, a Valid one could never be invalidated after a wrong verdict.
   */
  static fromSnapshot(
    snapshot: Pick<ForkChoiceSnapshot, "nodes" | "ptcVotes">,
    checkpoints: {justifiedEpoch: Epoch; justifiedRoot: RootHex; finalizedEpoch: Epoch; finalizedRoot: RootHex}
  ): ProtoArray {
    const protoArray = new ProtoArray({pruneThreshold: DEFAULT_PRUNE_THRESHOLD, ...checkpoints});
    const gloasVariants = new Map<RootHex, (number | undefined)[]>();

    for (let i = 0; i < snapshot.nodes.length; i++) {
      const node = snapshot.nodes[i];
      if (node.parent !== undefined) {
        // A PENDING or pre-Gloas node hangs off its parent block, an EMPTY or FULL node off its own PENDING node
        const isPayloadVariant = isGloasBlock(node) && node.payloadStatus !== PayloadStatus.PENDING;
        const expectedParentRoot = isPayloadVariant ? node.blockRoot : node.parentRoot;
        if (node.parent >= i || protoArray.nodes[node.parent].blockRoot !== expectedParentRoot) {
          throw malformedSnapshot(`node ${i} has an inconsistent parent ${node.parent}`);
        }
      }

      // A late payload variant whose PENDING node was pruned stays in the array, unreachable and unindexed
      const isPrunedPayloadVariant =
        node.parent === undefined && isGloasBlock(node) && node.payloadStatus !== PayloadStatus.PENDING;
      if (isGloasBlock(node) && !isPrunedPayloadVariant) {
        let variants = gloasVariants.get(node.blockRoot);
        if (variants === undefined) {
          variants = [];
          gloasVariants.set(node.blockRoot, variants);
        }
        if (variants[node.payloadStatus] !== undefined) {
          throw malformedSnapshot(`duplicate ${node.payloadStatus} node ${node.blockRoot}`);
        }
        variants[node.payloadStatus] = i;
      } else if (!isGloasBlock(node)) {
        if (node.payloadStatus !== PayloadStatus.FULL || protoArray.indices.has(node.blockRoot)) {
          throw malformedSnapshot(`duplicate or non FULL pre-Gloas node ${node.blockRoot}`);
        }
        protoArray.indices.set(node.blockRoot, i);
      }

      protoArray.nodes.push({
        ...(node.executionStatus === ExecutionStatus.PreMerge
          ? node
          : {...node, executionStatus: ExecutionStatus.Syncing}),
        weight: 0n,
        attestationScore: 0n,
        bestChild: undefined,
        bestDescendant: undefined,
      });
    }

    for (const [blockRoot, variants] of gloasVariants) {
      const pending = variants[PayloadStatus.PENDING];
      const empty = variants[PayloadStatus.EMPTY];
      const full = variants[PayloadStatus.FULL];
      if (pending === undefined || empty === undefined || protoArray.indices.has(blockRoot)) {
        throw malformedSnapshot(`Gloas block ${blockRoot} without PENDING and EMPTY nodes`);
      }
      protoArray.indices.set(blockRoot, full === undefined ? [pending, empty] : [pending, empty, full]);
    }

    const ptcBytes = Math.ceil(PTC_SIZE / 8);
    for (const {blockRoot, timeliness, dataAvailability, attested} of snapshot.ptcVotes) {
      if (!Array.isArray(protoArray.indices.get(blockRoot))) {
        throw malformedSnapshot(`PTC votes for unknown Gloas block ${blockRoot}`);
      }
      if (timeliness.length !== ptcBytes || dataAvailability.length !== ptcBytes || attested.length !== ptcBytes) {
        throw malformedSnapshot(`PTC votes of ${blockRoot} do not match PTC_SIZE ${PTC_SIZE}`);
      }
      protoArray.payloadTimelinessVotes.set(blockRoot, new BitArray(timeliness.slice(), PTC_SIZE));
      protoArray.payloadDataAvailabilityVotes.set(blockRoot, new BitArray(dataAvailability.slice(), PTC_SIZE));
      protoArray.ptcAttested.set(blockRoot, new BitArray(attested.slice(), PTC_SIZE));
    }

    return protoArray;
  }

  /**
   * Nodes and PTC votes needed by `fromSnapshot()`, copied so that later updates do not leak in. Leaves out Invalid
   * nodes, they have to be imported again with a new verdict like after a start from the finalized state.
   */
  toSnapshot(): Pick<ForkChoiceSnapshot, "nodes" | "ptcVotes"> & {
    /** Index in the returned `nodes` by index in `this.nodes`, undefined for a node left out */
    snapshotIndices: (number | undefined)[];
  } {
    const nodes: SnapshotNode[] = [];
    const snapshotIndices: (number | undefined)[] = [];
    const droppedBlocks = new Set<RootHex>();
    for (const node of this.nodes) {
      const parent = node.parent === undefined ? undefined : snapshotIndices[node.parent];
      // Descendants of an Invalid node are Invalid too
      if (node.executionStatus === ExecutionStatus.Invalid || (node.parent !== undefined && parent === undefined)) {
        snapshotIndices.push(undefined);
        // Only the payload is left out with an Invalid Gloas FULL node
        if (!isGloasBlock(node) || node.payloadStatus === PayloadStatus.PENDING) droppedBlocks.add(node.blockRoot);
        continue;
      }
      snapshotIndices.push(nodes.length);
      nodes.push({...node, parent});
    }

    const ptcVotes: PtcVotesSnapshot[] = [];
    for (const [blockRoot, attested] of this.ptcAttested) {
      const timeliness = this.payloadTimelinessVotes.get(blockRoot);
      const dataAvailability = this.payloadDataAvailabilityVotes.get(blockRoot);
      if (timeliness === undefined || dataAvailability === undefined || droppedBlocks.has(blockRoot)) continue;
      ptcVotes.push({
        blockRoot,
        timeliness: timeliness.uint8Array.slice(),
        dataAvailability: dataAvailability.uint8Array.slice(),
        attested: attested.uint8Array.slice(),
      });
    }
    return {nodes, ptcVotes, snapshotIndices};
  }

  /**
   * Get node index for a block root and payload status
   *
   * @param root - The block root to look up
   * @param payloadStatus - The specific payload status variant (PENDING/EMPTY/FULL)
   * @returns The node index for the specified variant, or undefined if not found
   *
   * Behavior:
   * - Pre-Gloas blocks: only FULL is valid, PENDING/EMPTY throw error
   * - Gloas blocks: returns the specified variant index, or undefined if that variant doesn't exist
   *
   * Note: payloadStatus is required. Use getDefaultVariant() to get the canonical variant.
   */
  getNodeIndexByRootAndStatus(root: RootHex, payloadStatus: PayloadStatus): number | undefined {
    const variantOrArr = this.indices.get(root);
    if (variantOrArr == null) {
      return undefined;
    }

    // Pre-Gloas: only FULL variant exists
    if (!Array.isArray(variantOrArr)) {
      // Return FULL variant if no status specified or FULL explicitly requested
      if (payloadStatus === PayloadStatus.FULL) {
        return variantOrArr;
      }
      // PENDING and EMPTY are invalid for pre-Gloas blocks
      throw new ProtoArrayError({
        code: ProtoArrayErrorCode.INVALID_NODE_INDEX,
        index: payloadStatus,
      });
    }

    // Gloas: return the specified variant, or PENDING if not specified
    return variantOrArr[payloadStatus];
  }

  /**
   * Get the default/canonical payload status for a block root
   * - Pre-Gloas blocks: Returns FULL (payload embedded in block)
   * - Gloas blocks: Returns PENDING (canonical variant)
   *
   * @param blockRoot - The block root to check
   * @returns PayloadStatus.FULL for pre-Gloas, PayloadStatus.PENDING for Gloas, undefined if block not found
   */
  getDefaultVariant(blockRoot: RootHex): PayloadStatus | undefined {
    const variantOrArr = this.indices.get(blockRoot);
    if (variantOrArr == null) {
      return undefined;
    }

    // Pre-Gloas: only FULL variant exists
    if (!Array.isArray(variantOrArr)) {
      return PayloadStatus.FULL;
    }

    // Gloas: multiple variants exist, PENDING is canonical
    return PayloadStatus.PENDING;
  }

  /**
   * Get the node index for the default/canonical variant in a single hash lookup.
   * - Pre-Gloas blocks: returns the FULL variant index
   * - Gloas blocks: returns the PENDING variant index
   */
  getDefaultNodeIndex(blockRoot: RootHex): number | undefined {
    const variantOrArr = this.indices.get(blockRoot);
    if (variantOrArr == null) {
      return undefined;
    }

    // Pre-Gloas: value is the index directly
    if (!Array.isArray(variantOrArr)) {
      return variantOrArr;
    }

    // Gloas: PENDING is the canonical variant
    return variantOrArr[PayloadStatus.PENDING];
  }

  /**
   * Determine which parent payload status a block extends
   * Spec: gloas/fork-choice.md#new-get_parent_payload_status
   *   def get_parent_payload_status(store: Store, block: BeaconBlock) -> PayloadStatus:
   *     parent = store.blocks[block.parent_root]
   *     parent_block_hash = block.body.signed_execution_payload_bid.message.parent_block_hash
   *     message_block_hash = parent.body.signed_execution_payload_bid.message.block_hash
   *     return PAYLOAD_STATUS_FULL if parent_block_hash == message_block_hash else PAYLOAD_STATUS_EMPTY
   *
   * In lodestar forkchoice, we don't store the full bid, so we compares parent_block_hash in child's bid with executionPayloadBlockHash in parent:
   * - If it matches EMPTY variant, return EMPTY
   * - If it matches FULL variant, return FULL
   * - If no match, throw UNKNOWN_PARENT_BLOCK error
   *
   * For pre-Gloas blocks: always returns FULL
   */
  getParentPayloadStatus(block: ProtoBlock): PayloadStatus {
    // Pre-Gloas blocks have payloads embedded, so parents are always FULL
    const {parentBlockHash} = block;
    if (parentBlockHash === null) {
      return PayloadStatus.FULL;
    }

    // Genesis block has no parent in the proto array
    if (block.parentRoot === HEX_ZERO_HASH) {
      return PayloadStatus.FULL;
    }

    const parentBlock = this.getBlockHexAndBlockHash(block.parentRoot, parentBlockHash);
    if (parentBlock == null) {
      throw new ProtoArrayError({
        code: ProtoArrayErrorCode.UNKNOWN_PARENT_BLOCK,
        parentRoot: block.parentRoot,
        parentHash: parentBlockHash,
      });
    }

    return parentBlock.payloadStatus;
  }

  /**
   * Return the parent `ProtoBlock` given its root and block hash.
   */
  getParent(parentRoot: RootHex, parentBlockHash: RootHex | null): ProtoBlock | null {
    // pre-gloas
    if (parentBlockHash === null) {
      const parentIndex = this.indices.get(parentRoot);
      if (parentIndex === undefined) {
        return null;
      }
      if (Array.isArray(parentIndex)) {
        // Gloas block found when pre-gloas expected
        throw new ProtoArrayError({
          code: ProtoArrayErrorCode.UNKNOWN_PARENT_BLOCK,
          parentRoot,
          parentHash: parentBlockHash,
        });
      }
      return this.nodes[parentIndex] ?? null;
    }

    // post-gloas
    return this.getBlockHexAndBlockHash(parentRoot, parentBlockHash);
  }

  /**
   * Returns the node index of an EMPTY or FULL variant matching block root and block hash.
   * Pre-gloas: checks the single variant. Post-gloas: prefers FULL, falls back to EMPTY.
   */
  getNodeIndexByRootAndBlockHash(blockRoot: RootHex, blockHash: RootHex): number | undefined {
    const variantIndices = this.indices.get(blockRoot);
    if (variantIndices === undefined) {
      return undefined;
    }

    // Pre-Gloas
    if (!Array.isArray(variantIndices)) {
      return this.nodes[variantIndices].executionPayloadBlockHash === blockHash ? variantIndices : undefined;
    }

    // Post-Gloas, prefer FULL then EMPTY
    const fullNodeIndex = variantIndices[PayloadStatus.FULL];
    if (fullNodeIndex !== undefined && this.nodes[fullNodeIndex].executionPayloadBlockHash === blockHash) {
      return fullNodeIndex;
    }

    const emptyNodeIndex = variantIndices[PayloadStatus.EMPTY];
    if (this.nodes[emptyNodeIndex].executionPayloadBlockHash === blockHash) {
      return emptyNodeIndex;
    }

    // PENDING is the same to EMPTY so not likely we can return it
    // also it's only specific for fork-choice

    return undefined;
  }

  /**
   * Returns an EMPTY or FULL `ProtoBlock` that has matching block root and block hash
   */
  getBlockHexAndBlockHash(blockRoot: RootHex, blockHash: RootHex): ProtoBlock | null {
    const idx = this.getNodeIndexByRootAndBlockHash(blockRoot, blockHash);
    return idx !== undefined ? this.nodes[idx] : null;
  }

  /**
   * Iterate backwards through the array, touching all nodes and their parents and potentially
   * the best-child of each parent.
   *
   * The structure of the `self.nodes` array ensures that the child of each node is always
   * touched before its parent.
   *
   * For each node, the following is done:
   *
   * - Update the node's weight with the corresponding delta.
   * - Back-propagate each node's delta to its parents delta.
   * - Compare the current node with the parents best-child, updating it if the current node
   * should become the best child.
   * - If required, update the parents best-descendant with the current node or its best-descendant.
   */
  applyScoreChanges({
    attestationDeltas,
    proposerBoost,
    proposerBoostRoot,
    justifiedEpoch,
    justifiedRoot,
    finalizedEpoch,
    finalizedRoot,
    currentSlot,
  }: {
    attestationDeltas: number[];
    proposerBoost: ProposerBoost | null;
    /** Defaults to the boosted root. Pass it explicitly when the boost weight is withheld */
    proposerBoostRoot?: RootHex | null;
    justifiedEpoch: Epoch;
    justifiedRoot: RootHex;
    finalizedEpoch: Epoch;
    finalizedRoot: RootHex;
    currentSlot: Slot;
  }): void {
    if (attestationDeltas.length !== this.nodes.length) {
      throw new ProtoArrayError({
        code: ProtoArrayErrorCode.INVALID_DELTA_LEN,
        deltas: attestationDeltas.length,
        indices: this.nodes.length,
      });
    }

    boostDeltas.length = this.nodes.length;
    boostDeltas.fill(0n);

    if (
      justifiedEpoch !== this.justifiedEpoch ||
      finalizedEpoch !== this.finalizedEpoch ||
      justifiedRoot !== this.justifiedRoot ||
      finalizedRoot !== this.finalizedRoot
    ) {
      this.justifiedEpoch = justifiedEpoch;
      this.finalizedEpoch = finalizedEpoch;
      this.justifiedRoot = justifiedRoot;
      this.finalizedRoot = finalizedRoot;
    }

    // Iterate backwards through all indices in this.nodes
    for (let nodeIndex = this.nodes.length - 1; nodeIndex >= 0; nodeIndex--) {
      const node = this.nodes[nodeIndex];
      if (node === undefined) {
        throw new ProtoArrayError({
          code: ProtoArrayErrorCode.INVALID_NODE_INDEX,
          index: nodeIndex,
        });
      }

      // Reset before the second pass so stale links from prior calls cannot survive
      node.bestChild = undefined;
      node.bestDescendant = undefined;

      // There is no need to adjust the balances or manage parent of the zero hash since it
      // is an alias to the genesis block. The weight applied to the genesis block is
      // irrelevant as we _always_ choose it and it's impossible for it to have a parent.
      if (node.blockRoot === HEX_ZERO_HASH) {
        continue;
      }

      // For Gloas blocks, PENDING/EMPTY/FULL all share the same blockRoot.
      // Only apply proposer boost to PENDING (for Gloas) or FULL (for pre-Gloas) — to avoid
      // double-counting the boost across variants during delta back-propagation, and to keep
      // the boost neutral with respect to EMPTY vs FULL selection.
      const isBoostVariant = isGloasBlock(node) ? node.payloadStatus === PayloadStatus.PENDING : true; // pre-Gloas has only FULL, always boost
      const currentBoost =
        proposerBoost && proposerBoost.root === node.blockRoot && isBoostVariant ? proposerBoost.score : 0n;
      const previousBoost =
        this.previousProposerBoost && this.previousProposerBoost.root === node.blockRoot && isBoostVariant
          ? this.previousProposerBoost.score
          : 0n;

      // If this node's execution status has been marked invalid, then the weight of the node
      // needs to be taken out of consideration after which the node weight will become 0
      // for subsequent iterations of applyScoreChanges
      const isInvalid = node.executionStatus === ExecutionStatus.Invalid;
      const attestationDelta = isInvalid
        ? -Number(node.attestationScore / EFFECTIVE_BALANCE_INCREMENT_BIGINT)
        : attestationDeltas[nodeIndex];
      const attestationDeltaGwei = BigInt(attestationDelta) * EFFECTIVE_BALANCE_INCREMENT_BIGINT;
      const boostDelta = isInvalid
        ? // old boost = weight - attestationScore
          -(node.weight - node.attestationScore)
        : boostDeltas[nodeIndex] + currentBoost - previousBoost;

      // Apply the deltas to the node. Their sum is the node's total delta, so weight is unaffected
      // by tracking the two scores apart.
      node.attestationScore += attestationDeltaGwei;
      node.weight += attestationDeltaGwei + boostDelta;

      // Update the parent deltas (if any)
      const parentIndex = node.parent;
      if (parentIndex !== undefined) {
        const parentDelta = attestationDeltas[parentIndex];
        if (parentDelta === undefined) {
          throw new ProtoArrayError({
            code: ProtoArrayErrorCode.INVALID_PARENT_DELTA,
            index: parentIndex,
          });
        }

        // back-propagate the nodes deltas to its parent
        attestationDeltas[parentIndex] += attestationDelta;
        boostDeltas[parentIndex] += boostDelta;
      }
    }

    // A second time, iterate backwards through all indices in `this.nodes`.
    //
    // We _must_ perform these functions separate from the weight-updating loop above to ensure
    // that we have a fully coherent set of weights before updating parent
    // best-child/descendant.
    // should_extend_payload reads store.proposer_boost_root even when should_apply_proposer_boost
    // withholds the boost weight, so the tiebreak root is tracked apart from the applied boost
    this.proposerBoostRoot = proposerBoostRoot ?? proposerBoost?.root ?? null;
    for (let nodeIndex = this.nodes.length - 1; nodeIndex >= 0; nodeIndex--) {
      const node = this.nodes[nodeIndex];
      if (node === undefined) {
        throw new ProtoArrayError({
          code: ProtoArrayErrorCode.INVALID_NODE_INDEX,
          index: nodeIndex,
        });
      }

      // If the node has a parent, try to update its best-child and best-descendant.
      const parentIndex = node.parent;
      if (parentIndex !== undefined) {
        this.maybeUpdateBestChildAndDescendant(parentIndex, nodeIndex, currentSlot, this.proposerBoostRoot);
      }
    }
    // Update the previous proposer boost
    this.previousProposerBoost = proposerBoost;
  }

  /**
   * Register a block with the fork choice.
   *
   * It is only sane to supply an undefined parent for the genesis block
   */
  onBlock(block: ProtoBlock, currentSlot: Slot, proposerBoostRoot: RootHex | null): void {
    // If the block is already known, simply ignore it
    if (this.hasBlock(block.blockRoot)) {
      return;
    }
    if (block.executionStatus === ExecutionStatus.Invalid) {
      throw new ProtoArrayError({
        code: ProtoArrayErrorCode.INVALID_BLOCK_EXECUTION_STATUS,
        root: block.blockRoot,
      });
    }

    if (isGloasBlock(block)) {
      // Gloas: Create PENDING + EMPTY nodes with correct parent relationships
      // Parent of new PENDING node = parent block's EMPTY or FULL (inter-block edge)
      // Parent of new EMPTY node = own PENDING node (intra-block edge)

      // For fork transition: if parent is pre-Gloas, point to parent's FULL
      // Otherwise, determine which parent payload status this block extends
      let parentIndex: number | undefined;

      // Check if parent exists by getting variants array
      const parentVariants = this.indices.get(block.parentRoot);
      if (parentVariants != null) {
        const anyParentIndex = Array.isArray(parentVariants) ? parentVariants[0] : parentVariants;
        const anyParentNode = this.nodes[anyParentIndex];

        if (!isGloasBlock(anyParentNode)) {
          // Fork transition: parent is pre-Gloas, so it only has FULL variant at variants[0]
          parentIndex = anyParentIndex;
        } else {
          // Both blocks are Gloas: determine which parent payload status to extend
          const parentPayloadStatus = this.getParentPayloadStatus(block);
          parentIndex = this.getNodeIndexByRootAndStatus(block.parentRoot, parentPayloadStatus);
        }
      }
      // else: parent doesn't exist, parentIndex remains undefined (orphan block)

      // Create PENDING node
      const pendingNode: ProtoNode = {
        ...block,
        parent: parentIndex, // Points to parent's EMPTY/FULL or FULL (for transition)
        payloadStatus: PayloadStatus.PENDING,
        weight: 0n,
        attestationScore: 0n,
        bestChild: undefined,
        bestDescendant: undefined,
      };

      const pendingIndex = this.nodes.length;
      this.nodes.push(pendingNode);

      // Create EMPTY variant as a child of PENDING
      const emptyNode: ProtoNode = {
        ...block,
        parent: pendingIndex, // Points to own PENDING
        payloadStatus: PayloadStatus.EMPTY,
        weight: 0n,
        attestationScore: 0n,
        bestChild: undefined,
        bestDescendant: undefined,
      };

      const emptyIndex = this.nodes.length;
      this.nodes.push(emptyNode);

      // Store both variants in the indices array
      // [PENDING, EMPTY, undefined] - FULL will be added later if payload arrives
      this.indices.set(block.blockRoot, [pendingIndex, emptyIndex]);

      // Link PENDING -> EMPTY first so parent -> PENDING records EMPTY (never PENDING) as bestDescendant
      this.maybeUpdateBestChildAndDescendant(pendingIndex, emptyIndex, currentSlot, proposerBoostRoot);

      if (parentIndex !== undefined) {
        this.maybeUpdateBestChildAndDescendant(parentIndex, pendingIndex, currentSlot, proposerBoostRoot);

        if (pendingNode.executionStatus === ExecutionStatus.Valid) {
          this.propagateValidExecutionStatusByIndex(parentIndex);
        }
      }

      // Initialize PTC vote bitvectors for this block.
      // Spec: gloas/fork-choice.md#modified-on_block
      this.payloadTimelinessVotes.set(block.blockRoot, BitArray.fromBitLen(PTC_SIZE));
      this.ptcAttested.set(block.blockRoot, BitArray.fromBitLen(PTC_SIZE));
      this.payloadDataAvailabilityVotes.set(block.blockRoot, BitArray.fromBitLen(PTC_SIZE));
    } else {
      // Pre-Gloas: Only create FULL node (payload embedded in block)
      const node: ProtoNode = {
        ...block,
        parent: this.getNodeIndexByRootAndStatus(block.parentRoot, PayloadStatus.FULL),
        payloadStatus: PayloadStatus.FULL,
        weight: 0n,
        attestationScore: 0n,
        bestChild: undefined,
        bestDescendant: undefined,
      };

      const nodeIndex = this.nodes.length;
      this.nodes.push(node);

      // Pre-Gloas: store FULL index instead of array
      this.indices.set(block.blockRoot, nodeIndex);

      // If this node is valid, lets propagate the valid status up the chain
      // and throw error if we counter invalid, as this breaks consensus
      if (node.parent !== undefined) {
        this.maybeUpdateBestChildAndDescendant(node.parent, nodeIndex, currentSlot, proposerBoostRoot);

        if (node.executionStatus === ExecutionStatus.Valid) {
          this.propagateValidExecutionStatusByIndex(node.parent);
        }
      }
    }
  }

  /**
   * Called when an execution payload is received for a block (Gloas only)
   * Creates a FULL variant node as a sibling to the existing EMPTY variant
   * Both EMPTY and FULL have parent = own PENDING node
   *
   * Spec: gloas/fork-choice.md (on_execution_payload event)
   */
  onExecutionPayload(
    blockRoot: RootHex,
    currentSlot: Slot,
    executionPayloadBlockHash: RootHex,
    executionPayloadNumber: number,
    executionPayloadGasLimit: number,
    proposerBoostRoot: RootHex | null,
    executionStatus: PayloadExecutionStatus,
    dataAvailabilityStatus: DataAvailabilityStatus
  ): void {
    // First check if block exists
    const variants = this.indices.get(blockRoot);
    if (variants == null) {
      // Equivalent to `assert envelope.beacon_block_root in store.block_states`
      throw new ProtoArrayError({
        code: ProtoArrayErrorCode.UNKNOWN_BLOCK,
        root: blockRoot,
      });
    }

    if (!Array.isArray(variants)) {
      // Pre-gloas block should not be calling this method
      throw new ProtoArrayError({
        code: ProtoArrayErrorCode.PRE_GLOAS_BLOCK,
        root: blockRoot,
      });
    }

    // Check if FULL already exists for Gloas blocks
    if (variants[PayloadStatus.FULL] !== undefined) {
      return;
    }

    // Get PENDING node for Gloas blocks
    const pendingIndex = variants[PayloadStatus.PENDING];
    if (pendingIndex === undefined) {
      throw new ProtoArrayError({
        code: ProtoArrayErrorCode.UNKNOWN_BLOCK,
        root: blockRoot,
      });
    }

    const pendingNode = this.nodes[pendingIndex];
    if (!pendingNode) {
      throw new ProtoArrayError({
        code: ProtoArrayErrorCode.INVALID_NODE_INDEX,
        index: pendingIndex,
      });
    }

    // Create FULL variant as a child of PENDING (sibling to EMPTY).
    const fullNode: ProtoNode = {
      ...pendingNode,
      parent: pendingIndex, // Points to own PENDING (same as EMPTY)
      payloadStatus: PayloadStatus.FULL,
      weight: 0n,
      attestationScore: 0n,
      bestChild: undefined,
      bestDescendant: undefined,
      executionStatus,
      executionPayloadBlockHash,
      executionPayloadNumber,
      executionPayloadGasLimit,
      dataAvailabilityStatus,
    };

    const fullIndex = this.nodes.length;
    this.nodes.push(fullNode);

    // Add FULL variant to the indices array
    variants[PayloadStatus.FULL] = fullIndex;

    if (executionStatus === ExecutionStatus.Valid) {
      // Walk up from FULL's parent (its own PENDING). FULL is already Valid; the loop breaks
      // immediately if we start at FULL. Same pattern as pre-gloas onBlock at line ~533.
      this.propagateValidExecutionStatusByIndex(pendingIndex);
    }

    // A zero-weight leaf only changes best child and descendant links on its path to the root
    let childIndex = fullIndex;
    let parentIndex: number | undefined = pendingIndex;
    while (parentIndex !== undefined) {
      this.maybeUpdateBestChildAndDescendant(parentIndex, childIndex, currentSlot, proposerBoostRoot);
      childIndex = parentIndex;
      parentIndex = this.nodes[childIndex].parent;
    }
  }

  /** Count blocks selected as FULL or EMPTY by the supplied head chain in the inclusive slot range. */
  getCanonicalPayloadCounts(
    fromSlot: Slot,
    toSlot: Slot,
    headRoot: RootHex,
    headPayloadStatus: PayloadStatus
  ): {full: number; empty: number} {
    let full = 0;
    let empty = 0;

    // Walk the canonical chain newest-first from the head, following ancestors via `getParentNodeIndex`.
    // Ancestors are strictly slot-descending, so we stop as soon as a node falls below `fromSlot`
    // instead of materializing the whole chain back to the anchor as `getAllAncestorNodes` does.
    // This keeps the scan O(window) rather than O(chain-to-anchor), relevant under prolonged non-finality.
    const headIndex = this.getNodeIndexByRootAndStatus(headRoot, headPayloadStatus);
    let node = headIndex !== undefined ? this.nodes[headIndex] : undefined;

    while (node !== undefined && node.slot >= fromSlot) {
      if (
        node.slot !== GENESIS_SLOT &&
        node.slot <= toSlot &&
        isGloasBlock(node) &&
        node.payloadStatus !== PayloadStatus.PENDING
      ) {
        if (node.payloadStatus === PayloadStatus.FULL) {
          full++;
        } else {
          empty++;
        }
      }

      const parentIndex = this.getParentNodeIndex(node);
      node = parentIndex === undefined ? undefined : this.nodes[parentIndex];
    }

    return {full, empty};
  }

  /**
   * Update PTC votes for multiple validators attesting to a block
   * Spec: gloas/fork-choice.md#new-notify_ptc_messages
   */
  notifyPtcMessages(
    blockRoot: RootHex,
    slot: Slot,
    ptcIndices: number[],
    payloadPresent: boolean,
    blobDataAvailable: boolean
  ): void {
    const votes = this.payloadTimelinessVotes.get(blockRoot);
    const attended = this.ptcAttested.get(blockRoot);
    const daVotes = this.payloadDataAvailabilityVotes.get(blockRoot);
    if (votes === undefined || attended === undefined || daVotes === undefined) {
      // Block not found or not a Gloas block, ignore
      return;
    }

    // PTC votes can only change the vote for their assigned beacon block, return early otherwise
    const nodeIndex = this.getDefaultNodeIndex(blockRoot);
    const node = nodeIndex !== undefined ? this.getNodeByIndex(nodeIndex) : undefined;
    if (node === undefined || node.slot !== slot) {
      return;
    }

    for (const ptcIndex of ptcIndices) {
      if (ptcIndex < 0 || ptcIndex >= PTC_SIZE) {
        throw new Error(`Invalid PTC index: ${ptcIndex}, must be 0..${PTC_SIZE - 1}`);
      }
      votes.set(ptcIndex, payloadPresent);
      daVotes.set(ptcIndex, blobDataAvailable);
      attended.set(ptcIndex, true);
    }
  }

  getPTCVotes(blockRootHex: RootHex): BitArray | null {
    const votes = this.payloadTimelinessVotes.get(blockRootHex);
    if (votes === undefined) {
      // Block not found or not a Gloas block
      return null;
    }

    return votes;
  }

  /**
   * Raw PTC vote tallies for a block root, for the debug fork choice endpoint.
   * Returns `null` for pre-Gloas (or pruned) roots, which have no vote maps.
   */
  getPTCVoteCounts(blockRootHex: RootHex): {
    attesterCount: number;
    payloadPresentCount: number;
    dataAvailableCount: number;
  } | null {
    const attended = this.ptcAttested.get(blockRootHex);
    const timelinessVotes = this.payloadTimelinessVotes.get(blockRootHex);
    const daVotes = this.payloadDataAvailabilityVotes.get(blockRootHex);
    // The three maps share a lifecycle (set together in onBlock, deleted together on prune)
    if (attended === undefined || timelinessVotes === undefined || daVotes === undefined) {
      return null;
    }
    return {
      attesterCount: bitCount(attended.uint8Array),
      payloadPresentCount: bitCount(timelinessVotes.uint8Array),
      dataAvailableCount: bitCount(daVotes.uint8Array),
    };
  }

  /**
   * PTC majority per vote field from the raw tallies, regardless of whether the payload is locally
   * available. Returns `null` for pre-Gloas (or pruned) roots, which have no vote maps.
   */
  getPtcQuorum(blockRoot: RootHex): PtcQuorum | null {
    const attended = this.ptcAttested.get(blockRoot);
    const timelinessVotes = this.payloadTimelinessVotes.get(blockRoot);
    const daVotes = this.payloadDataAvailabilityVotes.get(blockRoot);
    if (attended === undefined || timelinessVotes === undefined || daVotes === undefined) {
      return null;
    }
    return {
      payloadPresent: majorityVote(attended, timelinessVotes, PAYLOAD_TIMELY_THRESHOLD),
      blobDataAvailable: majorityVote(attended, daVotes, DATA_AVAILABILITY_TIMELY_THRESHOLD),
    };
  }

  getPreviousProposerBoostRoot(): RootHex {
    return this.previousProposerBoost?.root ?? HEX_ZERO_HASH;
  }

  /**
   * Timeliness votes per PTC position, `null` where the member has not attested.
   * Returns `null` if the block is unknown or not a Gloas block.
   */
  getPayloadTimelinessVotes(blockRootHex: RootHex): (boolean | null)[] | null {
    return this.toAttendanceAwareVotes(this.payloadTimelinessVotes.get(blockRootHex), blockRootHex);
  }

  /**
   * Data-availability votes per PTC position, `null` where the member has not attested.
   * Returns `null` if the block is unknown or not a Gloas block.
   */
  getPayloadDataAvailabilityVotes(blockRootHex: RootHex): (boolean | null)[] | null {
    return this.toAttendanceAwareVotes(this.payloadDataAvailabilityVotes.get(blockRootHex), blockRootHex);
  }

  private toAttendanceAwareVotes(votes: BitArray | undefined, blockRootHex: RootHex): (boolean | null)[] | null {
    const attended = this.ptcAttested.get(blockRootHex);
    if (votes === undefined || attended === undefined) {
      return null;
    }

    return Array.from({length: PTC_SIZE}, (_, i) => (attended.get(i) ? votes.get(i) : null));
  }

  /**
   * Spec: payload_timeliness(store, root, timely=True)
   */
  isPayloadTimely(blockRoot: RootHex): boolean {
    const votes = this.payloadTimelinessVotes.get(blockRoot);
    if (votes === undefined) return false;
    if (!this.hasPayload(blockRoot)) return false;
    return bitCount(votes.uint8Array) > PAYLOAD_TIMELY_THRESHOLD;
  }

  /**
   * Spec: payload_timeliness(store, root, timely=False)
   */
  isPayloadNotTimely(blockRoot: RootHex): boolean {
    const votes = this.payloadTimelinessVotes.get(blockRoot);
    const attended = this.ptcAttested.get(blockRoot);
    if (votes === undefined || attended === undefined) return false;
    // Spec: not verified locally → returns `not False = True`
    if (!this.hasPayload(blockRoot)) return true;
    return countNoVotes(attended, votes) > PAYLOAD_TIMELY_THRESHOLD;
  }

  /**
   * Spec: payload_data_availability(store, root, available=True)
   */
  isPayloadDataAvailable(blockRoot: RootHex): boolean {
    const daVotes = this.payloadDataAvailabilityVotes.get(blockRoot);
    if (daVotes === undefined) return false;
    if (!this.hasPayload(blockRoot)) return false;
    return bitCount(daVotes.uint8Array) > DATA_AVAILABILITY_TIMELY_THRESHOLD;
  }

  /**
   * Spec: payload_data_availability(store, root, available=False)
   */
  isPayloadDataNotAvailable(blockRoot: RootHex): boolean {
    const daVotes = this.payloadDataAvailabilityVotes.get(blockRoot);
    const attended = this.ptcAttested.get(blockRoot);
    if (daVotes === undefined || attended === undefined) return false;
    // Spec: not verified locally → returns `not False = True`
    if (!this.hasPayload(blockRoot)) return true;
    return countNoVotes(attended, daVotes) > DATA_AVAILABILITY_TIMELY_THRESHOLD;
  }

  /**
   * Spec: should_build_on_full(store, head, slot)
   *
   * The proposer is forced to build on the EMPTY variant (effectively reorging)
   * when the PTC majority voted that the blob data is not available or that the
   * payload was not timely.
   */
  shouldBuildOnFull(head: ProtoBlock, slot: Slot): boolean {
    if (head.payloadStatus === PayloadStatus.PENDING) {
      throw new Error("shouldBuildOnFull called with PENDING head");
    }
    if (head.payloadStatus === PayloadStatus.EMPTY) return false;

    // The PTC data availability and timeliness views are only consulted for a head from the
    // previous slot. For an earlier head the empty/full variant has already been resolved by
    // weight in getHead.
    if (head.slot + 1 !== slot) return true;

    if (this.isPayloadDataNotAvailable(head.blockRoot)) return false;

    return !this.isPayloadNotTimely(head.blockRoot);
  }

  /**
   * Check if parent node is FULL
   * Spec: gloas/fork-choice.md#new-is_parent_node_full
   *
   * Returns true if the parent payload status (determined by block.parentBlockHash) is FULL
   */
  isParentNodeFull(block: ProtoBlock): boolean {
    return this.getParentPayloadStatus(block) === PayloadStatus.FULL;
  }

  /**
   * Determine if we should extend the payload (prefer FULL over EMPTY)
   * Spec: gloas/fork-choice.md#new-should_extend_payload
   *
   * Returns true if payload is verified (FULL variant exists) AND:
   * 1. Payload is timely AND data is available, OR
   * 2. No proposer boost root (empty/zero hash), OR
   * 3. Proposer boost root's parent is not this block, OR
   * 4. Proposer boost root extends FULL parent
   *
   * @param blockRoot - The block root to check
   * @param proposerBoostRoot - Current proposer boost root (from ForkChoice)
   */
  shouldExtendPayload(blockRoot: RootHex, proposerBoostRoot: RootHex | null): boolean {
    if (!this.hasPayload(blockRoot)) {
      return false;
    }

    // Condition 1: Payload is timely AND data is available
    if (this.isPayloadTimely(blockRoot) && this.isPayloadDataAvailable(blockRoot)) {
      return true;
    }

    // Condition 2: No proposer boost root
    if (proposerBoostRoot === null || proposerBoostRoot === HEX_ZERO_HASH) {
      return true;
    }

    // Get proposer boost block
    // We don't care about variant here, just need proposer boost block info
    const proposerBoostIndex = this.getDefaultNodeIndex(proposerBoostRoot);
    const proposerBoostBlock = proposerBoostIndex !== undefined ? this.getNodeByIndex(proposerBoostIndex) : undefined;
    if (!proposerBoostBlock) {
      // Proposer boost block not found, default to extending payload
      return true;
    }

    // Condition 3: Proposer boost root's parent is not this block
    if (proposerBoostBlock.parentRoot !== blockRoot) {
      return true;
    }

    // Condition 4: Proposer boost root extends FULL parent
    if (this.isParentNodeFull(proposerBoostBlock)) {
      return true;
    }

    return false;
  }

  /**
   * Apply an execution engine verdict with a latest valid hash (LVH) to the tree. VALID flips Syncing nodes up to the
   * LVH node. INVALID invalidates the node identified by `invalidateFromBlockRoot/Hash` and its ancestors up to
   * the LVH node (exclusive), then every descendant. Returns whether any status changed, and if not, why.
   *
   * A verdict never contradicts what fork choice already holds: a node the engine already resolved is never flipped
   * and an INVALID never reaches the payload the justified node carries. If the walk meets the justified node before the
   * LVH, every payload between it and the from node is invalidated. The LVH is unusable when it is null, not an ancestor
   * of the from node, or the walk to it meets a node the engine already resolved as valid. An INVALID from a node that is
   * already invalid still invalidates the Syncing nodes between it and an older LVH.
   *
   * An unusable LVH leaves only the claim about the judged payload. With `LVHInvalidJudged.FromBlock` that is the from
   * node: it and the nodes that inherit its payload (gloas PENDING and EMPTY variants) are invalidated, nothing above
   * them. With `LVHInvalidJudged.ChildPayload` the judged payload is not in the tree and the from node is its parent,
   * so the verdict is dropped.
   */
  validateLatestHash(execResponse: LVHExecResponse, currentSlot: Slot): LVHVerdictResult {
    // Look reverse because its highly likely node with latestValidExecHash is towards the
    // the leaves of the forkchoice
    //
    // We can also implement the index to lookup for exec hash => proto block, but it
    // still needs to be established properly (though is highly likely) than a unique
    // exec hash maps to a unique beacon block.
    // For more context on this please checkout the following conversation:
    // https://github.com/ChainSafe/lodestar/pull/4182#discussion_r914770167

    if (execResponse.executionStatus === ExecutionStatus.Valid) {
      const {latestValidExecHash, blockRoot} = execResponse;
      // We use -1 for denoting not found
      let latestValidHashIndex = -1;

      if (blockRoot !== undefined) {
        latestValidHashIndex = this.getNodeIndexByRootAndBlockHash(blockRoot, latestValidExecHash) ?? -1;
      } else {
        for (let nodeIndex = this.nodes.length - 1; nodeIndex >= 0; nodeIndex--) {
          if (this.nodes[nodeIndex].executionPayloadBlockHash === latestValidExecHash) {
            latestValidHashIndex = nodeIndex;
            // We found the block corresponding to latestValidHashIndex, exit the loop
            break;
          }
        }
      }

      // We are trying to be as forgiving as possible here because ideally latestValidHashIndex
      // should be found in the forkchoice
      if (latestValidHashIndex < 0) {
        return {applied: false, reason: LVHNotAppliedReason.UnknownLVH};
      }
      const {executionStatus} = this.nodes[latestValidHashIndex];
      if (executionStatus === ExecutionStatus.Valid || executionStatus === ExecutionStatus.PreMerge) {
        return {applied: false, reason: LVHNotAppliedReason.AlreadyApplied};
      }
      // The walk up flips every Syncing ancestor, it must not contradict an invalidated one
      let nodeIndex: number | undefined = latestValidHashIndex;
      while (nodeIndex !== undefined) {
        const node: ProtoNode = this.nodes[nodeIndex];
        if (node.executionStatus === ExecutionStatus.Valid || node.executionStatus === ExecutionStatus.PreMerge) {
          break;
        }
        if (node.executionStatus === ExecutionStatus.Invalid) {
          return {applied: false, reason: LVHNotAppliedReason.Contradiction};
        }
        nodeIndex = node.parent;
      }
      this.propagateValidExecutionStatusByIndex(latestValidHashIndex);
      return {applied: true};
    }

    // In case of invalidation, ideally:
    //  i) Find the invalid payload
    //  ii) Obtain a chain [LVH.child, LVH.child.child, ....., invalid_payload]
    //  iii) Obtain a chain [Last_known_valid_node,  ...., LVH]
    //
    // Mark chain iii) as Valid if LVH is non null but right now LVH can be non null without
    //  gurranteing chain iii) to be valid: for e.g. in following scenario LVH can be returned
    //  as any of SYNCING: SYNCING, SYNCING, SYNCING, INVALID (due to simple check)/
    //  So we currently ignore this chain and hope eventually it gets resolved
    //
    // Mark chain ii) as Invalid if LVH is found and non null, else only invalidate invalid_payload
    // if its in fcU.
    //
    const {invalidateFromBlockRoot, invalidateFromBlockHash, latestValidExecHash, judged} = execResponse;
    const invalidateFromIndex = this.getNodeIndexByRootAndBlockHash(invalidateFromBlockRoot, invalidateFromBlockHash);
    if (invalidateFromIndex === undefined) {
      throw Error(
        `Unable to find invalidateFromBlockRoot=${invalidateFromBlockRoot} invalidateFromBlockHash=${invalidateFromBlockHash} in forkChoice`
      );
    }
    const fromStatus = this.nodes[invalidateFromIndex].executionStatus;
    if (fromStatus === ExecutionStatus.Valid || fromStatus === ExecutionStatus.PreMerge) {
      return {applied: false, reason: LVHNotAppliedReason.Contradiction};
    }
    const fromInvalid = fromStatus === ExecutionStatus.Invalid;

    let latestValidHashIndex =
      latestValidExecHash !== null ? this.getNodeIndexFromLVH(latestValidExecHash, invalidateFromIndex) : null;
    if (latestValidHashIndex === null) {
      if (fromInvalid) {
        return {applied: false, reason: LVHNotAppliedReason.AlreadyApplied};
      }
      if (judged === LVHInvalidJudged.ChildPayload) {
        return {applied: false, reason: LVHNotAppliedReason.UnusableLVH};
      }
      latestValidHashIndex = this.getParentPayloadIndex(invalidateFromIndex);
    } else if (this.nodes[latestValidHashIndex].executionStatus === ExecutionStatus.Invalid) {
      return {applied: false, reason: LVHNotAppliedReason.Contradiction};
    }

    // Never invalidate the justified block, the EMPTY variant sharing its chain, or anything at or below it in
    // the tree. The justified block's own payload (FULL variant) is not part of the checkpoint
    const justifiedIndex = this.getDefaultNodeIndex(this.justifiedRoot) ?? -1;
    let nodeIndex: number | undefined = invalidateFromIndex;
    // The node closest to the from node that carries the current node's payload
    let payloadTopIndex = invalidateFromIndex;
    while (nodeIndex !== undefined && nodeIndex > latestValidHashIndex) {
      const node: ProtoNode = this.nodes[nodeIndex];
      if (node.executionPayloadBlockHash !== this.nodes[payloadTopIndex].executionPayloadBlockHash) {
        payloadTopIndex = nodeIndex;
      }
      if (node.executionStatus === ExecutionStatus.Invalid) {
        nodeIndex = node.parent;
        continue;
      }
      const conflict = node.executionStatus !== ExecutionStatus.Syncing;
      const justified =
        nodeIndex <= justifiedIndex ||
        (node.blockRoot === this.justifiedRoot && node.payloadStatus === PayloadStatus.EMPTY);
      if (conflict || justified) {
        if (!conflict) {
          // The LVH is older than the justified node, it still covers every payload between that node and the from node.
          // Gloas nodes that inherit the justified node's payload keep its status
          latestValidHashIndex = payloadTopIndex;
        } else if (judged === LVHInvalidJudged.FromBlock) {
          // The LVH is unusable: invalidate only the judged payload, but never cross this node
          latestValidHashIndex = Math.max(nodeIndex, this.getParentPayloadIndex(invalidateFromIndex));
        } else {
          return {applied: false, reason: LVHNotAppliedReason.Contradiction};
        }
        break;
      }
      nodeIndex = node.parent;
    }

    if (invalidateFromIndex <= latestValidHashIndex) {
      return {applied: false, reason: LVHNotAppliedReason.NothingToInvalidate};
    }
    if (fromInvalid) {
      // Descendants of an invalid node are invalid, so the lowest node of the range decides for all of it
      let lowestIndex = invalidateFromIndex;
      let parentIndex = this.nodes[lowestIndex].parent;
      while (parentIndex !== undefined && parentIndex > latestValidHashIndex) {
        lowestIndex = parentIndex;
        parentIndex = this.nodes[lowestIndex].parent;
      }
      if (this.nodes[lowestIndex].executionStatus === ExecutionStatus.Invalid) {
        return {applied: false, reason: LVHNotAppliedReason.AlreadyApplied};
      }
    }

    this.propagateInValidExecutionStatusByIndex(invalidateFromIndex, latestValidHashIndex, currentSlot);
    return {applied: true};
  }

  /**
   * Index of the nearest ancestor carrying a different payload than `fromIndex`, i.e. the node holding its parent
   * payload. Pre-gloas this is the parent of `fromIndex`. For a gloas EMPTY or PENDING node it skips past the FULL
   * node that owns the payload. -1 when the chain reaches the root.
   */
  private getParentPayloadIndex(fromIndex: number): number {
    const payloadBlockHash = this.nodes[fromIndex].executionPayloadBlockHash;
    let nodeIndex = fromIndex;
    let parentIndex = this.nodes[nodeIndex].parent;
    while (parentIndex !== undefined && this.nodes[parentIndex].executionPayloadBlockHash === payloadBlockHash) {
      nodeIndex = parentIndex;
      parentIndex = this.nodes[nodeIndex].parent;
    }
    return parentIndex ?? -1;
  }

  private propagateValidExecutionStatusByIndex(validNodeIndex: number): void {
    let nodeIndex: number | undefined = validNodeIndex;
    // Payloads that transitioned to VALID, their gloas dependents are validated below
    const validatedPayloadHashes = new Set<RootHex>();
    // propagate till we keep encountering syncing status
    while (nodeIndex !== undefined) {
      const node = this.getNodeFromIndex(nodeIndex);
      if (node.executionStatus === ExecutionStatus.PreMerge || node.executionStatus === ExecutionStatus.Valid) {
        break;
      }
      this.validateNodeByIndex(nodeIndex);
      if (node.payloadStatus === PayloadStatus.FULL && node.executionPayloadBlockHash !== null) {
        validatedPayloadHashes.add(node.executionPayloadBlockHash);
      }
      nodeIndex = node.parent;
    }

    if (validatedPayloadHashes.size > 0) {
      this.validatePayloadDependents(validatedPayloadHashes);
    }
  }

  /**
   * A node's execution status is that of the payload in its `executionPayloadBlockHash`: its own for FULL, the
   * inherited parent payload for gloas PENDING and EMPTY. Once that payload is VALID every node carrying it is, not
   * only the chain the validation walked up (e.g. siblings, blocks on a sibling's EMPTY variant, or an equivocating
   * block with the same payload). A node is only flipped below a Valid parent, otherwise a later INVALID for the
   * parent would reach it. A parent has a lower index than its children, so the scan updates it first.
   */
  private validatePayloadDependents(payloadHashes: Set<RootHex>): void {
    for (let nodeIndex = 0; nodeIndex < this.nodes.length; nodeIndex++) {
      const node = this.nodes[nodeIndex];
      const parentStatus = node.parent !== undefined ? this.nodes[node.parent].executionStatus : undefined;
      if (
        node.executionStatus === ExecutionStatus.Syncing &&
        node.executionPayloadBlockHash !== null &&
        payloadHashes.has(node.executionPayloadBlockHash) &&
        (parentStatus === undefined ||
          parentStatus === ExecutionStatus.Valid ||
          parentStatus === ExecutionStatus.PreMerge)
      ) {
        // Also flips the sibling EMPTY variant
        this.validateNodeByIndex(nodeIndex);
      }
    }
  }

  /**
   * Do a two pass invalidation:
   *  1. we go up and mark all nodes invalid and then
   *  2. we need do iterate down and mark all children of invalid nodes invalid
   *
   * latestValidHashIndex === undefined implies invalidate only invalidateTillIndex
   * latestValidHashIndex === -1 implies invalidate all post merge blocks
   * latestValidHashIndex >=0 implies invalidate the chain upwards from invalidateTillIndex
   */

  private propagateInValidExecutionStatusByIndex(
    invalidateFromIndex: number,
    latestValidHashIndex: number,
    currentSlot: Slot
  ): void {
    // Pass 1: mark invalidateFromIndex and its parents invalid
    let invalidateIndex: number | undefined = invalidateFromIndex;
    while (invalidateIndex !== undefined && invalidateIndex > latestValidHashIndex) {
      const invalidNode = this.invalidateNodeByIndex(invalidateIndex);
      invalidateIndex = invalidNode.parent;
    }

    // Pass 2: mark all children of invalid nodes as invalid
    for (let nodeIndex = 0; nodeIndex < this.nodes.length; nodeIndex++) {
      const node = this.getNodeFromIndex(nodeIndex);
      const parent = node.parent !== undefined ? this.getNodeByIndex(node.parent) : undefined;
      // Only invalidate if this is post merge, and either parent is invalid or the
      // consensus has failed
      if (parent?.executionStatus === ExecutionStatus.Invalid) {
        // check and flip node status to invalid
        this.invalidateNodeByIndex(nodeIndex);
      }
    }

    // update the forkchoice as the invalidation can change the entire forkchoice DAG
    this.applyScoreChanges({
      attestationDeltas: Array.from({length: this.nodes.length}, () => 0),
      proposerBoost: this.previousProposerBoost,
      proposerBoostRoot: this.proposerBoostRoot,
      justifiedEpoch: this.justifiedEpoch,
      justifiedRoot: this.justifiedRoot,
      finalizedEpoch: this.finalizedEpoch,
      finalizedRoot: this.finalizedRoot,
      currentSlot,
    });
  }

  private getNodeIndexFromLVH(latestValidExecHash: RootHex, ancestorFromIndex: number): number | null {
    let nodeIndex: number | undefined = ancestorFromIndex;
    while (nodeIndex !== undefined && nodeIndex >= 0) {
      const node = this.getNodeFromIndex(nodeIndex);
      if (
        (node.executionStatus === ExecutionStatus.PreMerge && latestValidExecHash === ZERO_HASH_HEX) ||
        node.executionPayloadBlockHash === latestValidExecHash
      ) {
        break;
      }
      nodeIndex = node.parent;
    }
    return nodeIndex !== undefined ? nodeIndex : null;
  }

  private invalidateNodeByIndex(nodeIndex: number): ProtoNode {
    const invalidNode = this.getNodeFromIndex(nodeIndex);

    // validateLatestHash never starts an invalidation that reaches a pre-merge or valid node
    if (
      invalidNode.executionStatus === ExecutionStatus.Valid ||
      invalidNode.executionStatus === ExecutionStatus.PreMerge
    ) {
      throw new ProtoArrayError({
        code: ProtoArrayErrorCode.INVALID_EXECUTION_STATUS_TRANSITION,
        transition:
          invalidNode.executionStatus === ExecutionStatus.Valid
            ? ExecutionStatusTransition.ValidToInvalid
            : ExecutionStatusTransition.PreMergeToInvalid,
        blockRoot: invalidNode.blockRoot,
        execHash: invalidNode.executionPayloadBlockHash ?? ZERO_HASH_HEX,
      });
    }

    invalidNode.executionStatus = ExecutionStatus.Invalid;
    invalidNode.bestChild = undefined;
    invalidNode.bestDescendant = undefined;
    // Gloas: PENDING and sibling EMPTY share chain status, flip together
    if (invalidNode.payloadStatus === PayloadStatus.PENDING) {
      const variants = this.indices.get(invalidNode.blockRoot);
      if (Array.isArray(variants)) {
        this.invalidateNodeByIndex(variants[PayloadStatus.EMPTY]);
      }
    }

    return invalidNode;
  }

  private validateNodeByIndex(nodeIndex: number): ProtoNode {
    const validNode = this.getNodeFromIndex(nodeIndex);
    if (validNode.executionStatus === ExecutionStatus.Invalid) {
      throw new ProtoArrayError({
        code: ProtoArrayErrorCode.INVALID_EXECUTION_STATUS_TRANSITION,
        transition: ExecutionStatusTransition.InvalidToValid,
        blockRoot: validNode.blockRoot,
        execHash: validNode.executionPayloadBlockHash,
      });
    }

    if (validNode.executionStatus === ExecutionStatus.Syncing) {
      validNode.executionStatus = ExecutionStatus.Valid;
    }
    // Gloas: PENDING and sibling EMPTY share chain status, flip together
    if (validNode.payloadStatus === PayloadStatus.PENDING) {
      const variants = this.indices.get(validNode.blockRoot);
      if (Array.isArray(variants)) {
        this.validateNodeByIndex(variants[PayloadStatus.EMPTY]);
      }
    }
    return validNode;
  }

  /**
   * Get payload status tiebreaker for fork choice comparison
   * Spec: gloas/fork-choice.md#new-get_payload_status_tiebreaker
   *
   * For PENDING nodes: always returns 0
   * For EMPTY/FULL variants from slot n-1: implements tiebreaker logic based on should_extend_payload
   * For older blocks: returns node.payloadStatus
   *
   * Note: pre-gloas logic won't reach here. Pre-Gloas blocks have different roots, so they are always resolved by the weight and root tiebreaker before reaching here.
   */
  private getPayloadStatusTiebreaker(node: ProtoNode, currentSlot: Slot, proposerBoostRoot: RootHex | null): number {
    // PENDING nodes always return PENDING (no tiebreaker needed)
    // PENDING=0, EMPTY=1, FULL=2
    if (node.payloadStatus === PayloadStatus.PENDING) {
      return node.payloadStatus;
    }

    // For Gloas: check if from previous slot
    if (node.slot + 1 !== currentSlot) {
      return node.payloadStatus;
    }

    // For previous slot blocks in Gloas, decide between FULL and EMPTY
    // based on should_extend_payload
    if (node.payloadStatus === PayloadStatus.EMPTY) {
      return PayloadStatus.EMPTY;
    }
    // FULL - check should_extend_payload
    const shouldExtend = this.shouldExtendPayload(node.blockRoot, proposerBoostRoot);
    return shouldExtend ? PayloadStatus.FULL : PayloadStatus.PENDING;
  }

  /**
   * Follows the best-descendant links to find the best-block (i.e., head-block).
   *
   * Returns the ProtoNode representing the head.
   * For pre-Gloas forks, only FULL variants exist (payload embedded).
   * For Gloas, once applyScoreChanges has refreshed the best-descendant links, returns an EMPTY or FULL variant,
   * or the justified EMPTY node if no descendant is viable.
   */
  findHead(justifiedRoot: RootHex, currentSlot: Slot): ProtoNode {
    // Get canonical node: FULL for pre-Gloas, PENDING for Gloas
    const justifiedIndex = this.getDefaultNodeIndex(justifiedRoot);
    if (justifiedIndex === undefined) {
      throw new ProtoArrayError({
        code: ProtoArrayErrorCode.JUSTIFIED_NODE_UNKNOWN,
        root: justifiedRoot,
      });
    }

    const justifiedNode = this.nodes[justifiedIndex];
    if (justifiedNode === undefined) {
      throw new ProtoArrayError({
        code: ProtoArrayErrorCode.INVALID_JUSTIFIED_INDEX,
        index: justifiedIndex,
      });
    }

    if (justifiedNode.executionStatus === ExecutionStatus.Invalid) {
      throw new ProtoArrayError({
        code: ProtoArrayErrorCode.INVALID_JUSTIFIED_EXECUTION_STATUS,
        root: justifiedNode.blockRoot,
      });
    }

    const bestDescendantIndex = justifiedNode.bestDescendant ?? justifiedIndex;

    const bestNode = this.nodes[bestDescendantIndex];
    if (bestNode === undefined) {
      throw new ProtoArrayError({
        code: ProtoArrayErrorCode.INVALID_BEST_DESCENDANT_INDEX,
        index: bestDescendantIndex,
      });
    }

    // Spec get_head returns the justified EMPTY node if no node is viable, never a PENDING node
    if (justifiedNode.payloadStatus === PayloadStatus.PENDING && justifiedNode.bestDescendant === undefined) {
      const emptyNode = this.getNode(justifiedRoot, PayloadStatus.EMPTY);
      if (emptyNode === undefined) {
        throw new ProtoArrayError({
          code: ProtoArrayErrorCode.JUSTIFIED_NODE_UNKNOWN,
          root: justifiedRoot,
        });
      }
      return emptyNode;
    }

    /**
     * Perform a sanity check that the node is indeed valid to be the head
     * The justified node is always considered viable for head per spec:
     * def get_head(store: Store) -> Root:
     * blocks = get_filtered_block_tree(store)
     * head = store.justified_checkpoint.root
     */
    if (
      bestNode.payloadStatus === PayloadStatus.PENDING ||
      (bestDescendantIndex !== justifiedIndex && !this.nodeIsViableForHead(bestNode, currentSlot))
    ) {
      throw new ProtoArrayError({
        code: ProtoArrayErrorCode.INVALID_BEST_NODE,
        startRoot: justifiedRoot,
        justifiedEpoch: this.justifiedEpoch,
        finalizedEpoch: this.finalizedEpoch,
        headRoot: bestNode.blockRoot,
        headJustifiedEpoch: bestNode.justifiedEpoch,
        headFinalizedEpoch: bestNode.finalizedEpoch,
      });
    }

    return bestNode;
  }

  /**
   * Update the tree with new finalization information. The tree is only actually pruned if both
   * of the two following criteria are met:
   *
   * - The supplied finalized epoch and root are different to the current values.
   * - The number of nodes in `self` is at least `self.prune_threshold`.
   *
   * # Errors
   *
   * Returns errors if:
   *
   * - The finalized epoch is less than the current one.
   * - The finalized epoch is equal to the current one, but the finalized root is different.
   * - There is some internal error relating to invalid indices inside `this`.
   */
  maybePrune(finalizedRoot: RootHex): ProtoBlock[] {
    const variants = this.indices.get(finalizedRoot);
    if (variants == null) {
      throw new ProtoArrayError({
        code: ProtoArrayErrorCode.FINALIZED_NODE_UNKNOWN,
        root: finalizedRoot,
      });
    }

    // For Gloas, PENDING variant (index 0) is always the smallest since it's inserted first
    const finalizedIndex = Array.isArray(variants) ? variants[PayloadStatus.PENDING] : variants;

    if (finalizedIndex < this.pruneThreshold) {
      // Pruning at small numbers incurs more cost than benefit
      return [];
    }

    // Collect all block roots that will be pruned
    const prunedRoots = new Set<RootHex>();
    for (let i = 0; i < finalizedIndex; i++) {
      const node = this.nodes[i];
      if (node === undefined) {
        throw new ProtoArrayError({code: ProtoArrayErrorCode.INVALID_NODE_INDEX, index: i});
      }
      prunedRoots.add(node.blockRoot);
    }

    // Remove indices for pruned blocks and PTC votes
    for (const root of prunedRoots) {
      this.indices.delete(root);
      // Prune PTC votes for this block to prevent memory leak
      // Spec: gloas/fork-choice.md (implicit - finalized blocks don't need PTC votes)
      this.payloadTimelinessVotes.delete(root);
      this.ptcAttested.delete(root);
      this.payloadDataAvailabilityVotes.delete(root);
    }

    // Store nodes prior to finalization
    const removed = this.nodes.slice(0, finalizedIndex);
    // Drop all the nodes prior to finalization
    this.nodes = this.nodes.slice(finalizedIndex);

    // Adjust the indices map - subtract finalizedIndex from all node indices
    for (const [root, variantIndices] of this.indices.entries()) {
      // Pre-Gloas: single index
      if (!Array.isArray(variantIndices)) {
        if (variantIndices < finalizedIndex) {
          throw new ProtoArrayError({
            code: ProtoArrayErrorCode.INDEX_OVERFLOW,
            value: "indices",
          });
        }
        this.indices.set(root, variantIndices - finalizedIndex);
        continue;
      }

      // Post-Gloas: array of variant indices
      const adjustedVariants = variantIndices.map((variantIndex) => {
        if (variantIndex === undefined) {
          return undefined;
        }

        if (variantIndex < finalizedIndex) {
          throw new ProtoArrayError({
            code: ProtoArrayErrorCode.INDEX_OVERFLOW,
            value: "indices",
          });
        }
        return variantIndex - finalizedIndex;
      });
      this.indices.set(root, adjustedVariants as GloasVariantIndices);
    }

    // Iterate through all the existing nodes and adjust their indices to match the new layout of this.nodes
    for (let i = 0, len = this.nodes.length; i < len; i++) {
      const node = this.nodes[i];
      const parentIndex = node.parent;
      if (parentIndex !== undefined) {
        // If node.parent is less than finalizedIndex, set it to undefined
        node.parent = parentIndex < finalizedIndex ? undefined : parentIndex - finalizedIndex;
      }
      const bestChild = node.bestChild;
      if (bestChild !== undefined) {
        if (bestChild < finalizedIndex) {
          throw new ProtoArrayError({
            code: ProtoArrayErrorCode.INDEX_OVERFLOW,
            value: "bestChild",
          });
        }
        node.bestChild = bestChild - finalizedIndex;
      }
      const bestDescendant = node.bestDescendant;
      if (bestDescendant !== undefined) {
        if (bestDescendant < finalizedIndex) {
          throw new ProtoArrayError({
            code: ProtoArrayErrorCode.INDEX_OVERFLOW,
            value: "bestDescendant",
          });
        }
        node.bestDescendant = bestDescendant - finalizedIndex;
      }
    }
    return removed;
  }

  /**
   * Observe the parent at `parent_index` with respect to the child at `child_index` and
   * potentially modify the `parent.best_child` and `parent.best_descendant` values.
   *
   * ## Detail
   *
   * There are four outcomes:
   *
   * - The child is already the best child but it's now invalid due to a FFG change and should be removed.
   * - The child is already the best child and the parent is updated with the new
   * best-descendant.
   * - The child is not the best child but becomes the best child.
   * - The child is not the best child and does not become the best child.
   */

  maybeUpdateBestChildAndDescendant(
    parentIndex: number,
    childIndex: number,
    currentSlot: Slot,
    proposerBoostRoot: RootHex | null
  ): void {
    const childNode = this.nodes[childIndex];
    if (childNode === undefined) {
      throw new ProtoArrayError({
        code: ProtoArrayErrorCode.INVALID_NODE_INDEX,
        index: childIndex,
      });
    }

    const parentNode = this.nodes[parentIndex];
    if (parentNode === undefined) {
      throw new ProtoArrayError({
        code: ProtoArrayErrorCode.INVALID_NODE_INDEX,
        index: parentIndex,
      });
    }

    const childLeadsToViableHead = this.nodeLeadsToViableHead(childNode, currentSlot);

    // These three variables are aliases to the three options that we may set the
    // parent.bestChild and parent.bestDescendent to.
    //
    // Aliases are used to assist readability.
    type ChildAndDescendant = [number | undefined, number | undefined];
    const changeToNull: ChildAndDescendant = [undefined, undefined];
    const changeToChild: ChildAndDescendant = [childIndex, childNode.bestDescendant ?? childIndex];
    const noChange: ChildAndDescendant = [parentNode.bestChild, parentNode.bestDescendant];

    let newChildAndDescendant: ChildAndDescendant;
    const bestChildIndex = parentNode.bestChild;
    // biome-ignore lint/suspicious/noConfusingLabels: labeled block used for early exit from complex decision tree
    outer: {
      if (bestChildIndex !== undefined) {
        if (bestChildIndex === childIndex && !childLeadsToViableHead) {
          // the child is already the best-child of the parent but its not viable for the head
          // so remove it
          newChildAndDescendant = changeToNull;
        } else if (bestChildIndex === childIndex) {
          // the child is the best-child already
          // set it again to ensure that the best-descendent of the parent is updated
          newChildAndDescendant = changeToChild;
        } else {
          const bestChildNode = this.nodes[bestChildIndex];
          if (bestChildNode === undefined) {
            throw new ProtoArrayError({
              code: ProtoArrayErrorCode.INVALID_BEST_CHILD_INDEX,
              index: bestChildIndex,
            });
          }

          const bestChildLeadsToViableHead = this.nodeLeadsToViableHead(bestChildNode, currentSlot);

          if (childLeadsToViableHead && !bestChildLeadsToViableHead) {
            // the child leads to a viable head, but the current best-child doesn't
            newChildAndDescendant = changeToChild;
            break outer;
          }
          if (!childLeadsToViableHead && bestChildLeadsToViableHead) {
            // the best child leads to a viable head but the child doesn't
            newChildAndDescendant = noChange;
            break outer;
          }
          if (!childLeadsToViableHead && !bestChildLeadsToViableHead) {
            newChildAndDescendant = changeToNull;
            break outer;
          }
          // Both nodes lead to viable heads, need to pick winner

          // Pre-fulu we pick whichever has higher weight, tie-breaker by root
          // Post-fulu we pick whichever has higher weight, then tie-breaker by root, then tie-breaker by `getPayloadStatusTiebreaker`
          // Gloas: nodes from previous slot (n-1) with EMPTY/FULL variant have weight hardcoded to 0.
          // https://github.com/ethereum/consensus-specs/blob/69a2582d5d62c914b24894bdb65f4bd5d4e49ae4/specs/gloas/fork-choice.md?plain=1#L442
          const childEffectiveWeight =
            !isGloasBlock(childNode) ||
            childNode.payloadStatus === PayloadStatus.PENDING ||
            childNode.slot + 1 !== currentSlot
              ? childNode.weight
              : 0n;
          const bestChildEffectiveWeight =
            !isGloasBlock(bestChildNode) ||
            bestChildNode.payloadStatus === PayloadStatus.PENDING ||
            bestChildNode.slot + 1 !== currentSlot
              ? bestChildNode.weight
              : 0n;

          if (childEffectiveWeight !== bestChildEffectiveWeight) {
            // Different effective weights, choose the winner by weight
            newChildAndDescendant = childEffectiveWeight >= bestChildEffectiveWeight ? changeToChild : noChange;
            break outer;
          }

          if (childNode.blockRoot !== bestChildNode.blockRoot) {
            // Different blocks, tie-breaker by root
            newChildAndDescendant = childNode.blockRoot >= bestChildNode.blockRoot ? changeToChild : noChange;
            break outer;
          }

          // Same effective weight and same root — Gloas EMPTY vs FULL from n-1, tie-breaker by payload status
          // Note: pre-Gloas, each child node of a block has a unique root, so this point should not be reached
          const childTiebreaker = this.getPayloadStatusTiebreaker(childNode, currentSlot, proposerBoostRoot);
          const bestChildTiebreaker = this.getPayloadStatusTiebreaker(bestChildNode, currentSlot, proposerBoostRoot);

          if (childTiebreaker > bestChildTiebreaker) {
            newChildAndDescendant = changeToChild;
          } else if (childTiebreaker < bestChildTiebreaker) {
            newChildAndDescendant = noChange;
          } else {
            // Equal in all aspects, noChange
            newChildAndDescendant = noChange;
          }
        }
      } else if (childLeadsToViableHead) {
        // There is no current best-child and the child is viable.
        newChildAndDescendant = changeToChild;
      } else {
        // There is no current best-child but the child is not viable.
        newChildAndDescendant = noChange;
      }
    }

    parentNode.bestChild = newChildAndDescendant[0];
    parentNode.bestDescendant = newChildAndDescendant[1];
  }

  /**
   * Indicates if the node itself is viable for the head, or if it's best descendant is viable
   * for the head.
   */
  nodeLeadsToViableHead(node: ProtoNode, currentSlot: Slot): boolean {
    let bestDescendantIsViableForHead: boolean;
    const bestDescendantIndex = node.bestDescendant;
    if (bestDescendantIndex !== undefined) {
      const bestDescendantNode = this.nodes[bestDescendantIndex];
      if (bestDescendantNode === undefined) {
        throw new ProtoArrayError({
          code: ProtoArrayErrorCode.INVALID_BEST_DESCENDANT_INDEX,
          index: bestDescendantIndex,
        });
      }
      bestDescendantIsViableForHead = this.nodeIsViableForHead(bestDescendantNode, currentSlot);
    } else {
      bestDescendantIsViableForHead = false;
    }

    return bestDescendantIsViableForHead || this.nodeIsViableForHead(node, currentSlot);
  }

  /**
   * This is the equivalent to the `filter_block_tree` function in the Ethereum Consensus spec:
   *
   * https://github.com/ethereum/consensus-specs/blob/v1.1.10/specs/phase0/fork-choice.md#filter_block_tree
   *
   * Any node that has a different finalized or justified epoch should not be viable for the
   * head.
   */
  nodeIsViableForHead(node: ProtoNode, currentSlot: Slot): boolean {
    // If node has invalid executionStatus, it can't be a viable head
    if (node.executionStatus === ExecutionStatus.Invalid) {
      return false;
    }
    const currentEpoch = computeEpochAtSlot(currentSlot);

    // If block is from a previous epoch, filter using unrealized justification & finalization information
    // If block is from the current epoch, filter using the head state's justification & finalization information
    const isFromPrevEpoch = computeEpochAtSlot(node.slot) < currentEpoch;
    const votingSourceEpoch = isFromPrevEpoch ? node.unrealizedJustifiedEpoch : node.justifiedEpoch;

    // The voting source should be at the same height as the store's justified checkpoint or
    // not more than two epochs ago
    const correctJustified =
      this.justifiedEpoch === GENESIS_EPOCH ||
      votingSourceEpoch === this.justifiedEpoch ||
      votingSourceEpoch + 2 >= currentEpoch;

    const correctFinalized = this.finalizedEpoch === 0 || this.isFinalizedRootOrDescendant(node);
    return correctJustified && correctFinalized;
  }

  /** Returns exact Gwei weights for the compliance test boundary. */
  getViableHeads(currentSlot: Slot): {root: RootHex; payloadStatus: PayloadStatus; weight: bigint}[] {
    // Mirror the spec's `get_filtered_block_tree`, which is rooted at the store's justified
    // checkpoint: a viable head is a leaf (no viable descendant, i.e. `bestChild === undefined`)
    // that descends from the justified checkpoint block AND is itself viable for head. Iterating
    // all nodes without the justified-descendant filter would wrongly include FFG-viable leaves
    // that hang off the finalized checkpoint on a branch not under the current justified checkpoint.
    const justifiedVariant = this.getDefaultVariant(this.justifiedRoot);
    // Gloas payload-status variants of one blockRoot are distinct nodes in the spec's filtered
    // tree, identified by (root, payload_status, weight) — emit one entry per variant.
    const heads: {root: RootHex; payloadStatus: PayloadStatus; weight: bigint}[] = [];
    for (const node of this.nodes) {
      if (node.bestChild !== undefined || !this.nodeIsViableForHead(node, currentSlot)) {
        continue;
      }
      if (this.justifiedEpoch !== GENESIS_EPOCH) {
        const descendsFromJustified =
          justifiedVariant !== undefined &&
          this.isDescendant(this.justifiedRoot, justifiedVariant, node.blockRoot, node.payloadStatus);
        if (!descendsFromJustified) {
          continue;
        }
      }
      heads.push({
        root: node.blockRoot,
        payloadStatus: node.payloadStatus,
        weight: node.weight,
      });
    }
    return heads;
  }

  /**
   * Return `true` if `node` is equal to or a descendant of the finalized node.
   * This function helps improve performance of nodeIsViableForHead a lot by avoiding
   * the loop inside `getAncestors`.
   */
  isFinalizedRootOrDescendant(node: ProtoNode): boolean {
    // The finalized and justified checkpoints represent a list of known
    // ancestors of `node` that are likely to coincide with the store's
    // finalized checkpoint.
    if (
      (node.finalizedEpoch === this.finalizedEpoch && node.finalizedRoot === this.finalizedRoot) ||
      (node.justifiedEpoch === this.finalizedEpoch && node.justifiedRoot === this.finalizedRoot) ||
      (node.unrealizedFinalizedEpoch === this.finalizedEpoch && node.unrealizedFinalizedRoot === this.finalizedRoot) ||
      (node.unrealizedJustifiedEpoch === this.finalizedEpoch && node.unrealizedJustifiedRoot === this.finalizedRoot)
    ) {
      return true;
    }

    const finalizedSlot = computeStartSlotAtEpoch(this.finalizedEpoch);
    const ancestorNode = this.getAncestorOrNull(node.blockRoot, finalizedSlot);
    return this.finalizedEpoch === 0 || (ancestorNode !== null && this.finalizedRoot === ancestorNode.blockRoot);
  }

  /**
   * Same to getAncestor but it may return null instead of throwing error
   */
  getAncestorOrNull(blockRoot: RootHex, ancestorSlot: Slot): ProtoNode | null {
    try {
      return this.getAncestor(blockRoot, ancestorSlot);
    } catch (_) {
      return null;
    }
  }

  /**
   * Returns the node identifier of an ancestor of `blockRoot` at the given `slot`.
   * (Note: `slot` refers to the block that is *returned*, not the one that is supplied.)
   *
   * NOTE: May be expensive: potentially walks through the entire fork of head to finalized block
   *
   * ### Specification
   *
   * Modified for Gloas to return node identifier instead of just root:
   * https://github.com/ethereum/consensus-specs/blob/v1.7.0-alpha.11/specs/gloas/fork-choice.md#modified-get_ancestor
   *
   * Pre-Gloas: Returns (root, PAYLOAD_STATUS_FULL)
   * Gloas: Returns (root, payloadStatus) based on actual node state
   */
  getAncestor(blockRoot: RootHex, ancestorSlot: Slot): ProtoNode {
    // Get any variant to check the block (use variants[0])
    const variantOrArr = this.indices.get(blockRoot);
    if (variantOrArr == null) {
      throw new ForkChoiceError({
        code: ForkChoiceErrorCode.MISSING_PROTO_ARRAY_BLOCK,
        root: blockRoot,
      });
    }

    const blockIndex = Array.isArray(variantOrArr) ? variantOrArr[0] : variantOrArr;
    const block = this.nodes[blockIndex];

    // If block is at or before queried slot, return PENDING variant (or FULL for pre-Gloas)
    if (block.slot <= ancestorSlot) {
      // For pre-Gloas: only FULL exists at variants[0]
      // For Gloas: PENDING is at variants[0]
      return block;
    }

    // Walk backwards through beacon blocks to find ancestor
    // Start with the parent of the current block
    let currentBlock = block;
    const parentVariants = this.indices.get(currentBlock.parentRoot);
    if (parentVariants == null) {
      throw new ForkChoiceError({
        code: ForkChoiceErrorCode.UNKNOWN_ANCESTOR,
        descendantRoot: blockRoot,
        ancestorSlot,
      });
    }

    let parentIndex = Array.isArray(parentVariants) ? parentVariants[0] : parentVariants;
    let parentBlock = this.nodes[parentIndex];

    // Walk backwards while parent.slot > ancestorSlot
    while (parentBlock.slot > ancestorSlot) {
      currentBlock = parentBlock;

      const nextParentVariants = this.indices.get(currentBlock.parentRoot);
      if (nextParentVariants == null) {
        throw new ForkChoiceError({
          code: ForkChoiceErrorCode.UNKNOWN_ANCESTOR,
          descendantRoot: blockRoot,
          ancestorSlot,
        });
      }

      parentIndex = Array.isArray(nextParentVariants) ? nextParentVariants[0] : nextParentVariants;
      parentBlock = this.nodes[parentIndex];
    }

    // Now parentBlock.slot <= ancestorSlot
    // Return the parent with the correct payload status based on currentBlock
    if (!isGloasBlock(currentBlock)) {
      // Pre-Gloas: return FULL variant (only one that exists)
      return parentBlock;
    }

    // Gloas: determine which parent variant (EMPTY or FULL) based on parent_block_hash
    const parentPayloadStatus = this.getParentPayloadStatus(currentBlock);
    const parentVariantIndex = this.getNodeIndexByRootAndStatus(currentBlock.parentRoot, parentPayloadStatus);

    if (parentVariantIndex === undefined) {
      throw new ForkChoiceError({
        code: ForkChoiceErrorCode.UNKNOWN_ANCESTOR,
        descendantRoot: blockRoot,
        ancestorSlot,
      });
    }

    return this.nodes[parentVariantIndex];
  }

  /**
   * Get the parent node index for traversal
   * For Gloas blocks: returns the correct EMPTY/FULL variant based on parent payload status
   * For pre-Gloas blocks: returns the simple parent index
   * Returns undefined if parent doesn't exist or can't be found
   */
  private getParentNodeIndex(node: ProtoNode): number | undefined {
    if (isGloasBlock(node)) {
      // Traversal may reach the finalized ProtoBlock, should not throw error in that case
      try {
        const parentPayloadStatus = this.getParentPayloadStatus(node);
        return this.getNodeIndexByRootAndStatus(node.parentRoot, parentPayloadStatus);
      } catch (e) {
        if (e instanceof ProtoArrayError && e.type.code === ProtoArrayErrorCode.UNKNOWN_PARENT_BLOCK) {
          return undefined;
        }
        throw e;
      }
    }
    // Simple parent traversal for pre-Gloas blocks (includes fork transition)
    return node.parent;
  }

  /**
   * Iterate from a block root backwards over nodes
   * For Gloas blocks: returns EMPTY/FULL variants (not PENDING) based on parent payload status
   * For pre-Gloas blocks: returns FULL variants
   */
  *iterateAncestorNodes(blockRoot: RootHex, payloadStatus: PayloadStatus): IterableIterator<ProtoNode> {
    const startIndex = this.getNodeIndexByRootAndStatus(blockRoot, payloadStatus);
    if (startIndex === undefined) {
      return;
    }

    const node = this.nodes[startIndex];
    if (node === undefined) {
      throw new ProtoArrayError({
        code: ProtoArrayErrorCode.INVALID_NODE_INDEX,
        index: startIndex,
      });
    }

    yield* this.iterateAncestorNodesFromNode(node);
  }

  /**
   * Iterate from a node backwards over ancestor nodes
   * For Gloas blocks: returns EMPTY/FULL variants (not PENDING) based on parent payload status
   * For pre-Gloas blocks: returns FULL variants
   * Handles fork transition from Gloas to pre-Gloas blocks
   */
  *iterateAncestorNodesFromNode(node: ProtoNode): IterableIterator<ProtoNode> {
    while (node.parent !== undefined) {
      const parentIndex = this.getParentNodeIndex(node);
      if (parentIndex === undefined) {
        break;
      }

      node = this.nodes[parentIndex];
      yield node;
    }
  }

  /**
   * Get all nodes from a block root backwards
   * For Gloas blocks: returns EMPTY/FULL variants (not PENDING) based on parent payload status
   * For pre-Gloas blocks: returns FULL variants
   */
  getAllAncestorNodes(blockRoot: RootHex, payloadStatus: PayloadStatus): ProtoNode[] {
    const startIndex = this.getNodeIndexByRootAndStatus(blockRoot, payloadStatus);
    if (startIndex === undefined) {
      return [];
    }

    let node = this.nodes[startIndex];
    if (node === undefined) {
      throw new ProtoArrayError({
        code: ProtoArrayErrorCode.INVALID_NODE_INDEX,
        index: startIndex,
      });
    }

    // Exclude PENDING variant from returned ancestors.
    const nodes: ProtoNode[] = [];

    if (node.payloadStatus !== PayloadStatus.PENDING) {
      nodes.push(node);
    }

    while (node.parent !== undefined) {
      const parentIndex = this.getParentNodeIndex(node);
      if (parentIndex === undefined) {
        break;
      }

      node = this.nodes[parentIndex];
      nodes.push(node);
    }

    return nodes;
  }

  /**
   * The opposite of iterateNodes.
   * iterateNodes is to find ancestor nodes of a blockRoot.
   * this is to find non-ancestor nodes of a blockRoot.
   *
   * For Gloas blocks: returns EMPTY/FULL variants (not PENDING) based on parent payload status
   * For pre-Gloas blocks: returns FULL variants
   */
  getAllNonAncestorNodes(blockRoot: RootHex, payloadStatus: PayloadStatus): ProtoNode[] {
    const startIndex = this.getNodeIndexByRootAndStatus(blockRoot, payloadStatus);
    if (startIndex === undefined) {
      return [];
    }

    let node = this.nodes[startIndex];
    if (node === undefined) {
      throw new ProtoArrayError({
        code: ProtoArrayErrorCode.INVALID_NODE_INDEX,
        index: startIndex,
      });
    }

    // For both Gloas and pre-Gloas blocks
    const result: ProtoNode[] = [];
    let nodeIndex = startIndex;
    while (node.parent !== undefined) {
      const parentIndex = this.getParentNodeIndex(node);
      if (parentIndex === undefined) {
        break;
      }

      node = this.nodes[parentIndex];
      // Collect non-ancestor nodes between current and parent
      // Filter to exclude PENDING nodes (FULL variant pre-gloas, EMPTY or FULL variant post-gloas)
      result.push(
        ...this.getNodesBetween(nodeIndex, parentIndex).filter((n) => n.payloadStatus !== PayloadStatus.PENDING)
      );
      nodeIndex = parentIndex;
    }
    // Collect remaining nodes from nodeIndex to beginning
    result.push(...this.getNodesBetween(nodeIndex, 0).filter((n) => n.payloadStatus !== PayloadStatus.PENDING));
    return result;
  }

  /**
   * Returns both ancestor and non-ancestor nodes in a single traversal.
   * For Gloas blocks: returns EMPTY/FULL variants (not PENDING) based on parent payload status
   * For pre-Gloas blocks: returns FULL variants
   */
  getAllAncestorAndNonAncestorNodes(
    blockRoot: RootHex,
    payloadStatus: PayloadStatus
  ): {ancestors: ProtoNode[]; nonAncestors: ProtoNode[]} {
    const startIndex = this.getNodeIndexByRootAndStatus(blockRoot, payloadStatus);
    if (startIndex === undefined) {
      return {ancestors: [], nonAncestors: []};
    }

    let node = this.nodes[startIndex];
    if (node === undefined) {
      throw new ProtoArrayError({
        code: ProtoArrayErrorCode.INVALID_NODE_INDEX,
        index: startIndex,
      });
    }

    const ancestors: ProtoNode[] = [];
    const nonAncestors: ProtoNode[] = [];

    // caller of this method may pass default status
    // this is the only node that we accept PENDING
    ancestors.push(node);

    let nodeIndex = startIndex;
    while (node.parent !== undefined) {
      const parentIndex = this.getParentNodeIndex(node);
      if (parentIndex === undefined) {
        break;
      }

      node = this.nodes[parentIndex];
      ancestors.push(node);

      // Collect non-ancestor nodes between current and parent
      // Filter to exclude PENDING nodes (include all FULL/EMPTY for both pre-Gloas and Gloas)
      nonAncestors.push(
        ...this.getNodesBetween(nodeIndex, parentIndex).filter((n) => n.payloadStatus !== PayloadStatus.PENDING)
      );
      nodeIndex = parentIndex;
    }

    // Collect remaining non-ancestor nodes from nodeIndex to beginning
    nonAncestors.push(...this.getNodesBetween(nodeIndex, 0).filter((n) => n.payloadStatus !== PayloadStatus.PENDING));

    return {ancestors, nonAncestors};
  }

  /**
   * Check if a block exists in the proto array
   * Uses default variant (PENDING for Gloas, FULL for pre-Gloas)
   */
  hasBlock(blockRoot: RootHex): boolean {
    return this.getDefaultNodeIndex(blockRoot) !== undefined;
  }

  /**
   * Check if a FULL payload variant (execution payload envelope) exists for this block root.
   * Returns true once the SignedExecutionPayloadEnvelope for this block has been received and processed.
   */
  hasPayload(blockRoot: RootHex): boolean {
    // we should also make sure this blockRoot is a gloas block, however we only call this function
    // starting from GLOAS_FORK_EPOCH, so we can assume the blockRoot is from gloas block
    return this.getNodeIndexByRootAndStatus(blockRoot, PayloadStatus.FULL) !== undefined;
  }

  /**
   * Return ProtoNode for blockRoot with explicit payload status
   *
   * @param blockRoot - The block root to look up
   * @param payloadStatus - The specific payload status variant (PENDING/EMPTY/FULL)
   * @returns The ProtoNode for the specified variant, or undefined if not found
   *
   * Note: Callers must explicitly specify which variant they need.
   * Use getDefaultVariant() to get the canonical variant for a block.
   */
  getNode(blockRoot: RootHex, payloadStatus: PayloadStatus): ProtoNode | undefined {
    const blockIndex = this.getNodeIndexByRootAndStatus(blockRoot, payloadStatus);
    if (blockIndex === undefined) {
      return undefined;
    }
    return this.getNodeByIndex(blockIndex);
  }

  /**
   * Return ProtoNode for the default/canonical variant in a single hash lookup
   * - Pre-Gloas blocks: the FULL variant
   * - Gloas blocks: the PENDING variant
   */
  getNodeDefaultStatus(blockRoot: RootHex): ProtoNode | undefined {
    const nodeIndex = this.getDefaultNodeIndex(blockRoot);
    if (nodeIndex === undefined) {
      return undefined;
    }
    return this.getNodeByIndex(nodeIndex);
  }

  /**
   * Return true if a block other than `excludeRoot` at `slot` was proposed by `proposerIndex`.
   * `should_apply_proposer_boost` only counts PTC-timely blocks (`ptcTimelyOnly`), `is_proposer_equivocation`
   * counts any known block.
   *
   * Iterates unique block roots (via the canonical variant) since `slot`, `proposerIndex` and
   * `ptcTimeliness` are block-level properties identical across payload-status variants.
   */
  hasEquivocatingBlock(
    proposerIndex: ValidatorIndex,
    slot: Slot,
    excludeRoot: RootHex,
    ptcTimelyOnly: boolean
  ): boolean {
    for (const root of this.indices.keys()) {
      if (root === excludeRoot) {
        continue;
      }
      const nodeIndex = this.getDefaultNodeIndex(root);
      if (nodeIndex === undefined) {
        continue;
      }
      const node = this.nodes[nodeIndex];
      if (
        node !== undefined &&
        node.slot === slot &&
        node.proposerIndex === proposerIndex &&
        (node.ptcTimeliness || !ptcTimelyOnly)
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Return MUTABLE ProtoBlock for blockRoot with explicit payload status
   *
   * @param blockRoot - The block root to look up
   * @param payloadStatus - The specific payload status variant (PENDING/EMPTY/FULL)
   * @returns The ProtoBlock for the specified variant (spreads properties), or undefined if not found
   *
   * Note: Callers must explicitly specify which variant they need.
   * Use getDefaultVariant() to get the canonical variant for a block.
   */
  getBlock(blockRoot: RootHex, payloadStatus: PayloadStatus): ProtoBlock | undefined {
    const node = this.getNode(blockRoot, payloadStatus);
    if (!node) {
      return undefined;
    }
    return {
      ...node,
    };
  }

  /**
   * Return NON-MUTABLE ProtoBlock for blockRoot with explicit payload status
   *
   * @param blockRoot - The block root to look up
   * @param payloadStatus - The specific payload status variant (PENDING/EMPTY/FULL)
   * @returns The ProtoBlock for the specified variant (does not spread properties)
   * @throws Error if block not found
   *
   * Note: Callers must explicitly specify which variant they need.
   * Use getDefaultVariant() to get the canonical variant for a block.
   */
  getBlockReadonly(blockRoot: RootHex, payloadStatus: PayloadStatus): ProtoBlock {
    const node = this.getNode(blockRoot, payloadStatus);
    if (!node) {
      throw Error(`No block for root ${blockRoot}`);
    }
    return node;
  }

  /**
   * Returns `true` if the `descendantRoot` has an ancestor with `ancestorRoot`.
   * Always returns `false` if either input roots are unknown.
   * Still returns `true` if `ancestorRoot` === `descendantRoot` and payload statuses match.
   *
   * Gloas payload-status matching: a `PENDING` ancestor matches any payload variant
   * (PENDING/EMPTY/FULL) of the same block, so this can also return `true` for the same
   * root when statuses differ (e.g. ancestor `PENDING`, descendant `EMPTY`/`FULL`).
   * `EMPTY` and `FULL` are mutually exclusive siblings and never match each other.
   */
  isDescendant(
    ancestorRoot: RootHex,
    ancestorPayloadStatus: PayloadStatus,
    descendantRoot: RootHex,
    descendantPayloadStatus: PayloadStatus
  ): boolean {
    const ancestorNode = this.getNode(ancestorRoot, ancestorPayloadStatus);
    if (!ancestorNode) {
      return false;
    }

    if (ancestorRoot === descendantRoot) {
      // The ancestor walk below starts at the parent block, so variants of the same block are compared here
      return (
        this.getNode(descendantRoot, descendantPayloadStatus) !== undefined &&
        (ancestorPayloadStatus === descendantPayloadStatus || ancestorPayloadStatus === PayloadStatus.PENDING)
      );
    }

    for (const node of this.iterateAncestorNodes(descendantRoot, descendantPayloadStatus)) {
      if (node.blockRoot === ancestorNode.blockRoot) {
        // Gloas is_ancestor: a PENDING ancestor matches any payload variant of the same block.
        return (
          node.payloadStatus === ancestorNode.payloadStatus || ancestorNode.payloadStatus === PayloadStatus.PENDING
        );
      }
      // Ancestors are iterated in decreasing slot, so once we reach the ancestor's slot
      // without a root match it cannot be in this chain.
      if (node.slot <= ancestorNode.slot) {
        return false;
      }
    }
    return false;
  }

  /**
   * Returns a common ancestor for nodeA or nodeB or null if there's none
   */
  getCommonAncestor(nodeA: ProtoNode, nodeB: ProtoNode): ProtoNode | null {
    while (true) {
      // If nodeA is higher than nodeB walk up nodeA tree
      if (nodeA.slot > nodeB.slot) {
        if (nodeA.parent === undefined) {
          return null;
        }

        nodeA = this.getNodeFromIndex(nodeA.parent);
      }

      // If nodeB is higher than nodeA walk up nodeB tree
      else if (nodeA.slot < nodeB.slot) {
        if (nodeB.parent === undefined) {
          return null;
        }

        nodeB = this.getNodeFromIndex(nodeB.parent);
      }

      // If both node trees are at the same height, if same root == common ancestor.
      // Otherwise, keep walking up until there's a match or no parent.
      else {
        if (nodeA.blockRoot === nodeB.blockRoot) {
          return nodeA;
        }

        if (nodeA.parent === undefined || nodeB.parent === undefined) {
          return null;
        }

        nodeA = this.getNodeFromIndex(nodeA.parent);
        nodeB = this.getNodeFromIndex(nodeB.parent);
      }
    }
  }

  length(): number {
    return this.indices.size;
  }

  private getNodeFromIndex(index: number): ProtoNode {
    const node = this.nodes[index];
    if (node === undefined) {
      throw new ProtoArrayError({code: ProtoArrayErrorCode.INVALID_NODE_INDEX, index});
    }
    return node;
  }

  private getNodeByIndex(blockIndex: number): ProtoNode | undefined {
    const node = this.nodes[blockIndex];
    if (node === undefined) {
      return undefined;
    }

    return node;
  }

  private getNodesBetween(upperIndex: number, lowerIndex: number): ProtoNode[] {
    const result = [];
    for (let index = upperIndex - 1; index > lowerIndex; index--) {
      const node = this.nodes[index];
      if (node === undefined) {
        throw new ProtoArrayError({
          code: ProtoArrayErrorCode.INVALID_NODE_INDEX,
          index,
        });
      }
      result.push(node);
    }
    return result;
  }
}

function malformedSnapshot(reason: string): ForkChoiceSnapshotError {
  return new ForkChoiceSnapshotError({code: ForkChoiceSnapshotErrorCode.MALFORMED, reason});
}
