import {ApiClient, HttpStatusCode, routes} from "@lodestar/api";
import {ChainForkConfig} from "@lodestar/config";
import {
  BUILDER_INDEX_SELF_BUILD,
  ForkAll,
  ForkPostGloas,
  ForkPreGloas,
  isForkPostBellatrix,
  isForkPostGloas,
  isForkPostIzar,
} from "@lodestar/params";
import {IClock} from "@lodestar/state-transition";
import {
  BLSPubkey,
  BLSSignature,
  BeaconBlock,
  BlindedBeaconBlock,
  BlockContents,
  ProducedBlockSource,
  Root,
  SignedBeaconBlock,
  SignedBlindedBeaconBlock,
  SignedBlockContents,
  SignedExecutionPayloadEnvelope,
  SignedExecutionPayloadEnvelopeContents,
  Slot,
  bellatrix,
  isBlindedSignedBeaconBlock,
  ssz,
} from "@lodestar/types";
import {
  AdversarialActiveSlots,
  LodestarError,
  TimeoutError,
  extendError,
  isAdversarialSlot,
  prettyBytes,
  prettyGweiToEth,
  prettyWeiToEth,
  sleep,
  toHex,
  toPubkeyHex,
  toRootHex,
} from "@lodestar/utils";
import {Metrics} from "../metrics.js";
import {PubkeyHex} from "../types.js";
import {LoggerVc} from "../util/index.js";
import {BlockDutiesService, GENESIS_SLOT} from "./blockDuties.js";
import {ProposalDutyObserver, ProposalObserver} from "./proposalDutyObserver.js";
import {ValidatorStore} from "./validatorStore.js";

// ADVERSARIAL (devnet test only): default fraction of peers (basis points) to seed with the builder block
// during a proposer equivocation. Kept below half so the self-built block still wins fork choice while the
// seeded minority forms a competing (split-view) fork that gets orphaned.
const DEFAULT_EQUIVOCATION_BUILDER_BLOCK_PEERS_BPS = 4000;
// ADVERSARIAL (devnet test only): the self-built block and the builder block
const DEFAULT_EQUIVOCATION_BLOCK_COUNT = 2;
const DEFAULT_EXECUTION_PAYLOAD_DELAY_BPS = 8000;

// The following combination of blocks and blobs can be produced
//  i) a full block contents (eg block and all related data-layer data)
//  ii) a blinded block post bellatrix
type BlindedBlockOrBlockContents =
  | {
      blockContents: BlockContents;
      executionPayloadBlinded: false;
      executionPayloadSource: ProducedBlockSource.engine;
    }
  | {
      block: BlindedBeaconBlock;
      executionPayloadBlinded: true;
      executionPayloadSource: ProducedBlockSource;
    };

type DebugLogCtx = {debugLogCtx: Record<string, string | boolean | undefined>};
type BlockProposalOpts = {
  broadcastValidation: routes.beacon.BroadcastValidation;
  blindedLocal: boolean;
  payloadLocal: boolean;
  /** Each request goes once to the only beacon node: no fallback node or retry sends it again */
  singleRequest?: boolean;
  /** The timeout of a request to the beacon node, if the client sets it */
  requestTimeoutMs?: number;
  adversarialActiveSlots?: AdversarialActiveSlots;
  adversarialEquivocateBlockProposal?: boolean;
  adversarialEquivocateSelfBuilt?: boolean;
  adversarialEquivocateBuilderBlockPeersBps?: number;
  adversarialEquivocateBlockCount?: number;
  adversarialEquivocateRevealSiblingPayloads?: boolean;
  adversarialWithholdExecutionPayload?: boolean;
  adversarialDelayExecutionPayload?: boolean;
  adversarialDelayExecutionPayloadBps?: number;
  adversarialDelayBlockBps?: number;
};

/** ADVERSARIAL (devnet test only): self-built block that conflicts with the canonical own block */
type EquivocationSibling = {
  signedBlock: SignedBeaconBlock<ForkAll>;
  blockRoot: Root;
  blockRootHex: string;
  contents: BlockContents<ForkPostGloas> | null;
};

/** Excludes all p2p bids, builder API bids are excluded by not sending any builder entries */
const EXECUTION_ONLY_MIN_BID = 2n ** 64n - 1n;

/**
 * Service that sets up and handles validator block proposal duties.
 */
export class BlockProposingService {
  private readonly dutiesService: BlockDutiesService;

  constructor(
    private readonly config: ChainForkConfig,
    private readonly logger: LoggerVc,
    private readonly api: ApiClient,
    private readonly clock: IClock,
    private readonly validatorStore: ValidatorStore,
    dutiesService: BlockDutiesService,
    private readonly metrics: Metrics | null,
    private readonly opts: BlockProposalOpts,
    private readonly proposalObserver: ProposalDutyObserver | null = null
  ) {
    this.dutiesService = dutiesService;
    this.dutiesService.setNotifyBlockProductionFn(this.notifyBlockProductionFn);
  }

  removeDutiesForKey(pubkey: PubkeyHex): void {
    this.dutiesService.removeDutiesForKey(pubkey);
  }

  /**
   * `BlockDutiesService` must call this fn to trigger block creation
   * This function may run more than once at a time, rationale in `BlockDutiesService.pollBeaconProposers`
   */
  private notifyBlockProductionFn = (slot: Slot, proposers: BLSPubkey[]): void => {
    if (slot <= GENESIS_SLOT) {
      this.logger.debug("Not producing block before or at genesis slot");
      return;
    }

    if (proposers.length > 1) {
      this.logger.warn("Multiple block proposers", {slot, count: proposers.length});
    }

    Promise.all(proposers.map((pubkey) => this.createAndPublishBlock(pubkey, slot))).catch((e: Error) => {
      this.logger.error("Error on block duties", {slot}, e);
    });
  };

  /** Produce a block at the given slot for pubkey */
  private async createAndPublishBlock(pubkey: BLSPubkey, slot: Slot): Promise<void> {
    const pubkeyHex = toPubkeyHex(pubkey);
    const logCtx = {slot, validator: prettyBytes(pubkeyHex)};

    // Wrap with try catch here to re-use `logCtx`
    try {
      const fork = this.config.getForkName(slot);

      // Gloas uses different block production flow
      if (isForkPostGloas(fork)) {
        const proposal = this.proposalObserver?.onProposal(slot, pubkeyHex);
        return this.createAndPublishBlockGloas(pubkey, slot, proposal).catch((e) => {
          proposal?.failed();
          throw e;
        });
      }

      const randaoReveal = await this.validatorStore.signRandao(pubkey, slot);
      const graffiti = this.validatorStore.getGraffiti(pubkeyHex);

      const debugLogCtx = {...logCtx, validator: pubkeyHex};

      const strictFeeRecipientCheck = this.validatorStore.strictFeeRecipientCheck(pubkeyHex);
      const checkFeeRecipient = this.validatorStore.shouldCheckFeeRecipient(pubkeyHex);
      const {selection: builderSelection, boostFactor: builderBoostFactor} =
        this.validatorStore.getBuilderSelectionParams(pubkeyHex, slot);
      const feeRecipient = this.validatorStore.getFeeRecipient(pubkeyHex);
      const blindedLocal = this.opts.blindedLocal;

      this.logger.debug("Producing block", {
        ...debugLogCtx,
        builderSelection,
        builderBoostFactor,
        feeRecipient,
        strictFeeRecipientCheck,
        blindedLocal,
      });
      this.metrics?.proposerStepCallProduceBlock.observe(this.clock.secFromSlot(slot));

      const produceOpts = {
        feeRecipient,
        strictFeeRecipientCheck,
        blindedLocal,
      };
      const blockContentsWrapper = await this.produceBlockWrapper(
        this.config,
        slot,
        randaoReveal,
        graffiti,
        builderBoostFactor,
        produceOpts,
        builderSelection,
        checkFeeRecipient
      ).catch((e: Error) => {
        this.metrics?.blockProposingErrors.inc({error: "produce"});
        throw extendError(e, "Failed to produce block");
      });

      this.logger.debug("Produced block", {...debugLogCtx, ...blockContentsWrapper.debugLogCtx});
      this.metrics?.blocksProduced.inc();

      const block = blockContentsWrapper.executionPayloadBlinded
        ? blockContentsWrapper.block
        : blockContentsWrapper.blockContents.block;
      const signedBlock = (await this.validatorStore.signBlock(pubkey, block, slot, this.logger)) as
        | SignedBeaconBlock<ForkPreGloas>
        | SignedBlindedBeaconBlock;

      const {broadcastValidation} = this.opts;
      const publishOpts = {broadcastValidation};

      const signedBlindedBlockOrBlockContents = blockContentsWrapper.executionPayloadBlinded
        ? {signedBlock}
        : {signedBlock, ...blockContentsWrapper.blockContents};
      delete (signedBlindedBlockOrBlockContents as {block?: BeaconBlock}).block; // remove block if present

      await this.publishBlockWrapper(signedBlindedBlockOrBlockContents, publishOpts).catch((e: Error) => {
        this.metrics?.blockProposingErrors.inc({error: "publish"});
        throw extendError(e, "Failed to publish block");
      });

      this.metrics?.proposerStepCallPublishBlock.observe(this.clock.secFromSlot(slot));
      this.metrics?.blocksPublished.inc();
      this.logger.info("Published block", {...logCtx, graffiti, ...blockContentsWrapper.debugLogCtx});
    } catch (e) {
      this.logger.error("Error proposing block", logCtx, e as Error);
    }
  }

  /**
   * Gloas block production flow:
   * 1. Produce the beacon block, which commits to an execution payload bid. When self-building with
   *    the stateless flow (`payloadLocal=false`), the response also includes the full block contents
   *    (execution payload envelope, KZG proofs and blobs).
   * 2. Sign and publish the beacon block.
   * 3. Reveal the execution payload envelope:
   *    - Self-build: the proposer signs and publishes the envelope
   *      - Stateless (`payloadLocal=false`): envelope and blobs are already available from step 1,
   *        publish `SignedExecutionPayloadEnvelopeContents` which can be sent via any beacon node
   *      - Stateful (`payloadLocal=true`): fetch the envelope from the beacon node that produced the
   *        block, then publish the bare `SignedExecutionPayloadEnvelope` back to it; that node
   *        attaches the cached blobs and KZG proofs
   *    - Builder bid: the builder reveals the envelope, so the proposer does nothing further
   */
  private async createAndPublishBlockGloas(pubkey: BLSPubkey, slot: Slot, proposal?: ProposalObserver): Promise<void> {
    const pubkeyHex = toPubkeyHex(pubkey);
    const logCtx = {slot, validator: prettyBytes(pubkeyHex)};
    const debugLogCtx = {slot, validator: pubkeyHex};

    const isPostIzar = isForkPostIzar(this.config.getForkName(slot));
    proposal?.reached("signing");
    const randaoReveal = isPostIzar
      ? ssz.izar.VRFProof.serialize(this.validatorStore.getVrfProof(pubkey, slot))
      : await this.validatorStore.signRandao(pubkey, slot);
    const graffiti = this.validatorStore.getGraffiti(pubkeyHex);
    const feeRecipient = this.validatorStore.getFeeRecipient(pubkeyHex);
    const strictFeeRecipientCheck = this.validatorStore.strictFeeRecipientCheck(pubkeyHex);
    const checkFeeRecipient = this.validatorStore.shouldCheckFeeRecipient(pubkeyHex);
    const {broadcastValidation, payloadLocal} = this.opts;
    const {selection: builderSelection, boostFactor: builderBoostFactor} =
      this.validatorStore.getBuilderSelectionParams(pubkeyHex, slot);
    // `executiononly` never uses a builder bid, neither from builder APIs nor received over p2p
    const isExecutionOnly = builderSelection === routes.validator.BuilderSelection.ExecutionOnly;
    const builderMinBid = isExecutionOnly ? EXECUTION_ONLY_MIN_BID : this.validatorStore.getBuilderMinBid(pubkeyHex);
    // Builder request auths are BLS signatures, which an XMSS key can not make
    const builderEntries =
      isExecutionOnly || isPostIzar ? [] : this.validatorStore.getResolvedBuilderEntries(pubkeyHex, builderBoostFactor);

    this.logger.debug("Producing block", {
      ...debugLogCtx,
      feeRecipient,
      strictFeeRecipientCheck,
      payloadLocal,
      builderSelection,
      builderBoostFactor,
      builderMinBid: prettyGweiToEth(builderMinBid),
      builderUrls: builderEntries.map((entry) => entry.url).join(","),
    });
    this.metrics?.proposerStepCallProduceBlock.observe(this.clock.secFromSlot(slot));

    // One entry per resolved builder, authenticated by a request auth signed over the entry's
    // auth data. The auth is usually pre-signed when preferences are submitted ahead of the
    // proposal. An entry whose auth cannot be signed is skipped so it never fails the proposal.
    const builders: routes.validator.BuilderEntry[] = (
      await Promise.all(
        builderEntries.map(async (entry) => {
          try {
            const auth = await this.validatorStore.getBuilderRequestAuth(pubkey, entry.authData, slot, slot);
            return {
              url: new TextEncoder().encode(entry.url),
              auth,
              builderPubkeys: entry.builderPubkeys,
              maxExecutionPayment: entry.maxExecutionPayment,
              minBid: entry.minBid,
              builderBoostFactor: entry.builderBoostFactor,
            };
          } catch (e) {
            this.logger.warn("Failed to sign builder request auth", {...logCtx, builderUrl: entry.url}, e as Error);
            return null;
          }
        })
      )
    ).filter((entry) => entry !== null);

    // Step 1: Produce beacon block with execution payload bid
    proposal?.reached("construction");
    const produceStartedMs = Date.now();
    const blockRes = await this.api.validator
      .produceBlockV4({
        slot,
        randaoReveal,
        graffiti,
        feeRecipient,
        strictFeeRecipientCheck,
        includePayload: !payloadLocal,
        builderConfig: {
          minBid: builderMinBid,
          builderBoostFactor,
          builders,
        },
      })
      .catch((e: Error) => {
        this.metrics?.blockProposingErrors.inc({error: "produce"});
        const {singleRequest, requestTimeoutMs} = this.opts;
        if (e instanceof TimeoutError && singleRequest && requestTimeoutMs !== undefined) {
          proposal?.timedOut(produceStartedMs + requestTimeoutMs);
        }
        throw extendError(e, "Failed to produce block");
      });
    let blockOrContents = blockRes.value();
    let blockMeta = blockRes.meta();
    let executionPayloadIncluded = blockMeta.executionPayloadIncluded;
    let block = executionPayloadIncluded
      ? (blockOrContents as BlockContents<ForkPostGloas>).block
      : (blockOrContents as BeaconBlock<ForkPostGloas>);
    proposal?.reached("selection");
    const {builderIndex} = block.body.signedExecutionPayloadBid.message;
    let isSelfBuild = builderIndex === BUILDER_INDEX_SELF_BUILD;
    if (isExecutionOnly && !isSelfBuild) {
      this.metrics?.blockProposingErrors.inc({error: "produce"});
      throw Error(
        `Block not produced as per desired builderSelection=${builderSelection} builderIndex=${builderIndex}`
      );
    }
    if (checkFeeRecipient && !isSelfBuild) {
      const bidFeeRecipient = block.body.signedExecutionPayloadBid.message.feeRecipient;
      assertFeeRecipient(feeRecipient, bidFeeRecipient, this.metrics?.blockProposingErrors);
    }
    let beaconBlockRoot = this.config.getForkTypes(slot).BeaconBlock.hashTreeRoot(block);
    let blockRootHex = toRootHex(beaconBlockRoot);

    this.logger.debug("Produced block", {
      ...debugLogCtx,
      executionPayloadValue: prettyWeiToEth(blockMeta.executionPayloadValue),
      consensusBlockValue: prettyWeiToEth(blockMeta.consensusBlockValue),
      totalBlockValue: prettyWeiToEth(blockMeta.executionPayloadValue + blockMeta.consensusBlockValue),
      executionPayloadIncluded,
      blockRoot: blockRootHex,
    });
    this.metrics?.blocksProduced.inc();

    // ADVERSARIAL (devnet test only): when the primary block committed to an external builder bid, produce a valid
    // self-built sibling on the same parent and make it the canonical block we sign and reveal the payload for. Below,
    // the beacon node splits the network in one operation: the self-built block goes to the majority of peers and the
    // builder block to a disjoint minority, so the view splits and resolves to the self-built block.
    let signedBuilderEquivocation: SignedBeaconBlock<ForkAll> | null = null;
    let builderEquivocationBlockRootHex: string | null = null;
    let extraEquivocations: EquivocationSibling[] = [];
    const isAdversarial = isAdversarialSlot(this.opts.adversarialActiveSlots, slot);
    const blockCount = this.opts.adversarialEquivocateBlockCount ?? DEFAULT_EQUIVOCATION_BLOCK_COUNT;
    const siblingRequest = {
      slot,
      randaoReveal,
      graffiti,
      feeRecipient,
      strictFeeRecipientCheck,
      includePayload: !payloadLocal,
      // A zero boost factor without builders always selects the local block, no bid is considered
      builderConfig: {minBid: 0n, builderBoostFactor: 0n, builders: []},
    };
    if (isAdversarial && this.opts.adversarialEquivocateBlockProposal && !isSelfBuild) {
      try {
        const selfBuildRes = await this.api.validator.produceBlockV4(siblingRequest);
        const selfBuildBlockOrContents = selfBuildRes.value();
        const selfBuildMeta = selfBuildRes.meta();
        const selfBuildBlock = selfBuildMeta.executionPayloadIncluded
          ? (selfBuildBlockOrContents as BlockContents<ForkPostGloas>).block
          : (selfBuildBlockOrContents as BeaconBlock<ForkPostGloas>);
        const selfBuildBuilderIndex = selfBuildBlock.body.signedExecutionPayloadBid.message.builderIndex;
        const selfBuildParentRootHex = toRootHex(selfBuildBlock.parentRoot);
        const builderParentRootHex = toRootHex(block.parentRoot);
        const selfBuildBlockRootHex = toRootHex(
          this.config.getForkTypes(slot).BeaconBlock.hashTreeRoot(selfBuildBlock)
        );

        if (
          selfBuildBlock.slot !== block.slot ||
          selfBuildBlock.proposerIndex !== block.proposerIndex ||
          selfBuildParentRootHex !== builderParentRootHex ||
          selfBuildBuilderIndex !== BUILDER_INDEX_SELF_BUILD ||
          selfBuildBlockRootHex === blockRootHex
        ) {
          this.logger.warn("ADVERSARIAL: Skipping invalid self-build proposer equivocation", {
            ...logCtx,
            selfBuildSlot: selfBuildBlock.slot,
            selfBuildProposerIndex: selfBuildBlock.proposerIndex,
            selfBuildParentRoot: selfBuildParentRootHex,
            builderParentRoot: builderParentRootHex,
            selfBuildBuilderIndex,
          });
        } else {
          // Sign the builder block without slashing protection; the self-built sibling is signed normally below and
          // becomes the canonical block that goes through the usual flood + envelope-reveal path.
          signedBuilderEquivocation = await this.validatorStore.signBlockForEquivocation(
            pubkey,
            block,
            slot,
            this.logger
          );
          builderEquivocationBlockRootHex = blockRootHex;

          blockOrContents = selfBuildBlockOrContents;
          blockMeta = selfBuildMeta;
          executionPayloadIncluded = selfBuildMeta.executionPayloadIncluded;
          block = selfBuildBlock;
          beaconBlockRoot = this.config.getForkTypes(slot).BeaconBlock.hashTreeRoot(block);
          blockRootHex = selfBuildBlockRootHex;
          isSelfBuild = true;

          // Blocks beyond the self-built and the builder block are self-built siblings that only differ in graffiti,
          // each one splits off its own share of the minority peers. The self-built block is produced before them
          // so its payload stays the one that is revealed.
          extraEquivocations = await this.produceEquivocationSiblings(
            pubkey,
            block,
            siblingRequest,
            DEFAULT_EQUIVOCATION_BLOCK_COUNT + 1,
            blockCount
          );
        }
      } catch (e) {
        this.logger.warn("ADVERSARIAL: Failed to prepare self-build proposer equivocation", logCtx, e as Error);
      }
    } else if (isAdversarial && this.opts.adversarialEquivocateSelfBuilt && isSelfBuild) {
      // ADVERSARIAL (devnet test only): without a builder bid the block stays the canonical one, all siblings are
      // self-built and split off the minority peers
      extraEquivocations = await this.produceEquivocationSiblings(pubkey, block, siblingRequest, 2, blockCount);
    }

    // Step 2: Sign the beacon block
    proposal?.reached("signing");
    const signedBlock = await this.validatorStore.signBlock(pubkey, block, slot, this.logger);

    // ADVERSARIAL (devnet test only): hold back the signed block, the payload is revealed after it
    if (isAdversarial && this.opts.adversarialDelayBlockBps !== undefined) {
      const delayBps = this.opts.adversarialDelayBlockBps;
      const delayMs = this.msUntilBpsOfSlot(slot, delayBps);
      if (delayMs > 0) {
        this.logger.warn("ADVERSARIAL: delay.blockBps", {
          slot,
          root: blockRootHex,
          validator: logCtx.validator,
          delayBps,
          delayMs,
        });
        await sleep(delayMs);
      }
    }

    const [firstSibling, ...otherSiblings] = [
      ...(signedBuilderEquivocation !== null ? [signedBuilderEquivocation] : []),
      ...extraEquivocations.map(({signedBlock}) => signedBlock),
    ];
    if (firstSibling !== undefined) {
      // ADVERSARIAL (devnet test only): split the network in one operation. The beacon node imports the self-built
      // (canonical) block locally, gossips it to the majority of peers and gossips the builder block to the disjoint
      // minority (`builderPeersBps`) simultaneously. Each half observes its own block one hop before the other block's
      // two-hop relay arrives, so the view splits and resolves to the self-built block. Extra blocks share the
      // minority evenly with the builder block.
      const builderPeersBps =
        this.opts.adversarialEquivocateBuilderBlockPeersBps ?? DEFAULT_EQUIVOCATION_BUILDER_BLOCK_PEERS_BPS;
      proposal?.publishing(blockRootHex);
      (
        await this.api.lodestar
          .publishBlockEquivocation({
            selfBuiltBlock: signedBlock as SignedBeaconBlock<ForkAll>,
            builderBlock: firstSibling,
            extraBlocks: otherSiblings,
            builderPeersBps,
            importExtraBlocks: this.opts.adversarialEquivocateRevealSiblingPayloads,
          })
          .catch((e: Error) => {
            this.metrics?.blockProposingErrors.inc({error: "publish"});
            throw extendError(e, `Failed to publish equivocation slot=${slot} blockRoot=${blockRootHex}`);
          })
      ).assertOk();
      proposal?.published();

      this.logger.info("Published proposer equivocation split", {
        ...logCtx,
        canonicalBlockRoot: blockRootHex,
        builderBlockRoot: builderEquivocationBlockRootHex,
        extraBlockRoots: extraEquivocations.map((extra) => extra.blockRootHex).join(","),
        blockCount: DEFAULT_EQUIVOCATION_BLOCK_COUNT + otherSiblings.length,
        builderPeersBps,
      });
    } else {
      // Publish the block first so it propagates as soon as possible. This reduces the chance other nodes
      // see the payload envelope before the block over gossip and have to queue it. There's also plenty of
      // time left in the slot to propagate the payload, so publishing it in parallel is unnecessary.
      proposal?.publishing(blockRootHex);
      const publishRes = await this.api.beacon
        .publishBlockV2({
          signedBlockContents: {signedBlock} as SignedBlockContents<ForkPostGloas>,
          broadcastValidation,
          // Echo the winning builder url so any beacon node can forward the block to the builder
          builderUrl: blockMeta.builderUrl,
        })
        .catch((e: Error) => {
          this.metrics?.blockProposingErrors.inc({error: "publish"});
          throw extendError(e, `Failed to publish block slot=${slot} blockRoot=${blockRootHex}`);
        });
      if (publishRes.status === HttpStatusCode.BAD_REQUEST && this.opts.singleRequest) proposal?.refused();
      publishRes.assertOk();
      proposal?.published();

      this.logger.info("Published beacon block", {
        ...logCtx,
        graffiti,
        executionPayloadValue: prettyWeiToEth(blockMeta.executionPayloadValue),
        consensusBlockValue: prettyWeiToEth(blockMeta.consensusBlockValue),
        totalBlockValue: prettyWeiToEth(blockMeta.executionPayloadValue + blockMeta.consensusBlockValue),
        blockRoot: blockRootHex,
        broadcastValidation,
      });
    }
    this.metrics?.proposerStepCallPublishBlock.observe(this.clock.secFromSlot(slot));
    this.metrics?.blocksPublished.inc();

    if (isSelfBuild) {
      if (isAdversarial && this.opts.adversarialWithholdExecutionPayload) {
        this.logger.warn("ADVERSARIAL: withhold.executionPayload", {
          slot,
          root: blockRootHex,
          validator: logCtx.validator,
        });
        return;
      }

      // ADVERSARIAL (devnet test only): called with the signed envelope, because the beacon node only keeps the last
      // few produced blocks and the delay can be longer than a slot, and because signing takes a varying time
      const delayExecutionPayload = async (): Promise<void> => {
        if (!isAdversarial || !this.opts.adversarialDelayExecutionPayload) return;
        const delayBps = this.opts.adversarialDelayExecutionPayloadBps ?? DEFAULT_EXECUTION_PAYLOAD_DELAY_BPS;
        const delayMs = this.msUntilBpsOfSlot(slot, delayBps);
        if (delayMs > 0) {
          this.logger.warn("ADVERSARIAL: delay.executionPayload", {
            slot,
            root: blockRootHex,
            validator: logCtx.validator,
            delayBps,
            delayMs,
            payloadDueBps: this.config.PAYLOAD_DUE_BPS,
            payloadAttestationDueBps: this.config.PAYLOAD_ATTESTATION_DUE_BPS,
          });
          await sleep(delayMs);
        }
      };

      // Self-build: proposer is responsible for building and publishing the execution payload envelope
      const flow = executionPayloadIncluded ? "stateless" : "stateful";
      if (executionPayloadIncluded) {
        // Stateless flow: envelope and blobs are already available from block production
        const {executionPayloadEnvelope, kzgProofs, blobs} = blockOrContents as BlockContents<ForkPostGloas>;

        // Step 3: Sign and publish the envelope with blobs and KZG proofs
        if (checkFeeRecipient) {
          const payloadFeeRecipient = executionPayloadEnvelope.payload.feeRecipient;
          assertFeeRecipient(feeRecipient, payloadFeeRecipient, this.metrics?.payloadEnvelopeProposingErrors);
        }
        const signedEnvelope = await this.validatorStore.signExecutionPayloadEnvelope(
          pubkey,
          executionPayloadEnvelope,
          slot,
          this.logger
        );
        await delayExecutionPayload();

        (
          await this.api.beacon
            .publishExecutionPayloadEnvelope({
              signedEnvelopeOrContents: {
                signedExecutionPayloadEnvelope: signedEnvelope,
                kzgProofs,
                blobs,
              } as SignedExecutionPayloadEnvelopeContents,
              broadcastValidation,
            })
            .catch((e: Error) => {
              this.metrics?.payloadEnvelopeProposingErrors.inc({error: "publish"});
              throw extendError(
                e,
                `Failed to publish execution payload envelope slot=${slot} blockRoot=${blockRootHex} flow=${flow}`
              );
            })
        ).assertOk();
      } else {
        // Stateful flow: fetch the envelope from the same beacon node that produced the block
        const envelopeRes = await this.api.validator
          .getExecutionPayloadEnvelope({
            slot,
            beaconBlockRoot,
          })
          .catch((e: Error) => {
            this.metrics?.payloadEnvelopeProposingErrors.inc({error: "produce"});
            throw extendError(e, `Failed to get execution payload envelope slot=${slot} blockRoot=${blockRootHex}`);
          });
        const envelope = envelopeRes.value();

        this.logger.debug("Retrieved execution payload envelope", debugLogCtx);

        // Step 3: Sign and publish the envelope, beacon node attaches blobs and KZG proofs from its cache
        if (checkFeeRecipient) {
          assertFeeRecipient(feeRecipient, envelope.payload.feeRecipient, this.metrics?.payloadEnvelopeProposingErrors);
        }
        const signedEnvelope = await this.validatorStore.signExecutionPayloadEnvelope(
          pubkey,
          envelope,
          slot,
          this.logger
        );
        await delayExecutionPayload();

        (
          await this.api.beacon
            .publishExecutionPayloadEnvelope({
              signedEnvelopeOrContents: signedEnvelope,
              broadcastValidation,
            })
            .catch((e: Error) => {
              this.metrics?.payloadEnvelopeProposingErrors.inc({error: "publish"});
              throw extendError(
                e,
                `Failed to publish execution payload envelope slot=${slot} blockRoot=${blockRootHex} flow=${flow}`
              );
            })
        ).assertOk();
      }

      this.logger.info("Published execution payload envelope", {
        ...logCtx,
        blockRoot: blockRootHex,
        flow,
      });

      if (this.opts.adversarialEquivocateRevealSiblingPayloads) {
        // ADVERSARIAL (devnet test only): reveal the payload of every extra self-built sibling as well, so a sibling
        // that wins fork choice is not left without its payload.
        for (const sibling of extraEquivocations) {
          const siblingLogCtx = {...logCtx, blockRoot: sibling.blockRootHex};
          try {
            let signedEnvelopeOrContents: SignedExecutionPayloadEnvelopeContents | SignedExecutionPayloadEnvelope;
            if (sibling.contents !== null) {
              const {executionPayloadEnvelope, kzgProofs, blobs} = sibling.contents;
              signedEnvelopeOrContents = {
                signedExecutionPayloadEnvelope: await this.validatorStore.signExecutionPayloadEnvelope(
                  pubkey,
                  executionPayloadEnvelope,
                  slot,
                  this.logger
                ),
                kzgProofs,
                blobs,
              } as SignedExecutionPayloadEnvelopeContents;
            } else {
              const envelope = (
                await this.api.validator.getExecutionPayloadEnvelope({slot, beaconBlockRoot: sibling.blockRoot})
              ).value();
              signedEnvelopeOrContents = await this.validatorStore.signExecutionPayloadEnvelope(
                pubkey,
                envelope,
                slot,
                this.logger
              );
            }
            (
              await this.api.beacon.publishExecutionPayloadEnvelope({signedEnvelopeOrContents, broadcastValidation})
            ).assertOk();
            this.logger.warn("ADVERSARIAL: equivocate.revealSiblingPayloads", {
              slot,
              root: sibling.blockRootHex,
              validator: logCtx.validator,
            });
          } catch (e) {
            this.logger.warn(
              "ADVERSARIAL: Failed to reveal execution payload of equivocation sibling",
              siblingLogCtx,
              e as Error
            );
          }
        }
      }
    } else {
      // Committed to a builder bid, the builder is responsible for revealing the execution payload envelope
      this.logger.info("Execution payload envelope to be revealed by builder", {
        ...logCtx,
        builderIndex: block.body.signedExecutionPayloadBid.message.builderIndex,
        blockRoot: blockRootHex,
      });
    }
  }

  /** ADVERSARIAL (devnet test only): more than 10000 basis points are a time after the slot */
  private msUntilBpsOfSlot(slot: Slot, bps: number): number {
    return this.config.getSlotComponentDurationMs(this.config.getForkName(slot), bps) - this.clock.msFromSlot(slot);
  }

  /**
   * ADVERSARIAL (devnet test only): produce and sign the self-built siblings number `from` to `to` of `block`, which
   * only differ in graffiti. They bypass slashing protection, each one is signed at an own leaf of an XMSS key.
   */
  private async produceEquivocationSiblings(
    pubkey: BLSPubkey,
    block: BeaconBlock<ForkPostGloas>,
    request: Parameters<ApiClient["validator"]["produceBlockV4"]>[0],
    from: number,
    to: number
  ): Promise<EquivocationSibling[]> {
    const {slot} = block;
    const {BeaconBlock} = this.config.getForkTypes(slot);
    const logCtx = {slot, validator: prettyBytes(toPubkeyHex(pubkey))};
    const knownRoots = new Set([toRootHex(BeaconBlock.hashTreeRoot(block))]);
    const siblings: EquivocationSibling[] = [];
    for (let blockNumber = from; blockNumber <= to; blockNumber++) {
      try {
        const res = await this.api.validator.produceBlockV4({
          ...request,
          graffiti: `#${blockNumber} ${request.graffiti ?? ""}`,
        });
        const blockOrContents = res.value();
        const contents = res.meta().executionPayloadIncluded ? (blockOrContents as BlockContents<ForkPostGloas>) : null;
        const sibling = contents !== null ? contents.block : (blockOrContents as BeaconBlock<ForkPostGloas>);
        const blockRoot = BeaconBlock.hashTreeRoot(sibling);
        const blockRootHex = toRootHex(blockRoot);

        if (
          sibling.slot !== slot ||
          sibling.proposerIndex !== block.proposerIndex ||
          toRootHex(sibling.parentRoot) !== toRootHex(block.parentRoot) ||
          sibling.body.signedExecutionPayloadBid.message.builderIndex !== BUILDER_INDEX_SELF_BUILD ||
          knownRoots.has(blockRootHex)
        ) {
          this.logger.warn("ADVERSARIAL: Skipping invalid extra proposer equivocation block", {
            ...logCtx,
            extraBlockRoot: blockRootHex,
          });
          continue;
        }

        knownRoots.add(blockRootHex);
        siblings.push({
          signedBlock: await this.validatorStore.signBlockForEquivocation(pubkey, sibling, slot, this.logger),
          blockRoot,
          blockRootHex,
          contents,
        });
      } catch (e) {
        this.logger.warn("ADVERSARIAL: Failed to prepare extra proposer equivocation block", logCtx, e as Error);
      }
    }
    return siblings;
  }

  private publishBlockWrapper = async (
    signedBlindedBlockOrBlockContents: SignedBlockContents | {signedBlock: SignedBlindedBeaconBlock},
    opts: {broadcastValidation?: routes.beacon.BroadcastValidation} = {}
  ): Promise<void> => {
    if (isBlindedSignedBeaconBlock(signedBlindedBlockOrBlockContents.signedBlock)) {
      (
        await this.api.beacon.publishBlindedBlockV2({
          signedBlindedBlock: signedBlindedBlockOrBlockContents.signedBlock,
          ...opts,
        })
      ).assertOk();
    } else {
      (
        await this.api.beacon.publishBlockV2({
          signedBlockContents: signedBlindedBlockOrBlockContents,
          ...opts,
        })
      ).assertOk();
    }
  };

  private produceBlockWrapper = async (
    config: ChainForkConfig,
    slot: Slot,
    randaoReveal: BLSSignature,
    graffiti: string | undefined,
    builderBoostFactor: bigint,
    {feeRecipient, strictFeeRecipientCheck, blindedLocal}: routes.validator.ExtraProduceBlockOpts,
    builderSelection: routes.validator.BuilderSelection,
    checkFeeRecipient: boolean
  ): Promise<BlindedBlockOrBlockContents & DebugLogCtx> => {
    const res = await this.api.validator.produceBlockV3({
      slot,
      randaoReveal,
      graffiti,
      skipRandaoVerification: false,
      feeRecipient,
      builderSelection,
      strictFeeRecipientCheck,
      blindedLocal,
      builderBoostFactor,
    });
    const meta = res.meta();

    const debugLogCtx = {
      executionPayloadSource: meta.executionPayloadSource,
      executionPayloadBlinded: meta.executionPayloadBlinded,
      executionPayloadValue: prettyWeiToEth(meta.executionPayloadValue),
      consensusBlockValue: prettyWeiToEth(meta.consensusBlockValue),
      totalBlockValue: prettyWeiToEth(meta.executionPayloadValue + meta.consensusBlockValue),
      // TODO PR: should be used in api call instead of adding in log
      strictFeeRecipientCheck,
      builderSelection,
      api: "produceBlockV3",
    };

    // produceBlockV3 is only called before Gloas
    const data = res.value() as BlockContents<ForkPreGloas> | BlindedBeaconBlock;
    const result = parseProduceBlockResponse({data, ...meta}, debugLogCtx, builderSelection);
    if (checkFeeRecipient && feeRecipient && isForkPostBellatrix(config.getForkName(slot))) {
      if (!result.executionPayloadBlinded) {
        const block = result.blockContents.block as bellatrix.BeaconBlock;
        assertFeeRecipient(feeRecipient, block.body.executionPayload.feeRecipient);
      } else if (result.executionPayloadSource !== ProducedBlockSource.builder) {
        assertFeeRecipient(feeRecipient, result.block.body.executionPayloadHeader.feeRecipient);
      }
    }
    return result;
  };
}

function assertFeeRecipient(expected: string, recipient: Uint8Array, errors?: Metrics["blockProposingErrors"]): void {
  const actual = toHex(recipient);
  if (actual !== expected.toLowerCase()) {
    errors?.inc({error: "produce"});
    throw new LodestarError({code: "FEE_RECIPIENT_MISMATCH", expected, actual});
  }
}

function parseProduceBlockResponse(
  response: {data: BlockContents | BlindedBeaconBlock} & {
    executionPayloadSource: ProducedBlockSource;
    executionPayloadBlinded: boolean;
  },
  debugLogCtx: Record<string, string | boolean | undefined>,
  builderSelection: routes.validator.BuilderSelection
): BlindedBlockOrBlockContents & DebugLogCtx {
  const executionPayloadSource = response.executionPayloadSource;

  if (
    builderSelection === routes.validator.BuilderSelection.ExecutionOnly &&
    executionPayloadSource === ProducedBlockSource.builder
  ) {
    throw Error(
      `Block not produced as per desired builderSelection=${builderSelection} executionPayloadSource=${executionPayloadSource}`
    );
  }

  if (response.executionPayloadBlinded) {
    return {
      block: response.data,
      executionPayloadBlinded: true,
      executionPayloadSource,
      debugLogCtx,
    } as BlindedBlockOrBlockContents & DebugLogCtx;
  }

  return {
    blockContents: response.data,
    executionPayloadBlinded: false,
    executionPayloadSource,
    debugLogCtx,
  } as BlindedBlockOrBlockContents & DebugLogCtx;
}
