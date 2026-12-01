import {ApiClient, routes} from "@lodestar/api";
import type {BuilderApiMethods} from "@lodestar/api/builder/server";
import {ApiError} from "@lodestar/api/server";
import {BeaconConfig} from "@lodestar/config";
import {DOMAIN_BEACON_PROPOSER, DOMAIN_BUILDER_REQUEST_AUTH, ForkPostGloas, isForkPostGloas} from "@lodestar/params";
import {
  IClock,
  ZERO_HASH,
  computeDomain,
  computeSigningRoot,
  createSingleSignatureSetFromComponents,
  verifySignatureSet,
} from "@lodestar/state-transition";
import {
  BLSPubkey,
  BuilderIndex,
  RootHex,
  SignedBeaconBlock,
  SignedBlockContents,
  Slot,
  gloas,
  ssz,
  sszTypesFor,
} from "@lodestar/types";
import {Logger, byteArrayEquals, prettyGweiToEth, toHex, toPubkeyHex, toRootHex} from "@lodestar/utils";
import {BidRequestResult, Metrics} from "../metrics.js";
import {BidLedger} from "../services/bidLedger.js";
import {ProposerDutiesTracker} from "../services/proposerDutiesTracker.js";

/** Routes of the builder API that apply from Gloas onwards */
export type BuilderApi = Pick<
  BuilderApiMethods,
  "status" | "getExecutionPayloadBid" | "submitSignedBeaconBlock" | "submitBuilderPreferences"
>;

export type BuilderApiOptions = {
  /** Auth data proposers must sign their requests with */
  authData: Uint8Array;
};

export type BuilderApiModules = {
  config: BeaconConfig;
  logger: Logger;
  clock: IClock;
  api: ApiClient;
  ledger: BidLedger;
  proposerDutiesTracker: ProposerDutiesTracker;
  builderIndex: BuilderIndex;
  metrics: Metrics | null;
};

/** Serves the published bids to proposers that request them directly and accepts their signed blocks */
export function getBuilderApi(modules: BuilderApiModules, opts: BuilderApiOptions): BuilderApi {
  const {api, builderIndex, clock, config, ledger, logger, metrics, proposerDutiesTracker} = modules;
  /** Roots of the blocks that were accepted and published, repeated submissions of them are not processed again */
  const acceptedBlockRootsBySlot = new Map<Slot, Set<RootHex>>();
  /** Blocks that are being published, the same block submitted meanwhile shares the outcome instead of being published again */
  const pendingBlocksByRoot = new Map<RootHex, {signature: Uint8Array; submission: Promise<{status: 202}>}>();

  /**
   * The bid published for the slot and parent, null if there is none or it is no longer served.
   * Bids are served until the attestations of their slot are due, a block proposed after that is not attested to.
   */
  function getServedBid(
    slot: Slot,
    parentBlockHash: RootHex,
    parentBlockRoot: RootHex
  ): gloas.SignedExecutionPayloadBid | null {
    if (isPastServeDeadline(slot)) {
      return null;
    }
    return ledger.getPublishedSignedBid(slot, parentBlockHash, parentBlockRoot);
  }

  function isPastServeDeadline(slot: Slot): boolean {
    const currentSlot = clock.getCurrentSlot();
    return (
      slot < currentSlot ||
      (slot === currentSlot && clock.msFromSlot(slot) >= config.getAttestationDueMs(config.getForkName(slot)))
    );
  }

  async function assertValidRequestAuth(
    auth: gloas.SignedBuilderRequestAuth,
    proposerPubkey: BLSPubkey
  ): Promise<void> {
    if (!byteArrayEquals(auth.message.data, opts.authData)) {
      throw new ApiError(
        400,
        `Invalid SignedBuilderRequestAuth: auth.message.data does not match the value agreed with this builder, got=${toHex(auth.message.data)} expected=${toHex(opts.authData)}`
      );
    }

    const proposer = proposerDutiesTracker.getProposer(auth.message.slot);
    if (proposer === null || !byteArrayEquals(proposer.pubkey, proposerPubkey)) {
      throw new ApiError(
        400,
        `Invalid request: proposer_pubkey is not the proposer of slot ${auth.message.slot}, got=${toHex(proposerPubkey)} expected=${proposer !== null ? toHex(proposer.pubkey) : "unknown"}`
      );
    }

    const domain = computeDomain(DOMAIN_BUILDER_REQUEST_AUTH, config.GENESIS_FORK_VERSION, ZERO_HASH);
    const signingRoot = computeSigningRoot(ssz.gloas.BuilderRequestAuth, auth.message, domain);
    if (!isValidSignature(proposerPubkey, signingRoot, auth.signature)) {
      throw new ApiError(401, "Invalid SignedBuilderRequestAuth: signature verification failed");
    }
  }

  /** Publishes a block that was verified to be signed by the proposer of its slot and to commit to our bid */
  async function publishBlock(
    block: SignedBeaconBlock<ForkPostGloas>,
    blockRoot: RootHex,
    logCtx: Record<string, string | number>
  ): Promise<{status: 202}> {
    const {slot} = block.message;
    logger.info("Received signed beacon block from proposer", {...logCtx, secFromSlot: clock.secFromSlot(slot)});

    // The payload is revealed once the beacon node imported the block and emits its block event
    const res = await api.beacon.publishBlockV2({
      signedBlockContents: {signedBlock: block} as SignedBlockContents<ForkPostGloas>,
      broadcastValidation: routes.beacon.BroadcastValidation.gossip,
    });
    const error = res.error();
    if (error !== null) {
      if (res.status >= 400 && res.status < 500) {
        // The beacon node rejected the block, the proposer must be told so instead of getting an internal error
        throw new ApiError(400, `Invalid signed beacon block: ${error.message}`);
      }
      throw error;
    }

    let acceptedBlockRoots = acceptedBlockRootsBySlot.get(slot);
    if (acceptedBlockRoots === undefined) {
      acceptedBlockRoots = new Set();
      acceptedBlockRootsBySlot.set(slot, acceptedBlockRoots);
    }
    acceptedBlockRoots.add(blockRoot);
    // Only counted once the beacon node accepted the block, the block reaches it over gossip as well
    // and a failing submission would otherwise go unnoticed
    metrics?.api.blockSubmissions.inc();
    for (const acceptedSlot of acceptedBlockRootsBySlot.keys()) {
      if (acceptedSlot < clock.getCurrentSlot()) {
        acceptedBlockRootsBySlot.delete(acceptedSlot);
      }
    }

    return {status: 202};
  }

  return {
    async status() {
      // The builder is ready to serve requests once it is started
    },

    async getExecutionPayloadBid({slot, parentHash, parentRoot, proposerPubkey, requestAuth}) {
      try {
        if (requestAuth.message.slot !== slot) {
          throw new ApiError(
            400,
            `Invalid SignedBuilderRequestAuth: auth.message.slot does not match the proposal slot in the request path, got=${requestAuth.message.slot} expected=${slot}`
          );
        }
        await assertValidRequestAuth(requestAuth, proposerPubkey);
      } catch (e) {
        // Only the requests the proposer is at fault for, not those the builder is unable to answer
        if (e instanceof ApiError && e.statusCode < 500) {
          metrics?.api.bidRequests.inc({result: BidRequestResult.rejected});
        }
        throw e;
      }

      const parentBlockHash = toRootHex(parentHash);
      const parentBlockRoot = toRootHex(parentRoot);
      const logCtx = {slot, parentBlockHash, parentBlockRoot, proposer: toPubkeyHex(proposerPubkey)};
      const version = config.getForkName(slot);

      const signedBid = getServedBid(slot, parentBlockHash, parentBlockRoot);
      if (signedBid === null) {
        metrics?.api.bidRequests.inc({result: BidRequestResult.noBid});
        logger.debug("No execution payload bid to serve", logCtx);
        return {data: undefined, meta: {version}, status: 204};
      }

      metrics?.api.bidRequests.inc({result: BidRequestResult.served});
      logger.info("Served execution payload bid", {
        ...logCtx,
        blockHash: toRootHex(signedBid.message.blockHash),
        value: prettyGweiToEth(signedBid.message.value),
        secFromSlot: clock.secFromSlot(slot),
      });
      return {data: signedBid, meta: {version}};
    },

    async submitSignedBeaconBlock({signedBlock}) {
      const block = signedBlock.data;
      const {slot, proposerIndex} = block.message;
      const fork = config.getForkName(slot);
      if (!isForkPostGloas(fork)) {
        throw new ApiError(400, `Invalid signed beacon block: slot ${slot} is before Gloas`);
      }
      const bid = block.message.body.signedExecutionPayloadBid.message;
      const blockRoot = toRootHex(config.getForkTypes(slot).BeaconBlock.hashTreeRoot(block.message));
      const logCtx = {slot, blockRoot, blockHash: toRootHex(bid.blockHash)};

      // Signed blocks are public once broadcast, anyone can submit them again
      if (acceptedBlockRootsBySlot.get(slot)?.has(blockRoot)) {
        return {status: 202};
      }
      // Proposers may submit the block via several beacon nodes or again after a timeout
      const pendingBlock = pendingBlocksByRoot.get(blockRoot);
      if (pendingBlock !== undefined && byteArrayEquals(pendingBlock.signature, block.signature)) {
        return pendingBlock.submission;
      }

      if (isPastServeDeadline(slot)) {
        throw new ApiError(
          400,
          `Invalid signed beacon block: too late, the attestations of slot ${slot} are already due`
        );
      }

      // The block must carry the bid as we signed it, a bid that only keeps our block hash and signature
      // passes gossip validation of the beacon node but the block fails to be imported
      const signedBid = getServedBid(slot, toRootHex(bid.parentBlockHash), toRootHex(bid.parentBlockRoot));
      const signedBidType = sszTypesFor(fork, "SignedExecutionPayloadBid");
      if (
        bid.builderIndex !== builderIndex ||
        signedBid === null ||
        !byteArrayEquals(
          signedBidType.hashTreeRoot(signedBid),
          signedBidType.hashTreeRoot(block.message.body.signedExecutionPayloadBid)
        )
      ) {
        throw new ApiError(400, "Invalid signed beacon block: does not commit to a bid of this builder");
      }

      const proposer = proposerDutiesTracker.getProposer(slot);
      if (proposer === null || proposer.validatorIndex !== proposerIndex) {
        throw new ApiError(400, `Invalid signed beacon block: not proposed by the proposer of slot ${slot}`);
      }
      const domain = config.getDomain(slot, DOMAIN_BEACON_PROPOSER);
      const signingRoot = computeSigningRoot(config.getForkTypes(slot).BeaconBlock, block.message, domain);
      if (!isValidSignature(proposer.pubkey, signingRoot, block.signature)) {
        throw new ApiError(400, "Invalid signed beacon block: signature verification failed");
      }

      const submission = publishBlock(block, blockRoot, logCtx).finally(() => pendingBlocksByRoot.delete(blockRoot));
      pendingBlocksByRoot.set(blockRoot, {signature: block.signature, submission});
      return submission;
    },

    async submitBuilderPreferences({proposerPubkey, request}) {
      const {auth, preferences} = request;
      const {slot} = auth.message;
      if (slot < clock.getCurrentSlot()) {
        throw new ApiError(400, "Invalid SignedBuilderRequestAuth: auth.message.slot has already passed");
      }
      await assertValidRequestAuth(auth, proposerPubkey);

      // Bids only pay via their value, there is no execution payment the preferences could cap
      logger.debug("Received builder preferences", {
        slot,
        proposer: toPubkeyHex(proposerPubkey),
        maxExecutionPayment: prettyGweiToEth(preferences.maxExecutionPayment),
      });

      return {status: 202};
    },
  };
}

function isValidSignature(pubkey: BLSPubkey, signingRoot: Uint8Array, signature: Uint8Array): boolean {
  try {
    return verifySignatureSet(createSingleSignatureSetFromComponents(pubkey, signingRoot, signature));
  } catch {
    // Malformed public keys and signatures are invalid
    return false;
  }
}
