import {Mock, Mocked, afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {BitArray} from "@chainsafe/ssz";
import {BeaconConfig, createBeaconConfig, createChainForkConfig} from "@lodestar/config";
import {config as configDef} from "@lodestar/config/default";
import {ProtoBlock} from "@lodestar/fork-choice";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {XmssSecretKey} from "@lodestar/native/xmss";
import {ForkName, ForkPostDeneb, ForkPreFulu, SLOTS_PER_EPOCH, XMSS_PUBKEY_SIZE} from "@lodestar/params";
import {
  BeaconStateView,
  IBeaconStateView,
  computeEpochAtSlot,
  createCachedBeaconState,
  getBlockProposerSignatureSet,
  signedBlockToSignedHeader,
} from "@lodestar/state-transition";
import {RootHex, SignedBeaconBlock, gloas, izar, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {BlockErrorCode, BlockGossipError, GossipAction} from "../../../../src/chain/errors/index.js";
import {QueuedStateRegenerator} from "../../../../src/chain/regen/index.js";
import {SeenBlockProposers} from "../../../../src/chain/seenCache/index.js";
import {validateGossipBlock} from "../../../../src/chain/validation/index.js";
import {xmssMessage} from "../../../../src/chain/xmss.js";
import {EMPTY_SIGNATURE, ZERO_HASH} from "../../../../src/constants/index.js";
import {MockedBeaconChain, getMockedBeaconChain} from "../../../mocks/mockedBeaconChain.js";
import {expectRejectedWithLodestarError} from "../../../utils/errors.js";
import {generateCachedState, generateState} from "../../../utils/state.js";

describe("gossip block validation", () => {
  let chain: MockedBeaconChain;
  let forkChoice: MockedBeaconChain["forkChoice"];
  let regen: Mocked<QueuedStateRegenerator>;
  let verifySignature: Mock<() => boolean>;
  let job: SignedBeaconBlock;
  const proposerIndex = 0;
  const clockSlot = 32;
  const block = ssz.deneb.BeaconBlock.defaultValue();
  block.slot = clockSlot;
  const signature = EMPTY_SIGNATURE;
  const denebConfig = createChainForkConfig({
    ...configDef,
    ALTAIR_FORK_EPOCH: 0,
    BELLATRIX_FORK_EPOCH: 0,
    CAPELLA_FORK_EPOCH: 0,
    DENEB_FORK_EPOCH: 0,
  });
  const config = createBeaconConfig(configDef, Buffer.alloc(32, 0xaa));
  const gloasConfig = createBeaconConfig(
    {
      ...configDef,
      ALTAIR_FORK_EPOCH: 0,
      BELLATRIX_FORK_EPOCH: 0,
      CAPELLA_FORK_EPOCH: 0,
      DENEB_FORK_EPOCH: 0,
      ELECTRA_FORK_EPOCH: 0,
      FULU_FORK_EPOCH: 0,
      GLOAS_FORK_EPOCH: 0,
      ATTESTER_SLASHINGS_DISABLED_EPOCH: 0,
    },
    Buffer.alloc(32, 0xaa)
  );
  const izarConfig = createBeaconConfig(
    {...gloasConfig, HEZE_FORK_EPOCH: 0, IZAR_FORK_EPOCH: 0},
    Buffer.alloc(32, 0xaa)
  );

  function setupChain(chainConfig = config, genesisTime = 0): void {
    chain = getMockedBeaconChain({config: chainConfig, genesisTime});
    vi.spyOn(chain.clock, "currentSlotWithGossipDisparity", "get").mockReturnValue(clockSlot);
    forkChoice = chain.forkChoice;
    forkChoice.getBlockHexDefaultStatus.mockReturnValue(null);
    chain.forkChoice = forkChoice;
    regen = chain.regen;

    (chain as any).opts = {};

    verifySignature = chain.bls.verifySignatureSets;
    verifySignature.mockResolvedValue(true);
    forkChoice.getFinalizedCheckpoint.mockReturnValue({
      epoch: 0,
      root: ZERO_HASH,
      rootHex: "",
    });

    // Reset seen cache
    (
      chain as {
        seenBlockProposers: SeenBlockProposers;
      }
    ).seenBlockProposers = new SeenBlockProposers();

    job = {signature, message: block};
  }

  beforeEach(() => {
    setupChain();
  });

  it("rejects a Gloas block containing an attester slashing", async () => {
    setupChain(gloasConfig);
    chain.opts.rejectAttesterSlashings = true;
    const block = ssz.gloas.SignedBeaconBlock.defaultValue();
    block.message.slot = clockSlot;
    block.message.body.attesterSlashings = [ssz.gloas.AttesterSlashing.defaultValue()];

    await expect(validateGossipBlock(gloasConfig, chain, block, ForkName.gloas)).rejects.toMatchObject({
      action: GossipAction.REJECT,
      type: {code: BlockErrorCode.ATTESTER_SLASHINGS_DISABLED},
    });
  });

  describe("signature counts of an Izar block", () => {
    const xmssSignature = ssz.izar.XMSSSignature.defaultValue();

    /** A block with an attestation of 2 attesters and an attester slashing of 1 and 3 attesters */
    function getBlock(): izar.SignedBeaconBlock {
      const signedBlock = ssz.izar.SignedBeaconBlock.defaultValue();
      signedBlock.message.slot = clockSlot;
      const attestation = ssz.izar.Attestation.defaultValue();
      attestation.aggregationBits = BitArray.fromBoolArray([true, false, true, false]);
      attestation.signature = [xmssSignature, xmssSignature];
      signedBlock.message.body.attestations = [attestation];
      const slashing = ssz.izar.AttesterSlashing.defaultValue();
      slashing.attestation1.attestingIndices = [5];
      slashing.attestation1.signature = [xmssSignature];
      slashing.attestation2.attestingIndices = [5, 6, 7];
      slashing.attestation2.signature = [xmssSignature, xmssSignature, xmssSignature];
      signedBlock.message.body.attesterSlashings = [slashing];
      return signedBlock;
    }

    beforeEach(() => {
      setupChain(izarConfig);
    });

    it("passes a block with one signature for each attester", async () => {
      // Fails at the next check, the parent is unknown
      await expectRejectedWithLodestarError(
        validateGossipBlock(izarConfig, chain, getBlock(), ForkName.izar),
        BlockErrorCode.PARENT_BLOCK_UNKNOWN
      );
    });

    const signaturesOf: [string, (body: izar.BeaconBlockBody) => Uint8Array[]][] = [
      ["an attestation", (body) => body.attestations[0].signature],
      ["attestation1 of an attester slashing", (body) => body.attesterSlashings[0].attestation1.signature],
      ["attestation2 of an attester slashing", (body) => body.attesterSlashings[0].attestation2.signature],
    ];

    for (const [name, getSignatures] of signaturesOf) {
      it.each([
        ["one signature short", (signatures: Uint8Array[]) => signatures.pop()],
        ["one signature extra", (signatures: Uint8Array[]) => signatures.push(xmssSignature)],
      ])(`rejects a block with ${name} that has %s`, async (_, change) => {
        const signedBlock = getBlock();
        change(getSignatures(signedBlock.message.body));

        await expect(validateGossipBlock(izarConfig, chain, signedBlock, ForkName.izar)).rejects.toMatchObject({
          action: GossipAction.REJECT,
          type: {code: BlockErrorCode.WRONG_SIGNATURE_COUNT},
        });
      });
    }
  });

  it("FUTURE_SLOT", async () => {
    // Set the block slot to after the current clock
    const signedBlock = {signature, message: {...block, slot: clockSlot + 1}};

    await expectRejectedWithLodestarError(
      validateGossipBlock(config, chain, signedBlock, ForkName.phase0),
      BlockErrorCode.FUTURE_SLOT
    );
  });

  it("WOULD_REVERT_FINALIZED_SLOT", async () => {
    // Set finalized epoch to be greater than block's epoch
    forkChoice.getFinalizedCheckpoint.mockReturnValue({
      epoch: Infinity,
      root: ZERO_HASH,
      rootHex: "",
    });

    await expectRejectedWithLodestarError(
      validateGossipBlock(config, chain, job, ForkName.phase0),
      BlockErrorCode.WOULD_REVERT_FINALIZED_SLOT
    );
  });

  it("ALREADY_KNOWN", async () => {
    // Make the fork choice return a block summary for the proposed block
    forkChoice.getBlockHexDefaultStatus.mockReturnValue({} as ProtoBlock);

    await expectRejectedWithLodestarError(
      validateGossipBlock(config, chain, job, ForkName.phase0),
      BlockErrorCode.ALREADY_KNOWN
    );
  });

  describe("repeat proposal handling", () => {
    beforeEach(() => {
      setupChain(gloasConfig);
    });

    it("ignores a same-root duplicate as ALREADY_KNOWN, not REPEAT_PROPOSAL", async () => {
      const forkTypes = gloasConfig.getForkTypes(clockSlot);
      const signedBlock = forkTypes.SignedBeaconBlock.defaultValue();
      signedBlock.message.slot = clockSlot;
      signedBlock.message.proposerIndex = proposerIndex;
      const blockRoot = toRootHex(forkTypes.BeaconBlock.hashTreeRoot(signedBlock.message));
      chain.seenBlockProposers.observeBlockRoot(
        clockSlot,
        proposerIndex,
        blockRoot,
        signedBlockToSignedHeader(gloasConfig, signedBlock)
      );
      chain.seenBlockProposers.add(clockSlot, proposerIndex, blockRoot);

      // Re-submitting the SAME block (same root) is a benign duplicate, not an equivocation
      await expectRejectedWithLodestarError(
        validateGossipBlock(gloasConfig, chain, signedBlock, ForkName.gloas),
        BlockErrorCode.ALREADY_KNOWN
      );
    });

    it("records a conflicting block root after verifying the proposer signature", async () => {
      const forkTypes = gloasConfig.getForkTypes(clockSlot);
      const signedBlock = forkTypes.SignedBeaconBlock.defaultValue();
      signedBlock.message.slot = clockSlot;
      signedBlock.message.proposerIndex = proposerIndex;
      const blockRoot = toRootHex(forkTypes.BeaconBlock.hashTreeRoot(signedBlock.message));
      chain.seenBlockProposers.observeBlockRoot(
        clockSlot,
        proposerIndex,
        blockRoot,
        signedBlockToSignedHeader(gloasConfig, signedBlock)
      );
      chain.seenBlockProposers.add(clockSlot, proposerIndex, blockRoot);

      const conflictingBlock = forkTypes.SignedBeaconBlock.clone(signedBlock);
      conflictingBlock.message.stateRoot = Buffer.alloc(32, 1);
      const conflictingBlockRoot = toRootHex(forkTypes.BeaconBlock.hashTreeRoot(conflictingBlock.message));

      await expectRejectedWithLodestarError(
        validateGossipBlock(gloasConfig, chain, conflictingBlock, ForkName.gloas),
        BlockErrorCode.REPEAT_PROPOSAL
      );

      expect(verifySignature).toHaveBeenCalledOnce();
      expect(verifySignature).toHaveBeenCalledWith(expect.any(Array), {verifyOnMainThread: false});
      expect(chain.seenBlockProposers.getConflictingBlockRoots(clockSlot, proposerIndex, blockRoot)).toEqual([
        conflictingBlockRoot,
      ]);
      const equivocationHeaders = chain.seenBlockProposers.getEquivocationHeaders(clockSlot, proposerIndex);
      expect(
        equivocationHeaders?.map((header) => toRootHex(ssz.phase0.BeaconBlockHeader.hashTreeRoot(header.message)))
      ).toEqual([blockRoot, conflictingBlockRoot]);
    });

    it("does not record a conflicting block root when the proposer signature is invalid", async () => {
      const forkTypes = gloasConfig.getForkTypes(clockSlot);
      const signedBlock = forkTypes.SignedBeaconBlock.defaultValue();
      signedBlock.message.slot = clockSlot;
      signedBlock.message.proposerIndex = proposerIndex;
      const blockRoot = toRootHex(forkTypes.BeaconBlock.hashTreeRoot(signedBlock.message));
      chain.seenBlockProposers.observeBlockRoot(
        clockSlot,
        proposerIndex,
        blockRoot,
        signedBlockToSignedHeader(gloasConfig, signedBlock)
      );
      chain.seenBlockProposers.add(clockSlot, proposerIndex, blockRoot);

      const conflictingBlock = forkTypes.SignedBeaconBlock.clone(signedBlock);
      conflictingBlock.message.stateRoot = Buffer.alloc(32, 1);
      verifySignature.mockResolvedValue(false);

      await expectRejectedWithLodestarError(
        validateGossipBlock(gloasConfig, chain, conflictingBlock, ForkName.gloas),
        BlockErrorCode.PROPOSAL_SIGNATURE_INVALID
      );

      expect(chain.seenBlockProposers.getConflictingBlockRoots(clockSlot, proposerIndex, blockRoot)).toEqual([]);
    });

    it("rejects a block whose root is known with another signature without verifying it", async () => {
      const forkTypes = gloasConfig.getForkTypes(clockSlot);
      const signedBlock = forkTypes.SignedBeaconBlock.defaultValue();
      signedBlock.message.slot = clockSlot;
      signedBlock.message.proposerIndex = proposerIndex;
      const blockRoot = toRootHex(forkTypes.BeaconBlock.hashTreeRoot(signedBlock.message));
      chain.seenBlockProposers.observeBlockRoot(
        clockSlot,
        proposerIndex,
        blockRoot,
        signedBlockToSignedHeader(gloasConfig, signedBlock)
      );
      chain.seenBlockProposers.add(clockSlot, proposerIndex, blockRoot);

      const conflictingBlock = forkTypes.SignedBeaconBlock.clone(signedBlock);
      conflictingBlock.message.stateRoot = Buffer.alloc(32, 1);
      const conflictingBlockRoot = toRootHex(forkTypes.BeaconBlock.hashTreeRoot(conflictingBlock.message));
      const conflictingHeader = signedBlockToSignedHeader(gloasConfig, conflictingBlock);
      conflictingHeader.signature = Buffer.alloc(96, 1);
      chain.seenBlockProposers.observeBlockRoot(clockSlot, proposerIndex, conflictingBlockRoot, conflictingHeader);

      await expectRejectedWithLodestarError(
        validateGossipBlock(gloasConfig, chain, conflictingBlock, ForkName.gloas),
        BlockErrorCode.PROPOSAL_SIGNATURE_INVALID
      );
      expect(verifySignature).not.toHaveBeenCalled();
    });

    it("ignores an Izar block whose root is known with another signature", async () => {
      setupChain(izarConfig);
      const signedBlock = ssz.izar.SignedBeaconBlock.defaultValue();
      signedBlock.message.slot = clockSlot;
      signedBlock.message.proposerIndex = proposerIndex;
      const blockRoot = toRootHex(ssz.izar.BeaconBlock.hashTreeRoot(signedBlock.message));
      chain.seenBlockProposers.observeBlockRoot(
        clockSlot,
        proposerIndex,
        blockRoot,
        signedBlockToSignedHeader(izarConfig, signedBlock)
      );
      chain.seenBlockProposers.add(clockSlot, proposerIndex, blockRoot);

      const conflictingBlock = ssz.izar.SignedBeaconBlock.clone(signedBlock);
      conflictingBlock.message.stateRoot = Buffer.alloc(32, 1);
      const conflictingBlockRoot = toRootHex(ssz.izar.BeaconBlock.hashTreeRoot(conflictingBlock.message));
      const conflictingHeader = signedBlockToSignedHeader(izarConfig, conflictingBlock);
      conflictingHeader.signature = Buffer.alloc(conflictingBlock.signature.length, 1);
      chain.seenBlockProposers.observeBlockRoot(clockSlot, proposerIndex, conflictingBlockRoot, conflictingHeader);

      await expect(validateGossipBlock(izarConfig, chain, conflictingBlock, ForkName.izar)).rejects.toMatchObject({
        action: GossipAction.IGNORE,
        type: {code: BlockErrorCode.REPEAT_PROPOSAL},
      });
    });

    it("skips proposer signature verification of a block whose root is known with the same signature", async () => {
      const forkTypes = gloasConfig.getForkTypes(clockSlot);
      const signedBlock = forkTypes.SignedBeaconBlock.defaultValue();
      signedBlock.message.slot = clockSlot;
      signedBlock.message.proposerIndex = proposerIndex;
      const blockRoot = toRootHex(forkTypes.BeaconBlock.hashTreeRoot(signedBlock.message));
      chain.seenBlockProposers.observeBlockRoot(
        clockSlot,
        proposerIndex,
        blockRoot,
        signedBlockToSignedHeader(gloasConfig, signedBlock)
      );
      chain.seenBlockProposers.add(clockSlot, proposerIndex, blockRoot);

      const conflictingBlock = forkTypes.SignedBeaconBlock.clone(signedBlock);
      conflictingBlock.message.stateRoot = Buffer.alloc(32, 1);
      const conflictingBlockRoot = toRootHex(forkTypes.BeaconBlock.hashTreeRoot(conflictingBlock.message));
      chain.seenBlockProposers.observeBlockRoot(
        clockSlot,
        proposerIndex,
        conflictingBlockRoot,
        signedBlockToSignedHeader(gloasConfig, conflictingBlock)
      );

      await expectRejectedWithLodestarError(
        validateGossipBlock(gloasConfig, chain, conflictingBlock, ForkName.gloas),
        BlockErrorCode.REPEAT_PROPOSAL
      );
      expect(verifySignature).not.toHaveBeenCalled();
    });

    it("skips proposer signature verification after observing an equivocation", async () => {
      const forkTypes = gloasConfig.getForkTypes(clockSlot);
      const signedBlock = forkTypes.SignedBeaconBlock.defaultValue();
      signedBlock.message.slot = clockSlot;
      signedBlock.message.proposerIndex = proposerIndex;
      const blockRoot = toRootHex(forkTypes.BeaconBlock.hashTreeRoot(signedBlock.message));
      chain.seenBlockProposers.observeBlockRoot(
        clockSlot,
        proposerIndex,
        blockRoot,
        signedBlockToSignedHeader(gloasConfig, signedBlock)
      );
      chain.seenBlockProposers.observeBlockRoot(
        clockSlot,
        proposerIndex,
        toRootHex(Buffer.alloc(32, 1)),
        ssz.phase0.SignedBeaconBlockHeader.defaultValue()
      );
      chain.seenBlockProposers.add(clockSlot, proposerIndex, blockRoot);

      const additionalBlock = forkTypes.SignedBeaconBlock.clone(signedBlock);
      additionalBlock.message.stateRoot = Buffer.alloc(32, 2);

      await expectRejectedWithLodestarError(
        validateGossipBlock(gloasConfig, chain, additionalBlock, ForkName.gloas),
        BlockErrorCode.REPEAT_PROPOSAL
      );

      expect(verifySignature).not.toHaveBeenCalled();
    });

    it("detects another proposal that becomes known during the early-block delay", async () => {
      const now = 1_000_000;
      vi.useFakeTimers({now});

      try {
        const genesisTime = now / 1000 - clockSlot * (gloasConfig.SLOT_DURATION_MS / 1000) + 0.1;
        setupChain(gloasConfig, genesisTime);
        const forkTypes = gloasConfig.getForkTypes(clockSlot);
        const signedBlock = forkTypes.SignedBeaconBlock.defaultValue();
        signedBlock.message.slot = clockSlot;
        signedBlock.message.proposerIndex = proposerIndex;
        forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce(null);
        forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce({slot: clockSlot - 1} as ProtoBlock);
        forkChoice.getBlockHexAndBlockHash.mockReturnValue({slot: clockSlot - 1} as ProtoBlock);
        const state = new BeaconStateView(generateCachedState());
        regen.getState.mockResolvedValue(state);
        vi.spyOn(state.cachedState.epochCtx, "getBeaconProposer").mockReturnValue(proposerIndex);

        const validation = expectRejectedWithLodestarError(
          validateGossipBlock(gloasConfig, chain, signedBlock, ForkName.gloas),
          BlockErrorCode.REPEAT_PROPOSAL
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(vi.getTimerCount()).toBe(1);

        // A different proposal (different root) becomes known during the delay -> genuine repeat proposal
        chain.seenBlockProposers.add(clockSlot, proposerIndex, toRootHex(Buffer.alloc(32, 0xff)));
        await vi.advanceTimersByTimeAsync(100);
        await validation;
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("PARENT_BLOCK_UNKNOWN (fork-choice)", async () => {
    // Return not known for proposed block
    forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce(null);
    // Return not known for parent block too
    forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce(null);

    await expectRejectedWithLodestarError(
      validateGossipBlock(config, chain, job, ForkName.phase0),
      BlockErrorCode.PARENT_BLOCK_UNKNOWN
    );
  });

  it("NOT_FINALIZED_DESCENDANT", async () => {
    // Return not known for proposed block
    forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce(null);
    // Fork choice does not return the parent as a descendant of the finalized block
    forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce(null);
    // But fork choice still holds the parent, so it conflicts with finalization
    forkChoice.hasBlockHexUnsafe.mockReturnValueOnce(true);

    const promise = validateGossipBlock(config, chain, job, ForkName.phase0);
    await expect(promise).rejects.toBeInstanceOf(BlockGossipError);
    await expect(promise).rejects.toMatchObject({
      action: GossipAction.REJECT,
      type: {code: BlockErrorCode.NOT_FINALIZED_DESCENDANT, parentRoot: toRootHex(job.message.parentRoot)},
    });
  });

  describe("parent payload not in fork choice", () => {
    const bidBlockHash = Buffer.alloc(32, 1);
    const bidParentBlockHash = Buffer.alloc(32, 2);
    const otherBlockHash = Buffer.alloc(32, 3);
    const forkBlockConfig = createBeaconConfig(
      {...gloasConfig, GLOAS_FORK_EPOCH: clockSlot / SLOTS_PER_EPOCH},
      Buffer.alloc(32, 0xaa)
    );

    function getParentState(stateConfig: BeaconConfig, opts?: Partial<gloas.BeaconState>): BeaconStateView {
      const state = generateState({slot: clockSlot - 1, ...opts}, stateConfig, true);
      return new BeaconStateView(createCachedBeaconState(state, {config: stateConfig, pubkeyCache}));
    }

    function getGloasParentState(): BeaconStateView {
      return getParentState(gloasConfig, {
        latestBlockHash: bidParentBlockHash,
        latestExecutionPayloadBid: {
          ...ssz.gloas.ExecutionPayloadBid.defaultValue(),
          parentBlockHash: bidParentBlockHash,
          blockHash: bidBlockHash,
        },
      });
    }

    function validateBlockWithParentHash(chainConfig: BeaconConfig, parentBlockHash: Uint8Array): Promise<unknown> {
      const signedBlock = ssz.gloas.SignedBeaconBlock.defaultValue();
      signedBlock.message.slot = clockSlot;
      signedBlock.message.body.signedExecutionPayloadBid.message.parentBlockHash = parentBlockHash;
      forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce(null);
      forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce({slot: clockSlot - 1} as ProtoBlock);
      forkChoice.getBlockHexAndBlockHash.mockReturnValue(null);
      return validateGossipBlock(chainConfig, chain, signedBlock, ForkName.gloas);
    }

    it("rejects a bid that builds on neither the parent's payload nor its execution head", async () => {
      setupChain(gloasConfig);
      regen.getStateSync.mockReturnValue(getGloasParentState());

      await expect(validateBlockWithParentHash(gloasConfig, otherBlockHash)).rejects.toMatchObject({
        action: GossipAction.REJECT,
        type: {code: BlockErrorCode.BID_PARENT_BLOCK_HASH_MISMATCH, parentBlockHash: toRootHex(otherBlockHash)},
      });
    });

    it("ignores a bid that builds on the parent's payload while it has not been seen", async () => {
      setupChain(gloasConfig);
      regen.getStateSync.mockReturnValue(getGloasParentState());

      await expect(validateBlockWithParentHash(gloasConfig, bidBlockHash)).rejects.toMatchObject({
        action: GossipAction.IGNORE,
        type: {code: BlockErrorCode.PARENT_PAYLOAD_UNKNOWN, parentBlockHash: toRootHex(bidBlockHash)},
      });
    });

    it("rejects a bid that does not build on the payload of a pre-Gloas parent", async () => {
      setupChain(forkBlockConfig);
      regen.getStateSync.mockReturnValue(getParentState(forkBlockConfig));

      await expect(validateBlockWithParentHash(forkBlockConfig, otherBlockHash)).rejects.toMatchObject({
        action: GossipAction.REJECT,
        type: {code: BlockErrorCode.BID_PARENT_BLOCK_HASH_MISMATCH},
      });
    });

    it("ignores the block without regenerating the parent state if it is not cached", async () => {
      setupChain(gloasConfig);
      regen.getStateSync.mockReturnValue(null);

      await expect(validateBlockWithParentHash(gloasConfig, otherBlockHash)).rejects.toMatchObject({
        action: GossipAction.IGNORE,
        type: {code: BlockErrorCode.PARENT_PAYLOAD_UNKNOWN},
      });
      expect(regen.getState).not.toHaveBeenCalled();
    });
  });

  it("NOT_LATER_THAN_PARENT", async () => {
    // Return not known for proposed block
    forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce(null);
    // Returned parent block is latter than proposed block
    forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce({slot: clockSlot + 1} as ProtoBlock);

    await expectRejectedWithLodestarError(
      validateGossipBlock(config, chain, job, ForkName.phase0),
      BlockErrorCode.NOT_LATER_THAN_PARENT
    );
  });

  it("PARENT_BLOCK_UNKNOWN (regen)", async () => {
    // Return not known for proposed block
    forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce(null);
    // Returned parent block is latter than proposed block
    forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce({slot: clockSlot - 1} as ProtoBlock);
    // Regen not able to get the parent block state (fast path getState, then getPreState fallback)
    regen.getState.mockRejectedValue(undefined);
    regen.getPreState.mockRejectedValue(undefined);

    await expectRejectedWithLodestarError(
      validateGossipBlock(config, chain, job, ForkName.phase0),
      BlockErrorCode.PARENT_BLOCK_UNKNOWN
    );
  });

  it("PROPOSAL_SIGNATURE_INVALID", async () => {
    // Return not known for proposed block
    forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce(null);
    // Returned parent block is latter than proposed block
    forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce({slot: clockSlot - 1} as ProtoBlock);
    // Regen returns some state
    regen.getState.mockResolvedValue(new BeaconStateView(generateCachedState()));
    // BLS signature verifier returns invalid
    verifySignature.mockResolvedValue(false);

    await expectRejectedWithLodestarError(
      validateGossipBlock(config, chain, job, ForkName.phase0),
      BlockErrorCode.PROPOSAL_SIGNATURE_INVALID
    );
  });

  it("INCORRECT_PROPOSER", async () => {
    // Return not known for proposed block
    forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce(null);
    // Returned parent block is latter than proposed block
    forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce({slot: clockSlot - 1} as ProtoBlock);
    // Regen returns some state
    const state = new BeaconStateView(generateCachedState());
    regen.getState.mockResolvedValue(state);
    // BLS signature verifier returns valid
    verifySignature.mockResolvedValue(true);
    // Force proposer shuffling cache to return wrong value
    vi.spyOn(state.cachedState.epochCtx, "getBeaconProposer").mockReturnValue(proposerIndex + 1);

    await expectRejectedWithLodestarError(
      validateGossipBlock(config, chain, job, ForkName.phase0),
      BlockErrorCode.INCORRECT_PROPOSER
    );
  });

  it("valid - uses parent state (fast path), no epoch transition", async () => {
    // Return not known for proposed block
    forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce(null);
    // Returned parent block is one epoch behind the proposed block (within proposer-lookahead range)
    forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce({slot: clockSlot - 1} as ProtoBlock);
    // Regen returns the parent state directly, no dial-forward
    const state = new BeaconStateView(generateCachedState());
    regen.getState.mockResolvedValue(state);
    // BLS signature verifier returns valid
    verifySignature.mockResolvedValue(true);
    // Force proposer shuffling cache to return correct value
    vi.spyOn(state.cachedState.epochCtx, "getBeaconProposer").mockReturnValue(proposerIndex);

    await validateGossipBlock(config, chain, job, ForkName.phase0);

    expect(regen.getState).toHaveBeenCalledOnce();
    expect(regen.getPreState).not.toHaveBeenCalled();
  });

  it("valid - dials a block of the Izar upgrade epoch past its parent from the epoch before", async () => {
    // The upgrade epoch is the block's epoch, the parent's state still has the proposers of the epoch before it
    const upgradeConfig = {...config, IZAR_FORK_EPOCH: computeEpochAtSlot(clockSlot)};
    setupChain(upgradeConfig);
    const parent = {slot: clockSlot - 1, blockRoot: "0x01"} as ProtoBlock;
    forkChoice.getHead.mockReturnValue(parent);
    forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce(null);
    forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce(parent);
    const state = new BeaconStateView(generateCachedState());
    regen.getPreState.mockResolvedValue(state);
    verifySignature.mockResolvedValue(true);
    vi.spyOn(state.cachedState.epochCtx, "getBeaconProposer").mockReturnValue(proposerIndex);

    await validateGossipBlock(upgradeConfig, chain, job, ForkName.phase0);

    expect(regen.getState).not.toHaveBeenCalled();
    expect(regen.getPreState).toHaveBeenCalledOnce();
  });

  describe("block of the Izar upgrade epoch on a parent from before it", () => {
    const upgradeConfig = createBeaconConfig(
      {...gloasConfig, HEZE_FORK_EPOCH: 0, IZAR_FORK_EPOCH: computeEpochAtSlot(clockSlot)},
      Buffer.alloc(32, 0xaa)
    );
    const headRoot = "0x01";
    const otherRoot = "0x02";
    const getXmssPubkey = vi.fn<() => Uint8Array | undefined>();
    let signedBlock: izar.SignedBeaconBlock;

    beforeEach(() => {
      setupChain(upgradeConfig);
      Object.assign(chain, {pubkeyCache: {size: 1, getXmssPubkey}});
      forkChoice.getHead.mockReturnValue({slot: clockSlot - 1, blockRoot: headRoot} as ProtoBlock);
      forkChoice.getBlockHexAndBlockHash.mockReturnValue({} as ProtoBlock);
      const state = {validatorCount: 1, getBeaconProposer: () => proposerIndex} as Partial<IBeaconStateView>;
      regen.getPreState.mockResolvedValue(state as IBeaconStateView);
      signedBlock = ssz.izar.SignedBeaconBlock.defaultValue();
      signedBlock.message.slot = clockSlot;
    });

    function validate(parentRoot: RootHex): Promise<unknown> {
      forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce(null);
      forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce({
        slot: clockSlot - 1,
        blockRoot: parentRoot,
      } as ProtoBlock);
      return validateGossipBlock(upgradeConfig, chain, signedBlock, ForkName.izar);
    }

    it.each([
      ["upgrades the head before it verifies the signature", headRoot, 1],
      ["does not upgrade another parent for an invalid signature", otherRoot, 0],
    ])("%s", async (_, parentRoot, upgradeCount) => {
      getXmssPubkey.mockReturnValue(new Uint8Array(XMSS_PUBKEY_SIZE));

      await expectRejectedWithLodestarError(validate(parentRoot), BlockErrorCode.PROPOSAL_SIGNATURE_INVALID);
      expect(regen.getPreState).toHaveBeenCalledTimes(upgradeCount);
    });

    it("ignores a block on another parent until the XMSS keys are loaded", async () => {
      const key = await XmssSecretKey.generate(new Uint8Array(32), 0, 0);
      const {signingRoot} = getBlockProposerSignatureSet(upgradeConfig, signedBlock);
      signedBlock.signature = await key.sign(xmssMessage(signingRoot), 0);

      getXmssPubkey.mockReturnValue(undefined);
      await expectRejectedWithLodestarError(validate(otherRoot), BlockErrorCode.PROPOSER_PUBKEY_NOT_LOADED);
      expect(regen.getPreState).not.toHaveBeenCalled();

      getXmssPubkey.mockReturnValue(key.publicKey());
      await validate(otherRoot);
      expect(regen.getPreState).toHaveBeenCalledOnce();
    });
  });

  it("valid - falls back to getPreState when parent state not in memory", async () => {
    forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce(null);
    forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce({slot: clockSlot - 1} as ProtoBlock);
    const state = new BeaconStateView(generateCachedState());
    // Fast path miss: parent state not in memory, then getPreState resolves (disk reload / dial-forward)
    regen.getState.mockRejectedValue(undefined);
    regen.getPreState.mockResolvedValue(state);
    verifySignature.mockResolvedValue(true);
    vi.spyOn(state.cachedState.epochCtx, "getBeaconProposer").mockReturnValue(proposerIndex);

    await validateGossipBlock(config, chain, job, ForkName.phase0);

    expect(regen.getState).toHaveBeenCalledOnce();
    expect(regen.getPreState).toHaveBeenCalledOnce();
  });

  it("valid - deep skip uses getPreState (parent more than 1 epoch behind)", async () => {
    // Block is in epoch 2, parent in epoch 0 -> beyond proposer-lookahead range
    const deepClockSlot = 2 * SLOTS_PER_EPOCH;
    vi.spyOn(chain.clock, "currentSlotWithGossipDisparity", "get").mockReturnValue(deepClockSlot);
    const deepBlock = ssz.deneb.BeaconBlock.defaultValue();
    deepBlock.slot = deepClockSlot;
    deepBlock.proposerIndex = proposerIndex;
    const deepJob: SignedBeaconBlock = {signature, message: deepBlock};

    forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce(null);
    forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce({slot: SLOTS_PER_EPOCH - 1} as ProtoBlock);
    const state = new BeaconStateView(generateCachedState());
    regen.getPreState.mockResolvedValue(state);
    verifySignature.mockResolvedValue(true);
    vi.spyOn(state.cachedState.epochCtx, "getBeaconProposer").mockReturnValue(proposerIndex);
    const verifiedSignatures = new Map<string, Uint8Array>();
    chain.seenBlockInputCache.markVerifiedProposerSignature.mockImplementation((_slot, root, sig) => {
      verifiedSignatures.set(root, sig);
    });
    chain.seenBlockInputCache.isVerifiedProposerSignature.mockImplementation((_slot, root) =>
      verifiedSignatures.has(root)
    );

    await validateGossipBlock(config, chain, deepJob, ForkName.phase0);

    expect(regen.getPreState).toHaveBeenCalledOnce();
    expect(regen.getState).not.toHaveBeenCalled();
    expect(verifySignature).toHaveBeenCalledOnce();
  });

  describe("authenticates the block before regenerating its validation state", () => {
    // Block is in epoch 2, parent in epoch 0 -> beyond proposer-lookahead range
    const deepClockSlot = 2 * SLOTS_PER_EPOCH;

    afterEach(() => {
      vi.restoreAllMocks();
    });

    function setupDeepParent(blockProposerIndex: number): SignedBeaconBlock {
      vi.spyOn(chain.pubkeyCache, "size", "get").mockReturnValue(proposerIndex + 1);
      vi.spyOn(chain.clock, "currentSlotWithGossipDisparity", "get").mockReturnValue(deepClockSlot);
      const deepBlock = ssz.deneb.BeaconBlock.defaultValue();
      deepBlock.slot = deepClockSlot;
      deepBlock.proposerIndex = blockProposerIndex;
      forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce(null);
      forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce({slot: SLOTS_PER_EPOCH - 1} as ProtoBlock);
      regen.getPreState.mockResolvedValue(new BeaconStateView(generateCachedState()));
      return {signature, message: deepBlock};
    }

    it("rejects an invalid proposer signature before dialing a deep parent forward", async () => {
      const deepJob = setupDeepParent(proposerIndex);
      verifySignature.mockResolvedValue(false);

      await expectRejectedWithLodestarError(
        validateGossipBlock(config, chain, deepJob, ForkName.phase0),
        BlockErrorCode.PROPOSAL_SIGNATURE_INVALID
      );
      expect(regen.getPreState).not.toHaveBeenCalled();
    });

    it("rejects an unknown proposer before dialing a deep parent forward", async () => {
      const deepJob = setupDeepParent(proposerIndex + 1);

      await expectRejectedWithLodestarError(
        validateGossipBlock(config, chain, deepJob, ForkName.phase0),
        BlockErrorCode.UNKNOWN_PROPOSER
      );
      expect(verifySignature).not.toHaveBeenCalled();
      expect(regen.getPreState).not.toHaveBeenCalled();
    });

    it("rejects an invalid proposer signature before regenerating a parent state that is not cached", async () => {
      vi.spyOn(chain.pubkeyCache, "size", "get").mockReturnValue(proposerIndex + 1);
      forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce(null);
      forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce({slot: clockSlot - 1} as ProtoBlock);
      regen.getStateSync.mockReturnValue(null);
      verifySignature.mockResolvedValue(false);

      await expectRejectedWithLodestarError(
        validateGossipBlock(config, chain, job, ForkName.phase0),
        BlockErrorCode.PROPOSAL_SIGNATURE_INVALID
      );
      expect(regen.getState).not.toHaveBeenCalled();
      expect(regen.getPreState).not.toHaveBeenCalled();
    });
  });

  it("deneb - TOO_MANY_KZG_COMMITMENTS", async () => {
    // Fill up with kzg commitments
    block.body.blobKzgCommitments = Array.from(
      {length: denebConfig.getMaxBlobsPerBlock(denebConfig.DENEB_FORK_EPOCH)},
      () => new Uint8Array([0])
    );
    // Return not known for proposed block
    forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce(null);
    // Returned parent block is latter than proposed block
    forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce({slot: clockSlot - 1} as ProtoBlock);
    // Regen returns some state
    const state = new BeaconStateView(generateCachedState());
    regen.getState.mockResolvedValue(state);
    // BLS signature verifier returns valid
    verifySignature.mockResolvedValue(true);
    // Force proposer shuffling cache to return correct value
    vi.spyOn(state.cachedState.epochCtx, "getBeaconProposer").mockReturnValue(proposerIndex + 1);
    // Add one extra kzg commitment in the block so it goes over the limit
    (job as SignedBeaconBlock<ForkPostDeneb & ForkPreFulu>).message.body.blobKzgCommitments.push(new Uint8Array([0]));

    await expectRejectedWithLodestarError(
      validateGossipBlock(denebConfig, chain, job, ForkName.deneb),
      BlockErrorCode.TOO_MANY_KZG_COMMITMENTS
    );
  });

  it("deneb - valid", async () => {
    // Fill up with kzg commitments
    block.body.blobKzgCommitments = Array.from(
      {length: denebConfig.getMaxBlobsPerBlock(denebConfig.DENEB_FORK_EPOCH)},
      () => new Uint8Array([0])
    );
    // Return not known for proposed block
    forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce(null);
    // Returned parent block is latter than proposed block
    forkChoice.getBlockHexDefaultStatus.mockReturnValueOnce({slot: clockSlot - 1} as ProtoBlock);
    // Regen returns some state
    const state = new BeaconStateView(generateCachedState());
    regen.getState.mockResolvedValue(state);
    // BLS signature verifier returns valid
    verifySignature.mockResolvedValue(true);
    // Force proposer shuffling cache to return correct value
    vi.spyOn(state.cachedState.epochCtx, "getBeaconProposer").mockReturnValue(proposerIndex);
    // Keep number of kzg commitments as is so it stays within the limit

    await validateGossipBlock(denebConfig, chain, job, ForkName.deneb);
  });
});
