import {ChainConfig, ChainForkConfig} from "@lodestar/config";
import {
  IForkChoice,
  ProtoBlock,
  getFinalizedExecutionBlockHash,
  getSafeExecutionBlockHash,
} from "@lodestar/fork-choice";
import {
  BUILDER_INDEX_SELF_BUILD,
  ForkName,
  ForkPostBellatrix,
  ForkPostCapella,
  ForkPostDeneb,
  ForkPostFulu,
  ForkPostGloas,
  ForkPreGloas,
  ForkPreIzar,
  ForkSeq,
  XMSS_SIGNATURE_SIZE,
  isForkPostAltair,
  isForkPostBellatrix,
  isForkPostGloas,
  isForkPostHeze,
  isForkPostIzar,
} from "@lodestar/params";
import {
  G2_POINT_AT_INFINITY,
  IBeaconStateView,
  type IBeaconStateViewBellatrix,
  type IBeaconStateViewGloas,
  computeEpochAtSlot,
  computeTimeAtSlot,
  getExpectedGasLimit,
  isStatePostBellatrix,
  isStatePostCapella,
  isStatePostGloas,
} from "@lodestar/state-transition";
import {
  BLSPubkey,
  BLSSignature,
  BeaconBlock,
  BeaconBlockBody,
  BlindedBeaconBlock,
  BlindedBeaconBlockBody,
  BlobsBundle,
  Bytes32,
  ExecutionPayload,
  ExecutionPayloadHeader,
  ExecutionRequests,
  Root,
  RootHex,
  SSEPayloadAttributes,
  Slot,
  ValidatorIndex,
  Wei,
  altair,
  bellatrix,
  capella,
  deneb,
  electra,
  fulu,
  gloas,
  izar,
  ssz,
  sszTypesFor,
} from "@lodestar/types";
import {
  GWEI_TO_WEI,
  Logger,
  byteArrayEquals,
  fromHex,
  isAdversarialSlot,
  prettyGweiToEth,
  prettyWeiToEth,
  sleep,
  toHex,
  toPubkeyHex,
  toRootHex,
} from "@lodestar/utils";
import {ZERO_HASH_HEX} from "../../constants/index.js";
import {numToQuantity} from "../../execution/engine/utils.js";
import {IExecutionBuilder, PayloadAttributes, PayloadId} from "../../execution/index.js";
import {getShufflingDependentRoot} from "../../util/dependentRoot.js";
import {fromGraffitiBytes} from "../../util/graffiti.js";
import {kzg} from "../../util/kzg.js";
import {BeaconProposerCache} from "../beaconProposerCache.js";
import type {BeaconChain} from "../chain.js";
import {ForkChoiceExecutionEngine} from "../forkChoiceExecutionEngine.js";
import {CommonBlockBody} from "../interface.js";
import {ProposerPreferencesPool} from "../opPools/index.js";
import type {OrbitBuild, OrbitProposal} from "../pq/telemetry/index.js";
import {validateBlobsAndKzgCommitments, validateCellsAndKzgCommitments} from "./validateBlobsAndKzgCommitments.js";

// Time to provide the EL to generate a payload from new payload id
const PAYLOAD_GENERATION_TIME_MS = 500;

export enum PayloadPreparationType {
  Fresh = "Fresh",
  Cached = "Cached",
  Reorged = "Reorged",
  Blinded = "Blinded",
}

/**
 * Block production steps tracked in metrics
 */
export enum BlockProductionStep {
  proposerSlashing = "proposerSlashing",
  attesterSlashings = "attesterSlashings",
  voluntaryExits = "voluntaryExits",
  blsToExecutionChanges = "blsToExecutionChanges",
  attestations = "attestations",
  syncAggregate = "syncAggregate",
  executionPayload = "executionPayload",
}

export type BlockAttributes = {
  orbitProposal?: OrbitProposal;
  orbitBuild?: OrbitBuild;
  randaoReveal: BLSSignature;
  graffiti: Bytes32;
  slot: Slot;
  parentBlock: ProtoBlock;
  // the state of parentBlock processed to slot
  parentState: IBeaconStateView;
  // parentStateWithPayload is the same as parentState for pre-gloas or if building on EMPTY
  parentStateWithPayload: IBeaconStateView;
  // Parent's execution requests, undefined pre-gloas.
  parentExecutionRequests?: ExecutionRequests<ForkPostGloas>;
  feeRecipient?: string;
  /** Verify that a locally produced execution payload uses `feeRecipient`. */
  strictFeeRecipientCheck?: boolean;
  /** When provided, build block with this builder bid instead of a self-build bid */
  builderBid?: gloas.SignedExecutionPayloadBid;
};

export enum BlockType {
  Full = "Full",
  Blinded = "Blinded",
}
export type AssembledBodyType<T extends BlockType> = T extends BlockType.Full
  ? BeaconBlockBody
  : BlindedBeaconBlockBody;
export type AssembledBlockType<T extends BlockType> = T extends BlockType.Full ? BeaconBlock : BlindedBeaconBlock;

export type ProduceFullGloas = {
  type: BlockType.Full;
  fork: ForkPostGloas;
  executionPayload: ExecutionPayload<ForkPostGloas>;
  executionRequests: ExecutionRequests<ForkPostGloas>;
  blobsBundle: BlobsBundle<ForkPostGloas>;
  cells: fulu.Cell[][];
  parentBlockRoot: Root;
};
export type ProduceFullFulu = {
  type: BlockType.Full;
  fork: ForkPostFulu;
  executionPayload: ExecutionPayload<ForkPostFulu>;
  blobsBundle: BlobsBundle<ForkPostFulu>;
  cells: fulu.Cell[][];
};
export type ProduceFullDeneb = {
  type: BlockType.Full;
  fork: ForkName.deneb | ForkName.electra;
  executionPayload: ExecutionPayload<ForkPostDeneb>;
  blobsBundle: BlobsBundle<ForkPostDeneb>;
};
export type ProduceFullBellatrix = {
  type: BlockType.Full;
  fork: ForkName.bellatrix | ForkName.capella;
  executionPayload: ExecutionPayload<ForkPostBellatrix>;
};
export type ProduceFullPhase0 = {
  type: BlockType.Full;
  fork: ForkName.phase0 | ForkName.altair;
};
export type ProduceBlinded = {
  type: BlockType.Blinded;
  fork: ForkName;
};

// The results of block production returned by `produceBlockBody`
// The types are defined separately so typecasting can be used

/** The result of local block production, everything that's not the block itself */
export type ProduceResult =
  | ProduceFullGloas
  | ProduceFullFulu
  | ProduceFullDeneb
  | ProduceFullBellatrix
  | ProduceFullPhase0
  | ProduceBlinded;

export async function produceBlockBody<T extends BlockType>(
  this: BeaconChain,
  blockType: T,
  blockAttr: BlockAttributes & {
    proposerIndex: ValidatorIndex;
    proposerPubKey: BLSPubkey;
    commonBlockBodyPromise: Promise<CommonBlockBody>;
  }
): Promise<{
  body: AssembledBodyType<T>;
  produceResult: ProduceResult;
  executionPayloadValue: Wei;
  shouldOverrideBuilder?: boolean;
}> {
  const {
    slot: blockSlot,
    feeRecipient: requestedFeeRecipient,
    strictFeeRecipientCheck,
    parentBlock,
    proposerIndex,
    proposerPubKey,
    commonBlockBodyPromise,
    builderBid,
    parentState,
    parentStateWithPayload,
    parentExecutionRequests,
  } = blockAttr;
  let executionPayloadValue: Wei;
  let blockBody: AssembledBodyType<T>;
  const parentBlockRoot = fromHex(parentBlock.blockRoot);
  // even though shouldOverrideBuilder is relevant for the engine response, for simplicity of typing
  // we just return it undefined for the builder which anyway doesn't get consumed downstream
  let shouldOverrideBuilder: boolean | undefined;
  const fork = this.config.getForkName(blockSlot);
  const produceResult = {
    type: blockType,
    fork,
  } as ProduceResult;

  const logMeta: Record<string, string | number | bigint> = {
    fork,
    blockType,
    slot: blockSlot,
  };
  this.logger.verbose("Producing beacon block body", logMeta);
  const isAdversarial = isAdversarialSlot(this.opts?.adversarialActiveSlots, blockSlot);

  if (builderBid !== undefined) {
    if (!isStatePostGloas(parentState)) {
      throw new Error(`Expected Gloas state for builder bid block production slot=${blockSlot}`);
    }
    if (parentExecutionRequests === undefined) {
      throw new Error(`Expected parentExecutionRequests for gloas block production slot=${blockSlot}`);
    }

    const isExtendingPayload = byteArrayEquals(
      builderBid.message.parentBlockHash,
      parentState.latestExecutionPayloadBid.blockHash
    );
    executionPayloadValue = (BigInt(builderBid.message.value) + builderBid.message.executionPayment) * GWEI_TO_WEI;

    const commonBlockBody = await commonBlockBodyPromise;
    const gloasBody = Object.assign({}, commonBlockBody) as BeaconBlockBody<ForkPostGloas & ForkPreIzar>;
    gloasBody.signedExecutionPayloadBid = builderBid;
    // Izar blocks carry no payload attestations
    if (!isForkPostIzar(fork)) {
      // ADVERSARIAL (devnet test only): when the bid does NOT extend the parent payload (building on the
      // EMPTY parent variant, i.e. reorging it), withhold the parent slot's PTC attestations, the
      // very votes proving the orphaned payload was timely. Consumers that tally timeliness from the
      // on-chain aggregate bits (e.g. Prysm) then fall back to their gossip-only count (< quorum) and
      // follow the reorg instead of rejecting it.
      gloasBody.payloadAttestations =
        isAdversarial && this.opts?.adversarialReorgOmitPtcAttestations && !isExtendingPayload
          ? []
          : this.payloadAttestationPool.getPayloadAttestationsForBlock(parentBlock.blockRoot, blockSlot - 1);
    }
    // parentExecutionRequests fetched once by the entrypoint (isExtendingPayload aligns with the
    // build-on-full decision used to select this bid; default value when building on an empty parent)
    gloasBody.parentExecutionRequests = parentExecutionRequests;
    blockBody = gloasBody as AssembledBodyType<T>;

    this.logger.verbose("Produced block with builder bid", {
      slot: blockSlot,
      builderIndex: builderBid.message.builderIndex,
      bidValue: prettyGweiToEth(builderBid.message.value),
      parentBlockHash: toRootHex(builderBid.message.parentBlockHash),
      parentBlockRoot: toRootHex(builderBid.message.parentBlockRoot),
      blockHash: toRootHex(builderBid.message.blockHash),
      isExtendingPayload,
    });
  } else if (isForkPostGloas(fork)) {
    if (!isStatePostGloas(parentState)) {
      throw new Error(`Expected Gloas state for Gloas block production slot=${blockSlot}`);
    }
    if (parentExecutionRequests === undefined) {
      throw new Error(`Expected parentExecutionRequests for gloas block production slot=${blockSlot}`);
    }

    // TODO GLOAS: support non self-building here, the block type differentiation between
    // full and blinded no longer makes sense in gloas, it might be a good idea to move
    // this into a completely separate function and have pre/post gloas more separated
    const safeBlockHash = getSafeExecutionBlockHash(this.forkChoice, this.logger);
    const finalizedBlockHash = getFinalizedExecutionBlockHash(this.forkChoice);
    const {feeRecipient, feeRecipientType} = getProposerFeeRecipient(
      requestedFeeRecipient,
      getPooledProposerPreferences(this, blockSlot, parentBlock.blockRoot),
      this.beaconProposerCache,
      proposerIndex
    );
    Object.assign(logMeta, {feeRecipientType, feeRecipient});

    const endExecutionPayload = this.metrics?.executionBlockProductionTimeSteps.startTimer();

    // Get execution payload from EL
    let parentBlockHash: Bytes32;
    const stateAfterParentPayload = parentStateWithPayload as IBeaconStateViewGloas;
    // Spec: should_build_on_full(store, head, slot), decided by the caller when applying the parent payload
    const isBuildingOnFull = byteArrayEquals(
      stateAfterParentPayload.latestBlockHash,
      parentState.latestExecutionPayloadBid.blockHash
    );
    if (isBuildingOnFull) {
      parentBlockHash = parentState.latestExecutionPayloadBid.blockHash;
    } else {
      parentBlockHash = parentState.latestExecutionPayloadBid.parentBlockHash;
    }
    const prepareRes = await prepareExecutionPayload(
      this,
      this.logger,
      fork,
      parentBlockRoot,
      parentBlockHash,
      safeBlockHash,
      finalizedBlockHash ?? ZERO_HASH_HEX,
      stateAfterParentPayload,
      feeRecipient
    );

    const {prepType, payloadId, preparedAtMs} = prepareRes;
    Object.assign(logMeta, {executionPayloadPrepType: prepType});

    this.logger.verbose("Prepared execution payload from engine", {
      slot: blockSlot,
      parentBlockRoot: toRootHex(parentBlockRoot),
      parentBlockHash: toRootHex(parentBlockHash),
      feeRecipient,
      prepType,
      payloadId,
      isBuildingOnFull,
    });

    await waitForPayloadGeneration(preparedAtMs);

    this.logger.verbose("Fetching execution payload from engine", {slot: blockSlot, payloadId});
    const payloadRes = await this.executionEngine.getPayload(fork, payloadId);

    endExecutionPayload?.({step: BlockProductionStep.executionPayload});

    const {executionPayload, blobsBundle, executionRequests} = payloadRes;
    executionPayloadValue = payloadRes.executionPayloadValue;
    shouldOverrideBuilder = payloadRes.shouldOverrideBuilder;

    if (
      strictFeeRecipientCheck &&
      requestedFeeRecipient &&
      !byteArrayEquals(executionPayload.feeRecipient, fromHex(requestedFeeRecipient))
    ) {
      throw Error(
        `Invalid feeRecipient set in engine payload expected=${requestedFeeRecipient} actual=${toHex(executionPayload.feeRecipient)}`
      );
    }

    if (blobsBundle === undefined) {
      throw Error(`Missing blobsBundle response from getPayload at fork=${fork}`);
    }
    if (executionRequests === undefined) {
      throw Error(`Missing executionRequests response from getPayload at fork=${fork}`);
    }

    const cells = blobsBundle.blobs.map((blob) => kzg.computeCells(blob));
    if (this.opts.sanityCheckExecutionEngineBlobs) {
      await validateCellsAndKzgCommitments(blobsBundle.commitments, blobsBundle.proofs, cells);
    }

    // ADVERSARIAL (devnet test only): set the self-built bid's block_hash equal to its parent_block_hash
    // and withhold the payload (pair with --adversarial.withhold.executionPayload). The committed
    // block_hash can never match a real execution payload, so the payload is never verified, and every
    // honest child inherits a parent_block_hash equal to this bid's block_hash. Because
    // block_hash == parent_block_hash, the honest child's state transition takes the FULL branch of
    // process_parent_execution_payload and asserts
    //   hash_tree_root(child.parentExecutionRequests) == this bid's execution_requests_root.
    // The honest child builds on the EMPTY parent, so it supplies EMPTY parentExecutionRequests. Two
    // variants, selected by which flag is set (stall wins if both are):
    //  - Stall (adversarialBidBlockHashEqualsParentStall): commit a NON-EMPTY sentinel requests root.
    //    The assert fails, so no child of this block can be produced or imported (spec-literal clients
    //    reject even earlier: on_block asserts is_payload_verified for a FULL parent, which never holds
    //    for a withheld payload). The branch stalls until reorged out. A sentinel is used rather than
    //    the real payload's requests root because a payload with zero execution requests hashes to the
    //    empty root, collapsing into the misclassification case below.
    //  - Misclassify (adversarialBidBlockHashEqualsParentMisclassify): commit the EMPTY requests root.
    //    The assert passes, so the honest child IMPORTS but silently misclassifies the withheld parent
    //    as FULL, mis-settling its builder payment, availability bit, and withdrawals batch.
    // See EPBS_ADVERSARIAL_FEATURES.md #1b.
    const bidStall = isAdversarial && this.opts?.adversarialBidBlockHashEqualsParentStall === true;
    const bidMisclassify = isAdversarial && this.opts?.adversarialBidBlockHashEqualsParentMisclassify === true;
    const bidBlockHashEqualsParent = bidStall || bidMisclassify;
    const bidBlockHash = bidBlockHashEqualsParent ? parentBlockHash : executionPayload.blockHash;
    const bidExecutionRequestsRoot = bidStall
      ? new Uint8Array(32).fill(0xff)
      : bidMisclassify
        ? sszTypesFor(fork).ExecutionRequests.hashTreeRoot(sszTypesFor(fork).ExecutionRequests.defaultValue())
        : sszTypesFor(fork).ExecutionRequests.hashTreeRoot(executionRequests as ExecutionRequests<ForkPostGloas>);
    if (bidBlockHashEqualsParent) {
      this.logger.warn(`ADVERSARIAL: bid.blockHashEqualsParent${bidStall ? "Stall" : "Misclassify"}`, {
        slot: blockSlot,
        parentRoot: parentBlock.blockRoot,
        parentBlockHash: toRootHex(parentBlockHash),
        realBlockHash: toRootHex(executionPayload.blockHash),
        bidExecutionRequestsRoot: toRootHex(bidExecutionRequestsRoot),
      });
    }
    // Create self-build execution payload bid
    const bid: gloas.ExecutionPayloadBid = {
      parentBlockHash,
      parentBlockRoot,
      blockHash: bidBlockHash,
      prevRandao: parentState.getRandaoMix(parentState.epoch),
      feeRecipient: executionPayload.feeRecipient,
      gasLimit: BigInt(executionPayload.gasLimit),
      builderIndex: BUILDER_INDEX_SELF_BUILD,
      slot: blockSlot,
      value: 0,
      executionPayment: 0n,
      blobKzgCommitments: blobsBundle.commitments,
      executionRequestsRoot: bidExecutionRequestsRoot,
    };
    const signedBid: gloas.SignedExecutionPayloadBid = {
      message: bid,
      // A self-build bid carries the empty XMSSSignature from Izar
      signature: isForkPostIzar(fork) ? new Uint8Array(XMSS_SIGNATURE_SIZE) : G2_POINT_AT_INFINITY,
    };

    const commonBlockBody = await commonBlockBodyPromise;
    const gloasBody = Object.assign({}, commonBlockBody) as BeaconBlockBody<ForkPostGloas & ForkPreIzar>;
    gloasBody.signedExecutionPayloadBid = signedBid;
    // Izar blocks carry no payload attestations
    if (!isForkPostIzar(fork)) {
      // ADVERSARIAL (devnet test only): withhold the reorged slot's PTC attestations when building on the
      // EMPTY parent variant (see note in the builder-bid branch above).
      gloasBody.payloadAttestations =
        isAdversarial && this.opts?.adversarialReorgOmitPtcAttestations && !isBuildingOnFull
          ? []
          : this.payloadAttestationPool.getPayloadAttestationsForBlock(parentBlock.blockRoot, blockSlot - 1);
    }
    // parentExecutionRequests fetched once by the entrypoint (default value when building on an empty parent)
    gloasBody.parentExecutionRequests = parentExecutionRequests;
    blockBody = gloasBody as AssembledBodyType<T>;

    // Store execution payload data required to construct execution payload envelope later
    const gloasResult = produceResult as ProduceFullGloas;
    gloasResult.executionPayload = executionPayload as ExecutionPayload<ForkPostGloas>;
    gloasResult.executionRequests = executionRequests as ExecutionRequests<ForkPostGloas>;
    gloasResult.blobsBundle = blobsBundle;
    gloasResult.cells = cells;
    gloasResult.parentBlockRoot = fromHex(parentBlock.blockRoot);

    const fetchedTime = Date.now() / 1000 - computeTimeAtSlot(this.config, blockSlot, this.genesisTime);
    this.metrics?.blockPayload.payloadFetchedTime.observe({prepType}, fetchedTime);
    this.logger.verbose("Produced block with self-build bid", {
      slot: blockSlot,
      executionPayloadValue: prettyWeiToEth(executionPayloadValue),
      prepType,
      payloadId,
      fetchedTime,
      executionBlockHash: toRootHex(executionPayload.blockHash),
      blobs: blobsBundle.commitments.length,
      gasLimit: executionPayload.gasLimit,
    });

    Object.assign(logMeta, {
      transactions: executionPayload.transactions.length,
      blobs: blobsBundle.commitments.length,
      shouldOverrideBuilder,
    });
  } else if (isForkPostBellatrix(fork)) {
    if (!isStatePostBellatrix(parentState)) {
      throw new Error("Expected Bellatrix state for execution block production");
    }

    const safeBlockHash = getSafeExecutionBlockHash(this.forkChoice, this.logger);
    const finalizedBlockHash = getFinalizedExecutionBlockHash(this.forkChoice);
    const {feeRecipient, feeRecipientType} = getProposerFeeRecipient(
      requestedFeeRecipient,
      null,
      this.beaconProposerCache,
      proposerIndex
    );
    Object.assign(logMeta, {feeRecipientType, feeRecipient});

    if (blockType === BlockType.Blinded) {
      if (!this.executionBuilder) throw Error("External builder not configured");
      const executionBuilder = this.executionBuilder;

      const builderPromise = (async () => {
        const endExecutionPayloadHeader = this.metrics?.builderBlockProductionTimeSteps.startTimer();
        // This path will not be used in the production, but is here just for merge mock
        // tests because merge-mock requires an fcU to be issued prior to fetch payload
        // header.
        if (executionBuilder.issueLocalFcUWithFeeRecipient !== undefined) {
          await prepareExecutionPayload(
            this,
            this.logger,
            fork,
            parentBlockRoot,
            parentState.latestExecutionPayloadHeader.blockHash,
            safeBlockHash,
            finalizedBlockHash ?? ZERO_HASH_HEX,
            parentState,
            executionBuilder.issueLocalFcUWithFeeRecipient
          );
        }

        // For MeV boost integration, this is where the execution header will be
        // fetched from the payload id and a blinded block will be produced instead of
        // fullblock for the validator to sign
        this.logger.verbose("Fetching execution payload header from builder", {
          slot: blockSlot,
          proposerPubKey: toHex(proposerPubKey),
        });
        const headerRes = await prepareExecutionPayloadHeader(this, fork, parentState, proposerPubKey);

        endExecutionPayloadHeader?.({
          step: BlockProductionStep.executionPayload,
        });

        return headerRes;
      })();

      const [builderRes, commonBlockBody] = await Promise.all([builderPromise, commonBlockBodyPromise]);
      blockBody = Object.assign({}, commonBlockBody) as AssembledBodyType<BlockType.Blinded>;

      (blockBody as BlindedBeaconBlockBody).executionPayloadHeader = builderRes.header;
      executionPayloadValue = builderRes.executionPayloadValue;

      const fetchedTime = Date.now() / 1000 - computeTimeAtSlot(this.config, blockSlot, this.genesisTime);
      const prepType = PayloadPreparationType.Blinded;
      this.metrics?.blockPayload.payloadFetchedTime.observe({prepType}, fetchedTime);
      this.logger.verbose("Fetched execution payload header from builder", {
        slot: blockSlot,
        executionPayloadValue: prettyWeiToEth(executionPayloadValue),
        prepType,
        fetchedTime,
      });

      const targetGasLimit = executionBuilder.getValidatorRegistration(proposerPubKey)?.gasLimit;
      if (!targetGasLimit) {
        // This should only happen if cache was cleared due to restart of beacon node
        this.logger.warn("Failed to get validator registration, could not check header gas limit", {
          slot: blockSlot,
          proposerIndex,
          proposerPubKey: toPubkeyHex(proposerPubKey),
        });
      } else {
        const headerGasLimit = builderRes.header.gasLimit;
        const parentGasLimit = parentState.latestExecutionPayloadHeader.gasLimit;
        const expectedGasLimit = getExpectedGasLimit(parentGasLimit, targetGasLimit);

        const lowerBound = Math.min(parentGasLimit, expectedGasLimit);
        const upperBound = Math.max(parentGasLimit, expectedGasLimit);

        if (headerGasLimit < lowerBound || headerGasLimit > upperBound) {
          throw Error(
            `Header gas limit ${headerGasLimit} is outside of acceptable range [${lowerBound}, ${upperBound}]`
          );
        }

        if (headerGasLimit !== expectedGasLimit) {
          this.logger.warn("Header gas limit does not match expected value", {
            slot: blockSlot,
            headerGasLimit,
            expectedGasLimit,
            parentGasLimit,
            targetGasLimit,
          });
        }
      }

      const {blobKzgCommitments, executionRequests} = builderRes;
      if (blobKzgCommitments === undefined) {
        throw Error(`Invalid builder getHeader response for fork=${fork}, missing blobKzgCommitments`);
      }

      (blockBody as BlindedBeaconBlockBody<ForkName.fulu>).blobKzgCommitments = blobKzgCommitments;
      Object.assign(logMeta, {blobs: blobKzgCommitments.length});

      if (executionRequests === undefined) {
        throw Error(`Invalid builder getHeader response for fork=${fork}, missing executionRequests`);
      }
      (blockBody as BlindedBeaconBlockBody<ForkName.fulu>).executionRequests = executionRequests;
    }

    // blockType === BlockType.Full
    else {
      // enginePromise only supports pre-gloas
      const enginePromise = (async () => {
        const endExecutionPayload = this.metrics?.executionBlockProductionTimeSteps.startTimer();

        this.logger.verbose("Preparing execution payload from engine", {
          slot: blockSlot,
          parentBlockRoot: toRootHex(parentBlockRoot),
          feeRecipient,
        });
        // https://github.com/ethereum/consensus-specs/blob/v1.6.1/specs/deneb/validator.md#constructing-the-beaconblockbody
        const prepareRes = await prepareExecutionPayload(
          this,
          this.logger,
          fork,
          parentBlockRoot,
          parentState.latestExecutionPayloadHeader.blockHash,
          safeBlockHash,
          finalizedBlockHash ?? ZERO_HASH_HEX,
          parentState,
          feeRecipient
        );

        const {prepType, payloadId, preparedAtMs} = prepareRes;
        Object.assign(logMeta, {executionPayloadPrepType: prepType});

        await waitForPayloadGeneration(preparedAtMs);

        this.logger.verbose("Fetching execution payload from engine", {slot: blockSlot, payloadId});
        const payloadRes = await this.executionEngine.getPayload(fork, payloadId);

        endExecutionPayload?.({
          step: BlockProductionStep.executionPayload,
        });

        return {...prepareRes, ...payloadRes};
      })().catch((e) => {
        this.metrics?.blockPayload.payloadFetchErrors.inc();
        throw e;
      });

      const [engineRes, commonBlockBody] = await Promise.all([enginePromise, commonBlockBodyPromise]);
      blockBody = Object.assign({}, commonBlockBody) as AssembledBodyType<BlockType.Blinded>;

      {
        const {prepType, payloadId, executionPayload, blobsBundle, executionRequests} = engineRes;
        shouldOverrideBuilder = engineRes.shouldOverrideBuilder;

        (blockBody as BeaconBlockBody<ForkPostBellatrix & ForkPreGloas>).executionPayload = executionPayload;
        (produceResult as ProduceFullBellatrix).executionPayload = executionPayload;
        executionPayloadValue = engineRes.executionPayloadValue;
        Object.assign(logMeta, {transactions: executionPayload.transactions.length, shouldOverrideBuilder});

        const fetchedTime = Date.now() / 1000 - computeTimeAtSlot(this.config, blockSlot, this.genesisTime);
        this.metrics?.blockPayload.payloadFetchedTime.observe({prepType}, fetchedTime);
        this.logger.verbose("Fetched execution payload from engine", {
          slot: blockSlot,
          executionPayloadValue: prettyWeiToEth(executionPayloadValue),
          prepType,
          payloadId,
          fetchedTime,
          executionHeadBlockHash: toRootHex(engineRes.executionPayload.blockHash),
        });
        if (executionPayload.transactions.length === 0) {
          this.metrics?.blockPayload.emptyPayloads.inc({prepType});
        }

        if (ForkSeq[fork] >= ForkSeq.fulu) {
          if (blobsBundle === undefined) {
            throw Error(`Missing blobsBundle response from getPayload at fork=${fork}`);
          }
          // NOTE: Even though the fulu.BlobsBundle type is superficially the same as deneb.BlobsBundle, it is NOT.
          // In fulu, proofs are _cell_ proofs, vs in deneb they are _blob_ proofs.

          const timer = this?.metrics?.peerDas.dataColumnSidecarComputationTime.startTimer();
          const cells = blobsBundle.blobs.map((blob) => kzg.computeCells(blob));
          timer?.();
          if (this.opts.sanityCheckExecutionEngineBlobs) {
            const validationTimer = this.metrics?.peerDas.kzgVerificationDataColumnBatchTime.startTimer();
            try {
              await validateCellsAndKzgCommitments(blobsBundle.commitments, blobsBundle.proofs, cells);
            } finally {
              validationTimer?.();
            }
          }

          (blockBody as deneb.BeaconBlockBody).blobKzgCommitments = blobsBundle.commitments;
          (produceResult as ProduceFullFulu).blobsBundle = blobsBundle;
          (produceResult as ProduceFullFulu).cells = cells;

          Object.assign(logMeta, {blobs: blobsBundle.commitments.length});
        } else if (ForkSeq[fork] >= ForkSeq.deneb) {
          if (blobsBundle === undefined) {
            throw Error(`Missing blobsBundle response from getPayload at fork=${fork}`);
          }

          if (this.opts.sanityCheckExecutionEngineBlobs) {
            await validateBlobsAndKzgCommitments(blobsBundle.commitments, blobsBundle.proofs, blobsBundle.blobs);
          }

          (blockBody as deneb.BeaconBlockBody).blobKzgCommitments = blobsBundle.commitments;
          (produceResult as ProduceFullDeneb).blobsBundle = blobsBundle;

          Object.assign(logMeta, {blobs: blobsBundle.commitments.length});
        }

        if (ForkSeq[fork] >= ForkSeq.electra) {
          if (executionRequests === undefined) {
            throw Error(`Missing executionRequests response from getPayload at fork=${fork}`);
          }
          (blockBody as electra.BeaconBlockBody).executionRequests = executionRequests;
        }
      }
    }
  } else {
    const commonBlockBody = await commonBlockBodyPromise;
    blockBody = Object.assign({}, commonBlockBody) as AssembledBodyType<T>;
    executionPayloadValue = BigInt(0);
  }

  const {graffiti, attestations, attesterSlashings, proposerSlashings} = blockBody;

  Object.assign(logMeta, {
    graffiti: fromGraffitiBytes(graffiti),
    attestations: attestations.length,
    attesterSlashings: attesterSlashings.length,
    proposerSlashings: proposerSlashings.length,
  });

  // Izar bodies have no exits, sync aggregate, BLS changes or payload attestations
  const isPostIzar = isForkPostIzar(fork);
  if (!isPostIzar) {
    Object.assign(logMeta, {voluntaryExits: blockBody.voluntaryExits.length});
  }

  if (isForkPostAltair(fork) && !isPostIzar) {
    const {syncAggregate} = blockBody as altair.BeaconBlockBody;
    Object.assign(logMeta, {
      syncAggregateParticipants: syncAggregate.syncCommitteeBits.getTrueBitIndexes().length,
    });
  }

  if (ForkSeq[fork] >= ForkSeq.gloas) {
    if (!isPostIzar) {
      const {blsToExecutionChanges, payloadAttestations} = blockBody as BeaconBlockBody<ForkPostGloas & ForkPreIzar>;
      Object.assign(logMeta, {
        blsToExecutionChanges: blsToExecutionChanges.length,
        payloadAttestations: payloadAttestations.length,
      });
    }
  } else if (ForkSeq[fork] >= ForkSeq.capella) {
    const {blsToExecutionChanges, executionPayload} = blockBody as BeaconBlockBody<ForkPostCapella & ForkPreGloas>;
    Object.assign(logMeta, {
      blsToExecutionChanges: blsToExecutionChanges.length,
    });

    // withdrawals are only available in full body
    if (blockType === BlockType.Full) {
      Object.assign(logMeta, {
        withdrawals: executionPayload.withdrawals.length,
      });
    }
  }

  Object.assign(logMeta, {executionPayloadValue: prettyWeiToEth(executionPayloadValue)});
  this.logger.verbose("Produced beacon block body", logMeta);

  return {body: blockBody as AssembledBodyType<T>, produceResult, executionPayloadValue, shouldOverrideBuilder};
}

/**
 * Produce ExecutionPayload for post-merge.
 */
export async function prepareExecutionPayload(
  chain: {
    executionEngine: ForkChoiceExecutionEngine;
    config: ChainForkConfig;
    forkChoice: IForkChoice;
    proposerPreferencesPool: ProposerPreferencesPool;
  },
  logger: Logger,
  fork: ForkPostBellatrix,
  parentBlockRoot: Root,
  parentBlockHash: Bytes32,
  safeBlockHash: RootHex,
  finalizedBlockHash: RootHex,
  /**
   * Post-gloas, when extending a full parent, callers must apply
   * parent execution payload first (see `withParentPayloadApplied`).
   */
  state: IBeaconStateViewBellatrix,
  suggestedFeeRecipient: string,
  /** Attributes already computed for the same state and fee recipient, e.g. for the SSE event */
  payloadAttributes?: PayloadAttributes
): Promise<{prepType: PayloadPreparationType; payloadId: PayloadId; preparedAtMs: number}> {
  const timestamp = computeTimeAtSlot(chain.config, state.slot, state.genesisTime);
  const prevRandao = state.getRandaoMix(state.epoch);

  const payloadIdCached = chain.executionEngine.payloadIdCache.get({
    headBlockHash: toRootHex(parentBlockHash),
    timestamp: numToQuantity(timestamp),
    prevRandao: toHex(prevRandao),
    suggestedFeeRecipient,
  });

  // prepareExecutionPayload will throw error via notifyForkchoiceUpdate if
  // the EL returns Syncing on this request to prepare a payload
  // TODO: Handle only this case, DO NOT put a generic try / catch that discards all errors
  let payloadId: PayloadId | null;
  let preparedAtMs: number;
  let prepType: PayloadPreparationType;

  if (payloadIdCached) {
    ({payloadId, preparedAtMs} = payloadIdCached);
    prepType = PayloadPreparationType.Cached;
  } else {
    // If there was a payload assigned to this timestamp, it would imply that there some sort
    // of payload reorg, i.e. head, fee recipient or any other fcu param changed
    if (chain.executionEngine.payloadIdCache.hasPayload({timestamp: numToQuantity(timestamp)})) {
      prepType = PayloadPreparationType.Reorged;
    } else {
      prepType = PayloadPreparationType.Fresh;
    }

    const attributes: PayloadAttributes =
      payloadAttributes ??
      preparePayloadAttributes(fork, chain, {
        prepareState: state,
        prepareSlot: state.slot,
        parentBlockRoot,
        parentBlockHash,
        feeRecipient: suggestedFeeRecipient,
      });

    payloadId = await chain.executionEngine.notifyForkchoiceUpdate(
      fork,
      toRootHex(parentBlockRoot),
      toRootHex(parentBlockHash),
      safeBlockHash,
      finalizedBlockHash,
      attributes
    );
    preparedAtMs = performance.now();
    logger.verbose("Prepared payload id from execution engine", {payloadId});
  }

  // Should never happen, notifyForkchoiceUpdate() with payload attributes always
  // returns payloadId
  if (payloadId === null) {
    throw Error("notifyForkchoiceUpdate returned payloadId null");
  }

  // We are only returning payloadId here because prepareExecutionPayload is also called from
  // prepareNextSlot, which is an advance call to execution engine to start building payload
  // Actual payload isn't produced till getPayload is called.
  return {payloadId, prepType, preparedAtMs};
}

/**
 * Give the engine PAYLOAD_GENERATION_TIME_MS since the payload was requested before fetching it. A payload prepared
 * in advance usually had seconds, one prepared or re-prepared right before the slot gets the same time as a fresh one.
 *
 * The pitfalls of this delay have been put forward here, but 500ms delay for block proposal
 * seems marginal even with unhealthy network
 *
 * See: https://discord.com/channels/595666850260713488/892088344438255616/1009882079632314469
 */
async function waitForPayloadGeneration(preparedAtMs: number): Promise<void> {
  const remainingMs = PAYLOAD_GENERATION_TIME_MS - (performance.now() - preparedAtMs);
  if (remainingMs > 0) {
    await sleep(remainingMs);
  }
}

async function prepareExecutionPayloadHeader(
  chain: {
    executionBuilder?: IExecutionBuilder;
    config: ChainForkConfig;
  },
  fork: ForkPostBellatrix,
  state: IBeaconStateViewBellatrix,
  proposerPubKey: BLSPubkey
): Promise<{
  header: ExecutionPayloadHeader;
  executionPayloadValue: Wei;
  blobKzgCommitments?: deneb.BlobKZGCommitments;
  executionRequests?: electra.ExecutionRequests;
}> {
  if (!chain.executionBuilder) {
    throw Error("executionBuilder required");
  }

  const parentHash = state.latestExecutionPayloadHeader.blockHash;
  return chain.executionBuilder.getHeader(fork, state.slot, parentHash, proposerPubKey);
}

export function getPayloadAttributesForSSE(
  fork: ForkPostBellatrix,
  chain: {
    config: ChainForkConfig;
    forkChoice: IForkChoice;
    proposerPreferencesPool: ProposerPreferencesPool;
  },
  {
    prepareState,
    prepareSlot,
    parentBlockRoot,
    parentBlockHash,
    safeBlockHash,
    finalizedBlockHash,
    feeRecipient,
  }: {
    /**
     * Post-gloas, when extending a full parent, callers must apply
     * parent execution payload first (see `withParentPayloadApplied`).
     */
    prepareState: IBeaconStateViewBellatrix;
    prepareSlot: Slot;
    parentBlockRoot: Root;
    parentBlockHash: Bytes32;
    safeBlockHash: RootHex;
    finalizedBlockHash: RootHex;
    feeRecipient: string;
  }
): SSEPayloadAttributes {
  const payloadAttributes = preparePayloadAttributes(fork, chain, {
    prepareState,
    prepareSlot,
    parentBlockRoot,
    parentBlockHash,
    feeRecipient,
  });

  const ssePayloadAttributes = {
    proposerIndex: prepareState.getBeaconProposer(prepareSlot),
    proposalSlot: prepareSlot,
    parentBlockRoot,
    parentBlockHash,
    payloadAttributes,
  } as SSEPayloadAttributes;

  if (isForkPostGloas(fork)) {
    (ssePayloadAttributes as gloas.SSEPayloadAttributes).safeBlockHash = fromHex(safeBlockHash);
    (ssePayloadAttributes as gloas.SSEPayloadAttributes).finalizedBlockHash = fromHex(finalizedBlockHash);
  } else {
    // Removed in Gloas, builders can get the block number from the EL via the block hash if required
    (ssePayloadAttributes as bellatrix.SSEPayloadAttributes).parentBlockNumber = prepareState.payloadBlockNumber;
  }

  return ssePayloadAttributes;
}

function preparePayloadAttributes(
  fork: ForkPostBellatrix,
  chain: {
    config: ChainForkConfig;
    forkChoice: IForkChoice;
    proposerPreferencesPool: ProposerPreferencesPool;
  },
  {
    prepareState,
    prepareSlot,
    parentBlockRoot,
    parentBlockHash,
    feeRecipient,
  }: {
    /**
     * Post-gloas, when extending a full parent, callers must apply
     * parent execution payload first (see `withParentPayloadApplied`).
     */
    prepareState: IBeaconStateViewBellatrix;
    prepareSlot: Slot;
    parentBlockRoot: Root;
    parentBlockHash: Bytes32;
    feeRecipient: string;
  }
): SSEPayloadAttributes["payloadAttributes"] {
  const timestamp = computeTimeAtSlot(chain.config, prepareSlot, prepareState.genesisTime);
  const prevRandao = prepareState.getRandaoMix(prepareState.epoch);
  if (!isStatePostCapella(prepareState)) {
    throw new Error("Expected Capella state for withdrawals");
  }

  let withdrawals: capella.Withdrawal[];
  if (isStatePostGloas(prepareState)) {
    const isExtendingPayload = byteArrayEquals(parentBlockHash, prepareState.latestExecutionPayloadBid.blockHash);
    if (isExtendingPayload) {
      // applyParentExecutionPayload sets latestBlockHash = parentBid.blockHash, so a mismatch
      // here means the caller did not apply parent payload to prepareState
      if (!byteArrayEquals(prepareState.latestBlockHash, prepareState.latestExecutionPayloadBid.blockHash)) {
        throw new Error("Expected state with parent execution payload applied for withdrawals");
      }
      withdrawals = prepareState.getExpectedWithdrawals().expectedWithdrawals;
    } else {
      // When the parent block is empty, state.payloadExpectedWithdrawals holds a batch
      // already deducted from CL balances but never credited on the EL (the envelope
      // was not delivered). The next payload must carry those same withdrawals to
      // restore CL/EL consistency, otherwise validators permanently lose that balance.
      withdrawals = prepareState.payloadExpectedWithdrawals;
    }
  } else {
    withdrawals = prepareState.getExpectedWithdrawals().expectedWithdrawals;
  }

  const payloadAttributes: deneb.SSEPayloadAttributes["payloadAttributes"] = {
    timestamp,
    prevRandao,
    suggestedFeeRecipient: feeRecipient,
    withdrawals,
    parentBeaconBlockRoot: parentBlockRoot,
  };

  if (ForkSeq[fork] >= ForkSeq.gloas) {
    if (!isStatePostGloas(prepareState)) {
      throw new Error("Expected Gloas state for Gloas payload attributes");
    }
    (payloadAttributes as gloas.SSEPayloadAttributes["payloadAttributes"]).slotNumber = prepareSlot;
    (payloadAttributes as gloas.SSEPayloadAttributes["payloadAttributes"]).targetGasLimit = getProposerTargetGasLimit(
      chain,
      prepareSlot,
      parentBlockRoot,
      parentBlockHash
    );
  }

  return payloadAttributes;
}

/**
 * Resolve the proposer's preferred (target) gas limit for the Gloas `PayloadAttributesV4`
 * `targetGasLimit` field (consensus-specs#5235, execution-apis#796).
 *
 * Sourced from the `SignedProposerPreferences` the proposer's VC submitted to the pool. When no
 * matching preferences are pooled, target the parent payload's gas limit so the gas limit stays
 * unchanged (`is_gas_limit_target_compatible` then requires `gas_limit == parent_gas_limit`).
 *
 * The parent payload's gas_limit is read from fork choice — the variant matching
 * `(parentBlockRoot, parentBlockHash)` carries the correct value for both FULL parents
 * (FULL.executionPayloadGasLimit = delivered payload's gas_limit) and EMPTY parents
 * (EMPTY.executionPayloadGasLimit = inherited grandparent's gas_limit).
 */
function getProposerTargetGasLimit(
  chain: Parameters<typeof getPooledProposerPreferences>[0],
  prepareSlot: Slot,
  parentBlockRoot: Root,
  parentBlockHash: Bytes32
): bigint {
  const parentBlockRootHex = toRootHex(parentBlockRoot);
  const preferences = getPooledProposerPreferences(chain, prepareSlot, parentBlockRootHex);
  if (preferences !== null) {
    return preferences.targetGasLimit;
  }

  const parentPayloadVariant = chain.forkChoice.getBlockHexAndBlockHash(parentBlockRootHex, toRootHex(parentBlockHash));
  if (parentPayloadVariant === null || parentPayloadVariant.executionPayloadBlockHash === null) {
    throw new Error(
      `Cannot resolve parent payload gas_limit for proposer targetGasLimit fallback parentBlockRoot=${parentBlockRootHex} parentBlockHash=${toRootHex(parentBlockHash)}`
    );
  }
  return BigInt(parentPayloadVariant.executionPayloadGasLimit);
}

/** The proposer's request wins over its signed preferences, which win over its registered proposer data */
function getProposerFeeRecipient(
  requestedFeeRecipient: string | undefined,
  pooledPreferences: gloas.ProposerPreferences | null,
  beaconProposerCache: BeaconProposerCache,
  proposerIndex: ValidatorIndex
): {feeRecipient: string; feeRecipientType: "requested" | "preferences" | "cached" | "default"} {
  if (requestedFeeRecipient !== undefined) {
    return {feeRecipient: requestedFeeRecipient, feeRecipientType: "requested"};
  }
  if (pooledPreferences !== null) {
    return {feeRecipient: toHex(pooledPreferences.feeRecipient), feeRecipientType: "preferences"};
  }
  const cachedFeeRecipient = beaconProposerCache.get(proposerIndex);
  if (cachedFeeRecipient !== undefined) {
    return {feeRecipient: cachedFeeRecipient, feeRecipientType: "cached"};
  }
  return {feeRecipient: beaconProposerCache.getOrDefault(proposerIndex), feeRecipientType: "default"};
}

/**
 * The preferences the proposer of `slot` signed for the branch of `parentBlockRoot`, the same
 * `(slot, dependent_root)` lookup as gossip bid validation. Null if none are pooled.
 */
export function getPooledProposerPreferences(
  chain: {
    config: Pick<ChainConfig, "IZAR_FORK_EPOCH">;
    forkChoice: IForkChoice;
    proposerPreferencesPool: ProposerPreferencesPool;
  },
  slot: Slot,
  parentBlockRootHex: RootHex
): gloas.ProposerPreferences | null {
  const parentBlock = chain.forkChoice.getBlockHexDefaultStatus(parentBlockRootHex);
  if (parentBlock === null) {
    return null;
  }

  let dependentRootHex: RootHex;
  try {
    dependentRootHex = getShufflingDependentRoot(
      chain.config,
      chain.forkChoice,
      computeEpochAtSlot(slot),
      computeEpochAtSlot(parentBlock.slot),
      parentBlock
    );
  } catch {
    return null;
  }

  return chain.proposerPreferencesPool.get(slot, dependentRootHex)?.message ?? null;
}

export async function produceCommonBlockBody<T extends BlockType>(
  this: BeaconChain,
  blockType: T,
  {randaoReveal, graffiti, slot, parentBlock, parentStateWithPayload, orbitProposal}: BlockAttributes
): Promise<CommonBlockBody> {
  const stepsMetrics =
    blockType === BlockType.Full
      ? this.metrics?.executionBlockProductionTimeSteps
      : this.metrics?.builderBlockProductionTimeSteps;

  const fork = this.config.getForkName(slot);

  // TODO:
  // Iterate through the naive aggregation pool and ensure all the attestations from there
  // are included in the operation pool.
  // for (const attestation of db.attestationPool.getAll()) {
  //   try {
  //     opPool.insertAttestation(attestation);
  //   } catch (e) {
  //     // Don't stop block production if there's an error, just create a log.
  //     logger.error("Attestation did not transfer to op pool", {}, e);
  //   }
  // }
  const [attesterSlashings, proposerSlashings, voluntaryExits, blsToExecutionChanges] =
    this.opPool.getSlashingsAndExits(parentStateWithPayload, blockType, this.metrics);

  if (isForkPostIzar(fork)) {
    // Attestations are packed from single attestations, with the signatures the slashings leave
    const packing = orbitProposal?.startPacking();
    let izarAttestations: izar.Attestation[] | undefined;
    try {
      const endIzarAttestations = stepsMetrics?.startTimer();
      izarAttestations = this.izarAttestationPool.getAttestationsForBlock(
        this.config,
        this.forkChoice,
        parentStateWithPayload,
        attesterSlashings as unknown as izar.AttesterSlashing[],
        packing?.budget
      );
      endIzarAttestations?.({step: BlockProductionStep.attestations});
    } finally {
      packing?.finish(izarAttestations !== undefined);
    }
    if (randaoReveal.length !== ssz.izar.VRFProof.fixedSize) {
      throw Error(`Izar randao reveal must be a serialized VRF proof of ${ssz.izar.VRFProof.fixedSize} bytes`);
    }
    return {
      // The RANDAO reveal is the proposer's VRF proof for the slot
      randaoReveal: ssz.izar.VRFProof.deserialize(randaoReveal),
      graffiti,
      proposerSlashings: this.opts.disableProposerSlashings === true ? [] : proposerSlashings,
      attesterSlashings,
      attestations: izarAttestations,
    } as unknown as CommonBlockBody;
  }

  const endAttestations = stepsMetrics?.startTimer();
  // TODO: extract to a separate BeaconChain method to coordinate the 2 op-pools
  const attestations = this.aggregatedAttestationPool.getAttestationsForBlock(
    fork,
    this.forkChoice,
    this.shufflingCache,
    parentStateWithPayload,
    this.singleAttestationPool
  );
  endAttestations?.({
    step: BlockProductionStep.attestations,
  });

  const endSyncAggregate = stepsMetrics?.startTimer();
  const parentBlockRoot = fromHex(parentBlock.blockRoot);
  const previousSlot = slot - 1;
  const syncAggregate = this.syncContributionAndProofPool.getAggregate(previousSlot, parentBlockRoot);
  this.metrics?.production.producedSyncAggregateParticipants.observe(
    syncAggregate.syncCommitteeBits.getTrueBitIndexes().length
  );
  endSyncAggregate?.({
    step: BlockProductionStep.syncAggregate,
  });

  // Live proposal production is supported from Fulu onward.
  const commonBlockBody: CommonBlockBody = {
    randaoReveal,
    graffiti,
    proposerSlashings: this.opts.disableProposerSlashings === true ? [] : proposerSlashings,
    attesterSlashings,
    attestations,
    voluntaryExits,
    blsToExecutionChanges,
    syncAggregate,
  };

  if (!isForkPostHeze(fork)) {
    commonBlockBody.eth1Data = parentStateWithPayload.eth1Data;
    commonBlockBody.deposits = [];
  }

  return commonBlockBody;
}
