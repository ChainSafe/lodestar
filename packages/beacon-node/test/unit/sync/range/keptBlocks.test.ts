import {describe, expect, it, vi} from "vitest";
import {BeaconConfig, createBeaconConfig, createChainForkConfig} from "@lodestar/config";
import {ProtoBlock} from "@lodestar/fork-choice";
import {ForkName, GENESIS_EPOCH, GENESIS_SLOT, SLOTS_PER_EPOCH} from "@lodestar/params";
import {ISignatureSet, computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {DataColumnSidecar, Epoch, SignedBeaconBlock, Slot, fulu, gloas, ssz} from "@lodestar/types";
import {byteArrayEquals, toRootHex} from "@lodestar/utils";
import {IBlockInput} from "../../../../src/chain/blocks/blockInput/types.js";
import {ChainEventEmitter} from "../../../../src/chain/emitter.js";
import {SeenPayloadEnvelopeInput} from "../../../../src/chain/seenCache/seenPayloadEnvelopeInput.js";
import {ZERO_HASH} from "../../../../src/constants/index.js";
import {PeerAction} from "../../../../src/network/index.js";
import {RangeSync} from "../../../../src/sync/range/range.js";
import {SerializedCache} from "../../../../src/util/serializedCache.js";
import {getMockedBeaconChain} from "../../../mocks/mockedBeaconChain.js";
import {getMockedNetwork} from "../../../mocks/mockedNetwork.js";
import {
  FULU_FORK_EPOCH,
  GLOAS_FORK_EPOCH,
  clock,
  custodyConfig,
  config as forkConfig,
  generateBlock,
  generateBlockWithColumnSidecars,
} from "../../../utils/blocksAndData.js";

const {SeenBlockInput} = await vi.importActual<
  typeof import("../../../../src/chain/seenCache/seenGossipBlockInput.js")
>("../../../../src/chain/seenCache/seenGossipBlockInput.js");

const NO_SIGNATURE = ssz.BLSSignature.defaultValue();

type PeerData = {
  block: SignedBeaconBlock;
  blockRoot: Uint8Array;
  columnSidecars: DataColumnSidecar[];
};

type SlotRange = {startSlot: Slot; count: number};

describe("sync / range / blocks kept from an earlier response", () => {
  const validatorCount = 2 ** 20;

  function startSync({
    config,
    startEpoch,
    targetRoot,
    dataByPeer,
    finalizedBlock,
  }: {
    config: BeaconConfig;
    startEpoch: Epoch;
    targetRoot: Uint8Array;
    dataByPeer: Record<string, PeerData[]>;
    finalizedBlock?: Pick<ProtoBlock, "slot" | "blockRoot">;
  }) {
    const chain = getMockedBeaconChain({config});
    const cacheModules = {
      config,
      clock,
      custodyConfig,
      chainEvents: new ChainEventEmitter(),
      signal: new AbortController().signal,
      serializedCache: new SerializedCache(),
      metrics: null,
      logger: chain.logger,
    };
    const seenBlockInputCache = new SeenBlockInput(cacheModules);
    const importedRoots = new Set<string>();
    Object.assign(chain, {
      anchorStateLatestBlockSlot: 0,
      clock,
      custodyConfig,
      pubkeyCache: {size: validatorCount},
      bls: {
        verifySignatureSets: async (sets: ISignatureSet[]) =>
          sets.every(({signature}) => !byteArrayEquals(signature, NO_SIGNATURE)),
      },
      seenBlockInputCache,
      seenPayloadEnvelopeInputCache: new SeenPayloadEnvelopeInput({
        ...cacheModules,
        forkChoice: chain.forkChoice,
        db: {} as never,
        seenBlockInputCache,
      }),
      processChainSegment: async (blocks: IBlockInput[]) => {
        for (const block of blocks) importedRoots.add(block.blockRootHex);
        return {orphaned: [], skipped: []};
      },
    });
    chain.getHeadState.mockReturnValue({forkName: ForkName.fulu} as ReturnType<typeof chain.getHeadState>);
    chain.forkChoice.getFinalizedCheckpoint.mockReturnValue({epoch: startEpoch} as never);
    chain.forkChoice.getFinalizedBlock.mockReturnValue(finalizedBlock as ProtoBlock);
    chain.forkChoice.hasBlock.mockImplementation((root) => importedRoots.has(toRootHex(root)));

    const network = getMockedNetwork();
    const getData = (peer: string, {startSlot, count}: SlotRange): PeerData[] =>
      dataByPeer[peer].filter(({block}) => block.message.slot >= startSlot && block.message.slot < startSlot + count);
    Object.assign(network, {
      sendBeaconBlocksByRange: async (peer: string, req: SlotRange) => getData(peer, req).map(({block}) => block),
      sendDataColumnSidecarsByRange: async (peer: string, req: fulu.DataColumnSidecarsByRangeRequest) =>
        getData(peer, req).flatMap((d) => d.columnSidecars.filter((c) => req.columns.includes(c.index))),
      sendExecutionPayloadEnvelopesByRange: async (peer: string, req: SlotRange) =>
        getData(peer, req).map(({block, blockRoot}) => {
          const envelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
          envelope.message.beaconBlockRoot = blockRoot;
          envelope.message.payload.slotNumber = block.message.slot;
          return envelope;
        }),
      getConnectedPeerSyncMeta: (peerId: string) => ({
        peerId,
        client: "",
        custodyColumns: custodyConfig.sampledColumns,
        earliestAvailableSlot: 0,
      }),
      reStatusPeers: async () => {},
      reportPeer: vi.fn(),
    });

    const rangeSync = new RangeSync({chain, network, config, logger: chain.logger, metrics: null});
    const localStatus = {...ssz.fulu.Status.defaultValue(), finalizedEpoch: startEpoch};
    const remoteStatus = {...localStatus, finalizedEpoch: startEpoch + 1, finalizedRoot: targetRoot};
    // The first peer is asked for the first batch
    for (const peer of Object.keys(dataByPeer)) {
      rangeSync.addPeer(peer, localStatus, remoteStatus);
    }

    return {network, importedRoots, rangeSync};
  }

  it.each<{fork: ForkName.fulu | ForkName.gloas; title: string; proposerIndex: number; hasBlobs: boolean}>([
    {fork: ForkName.fulu, title: "an invalid signature", proposerIndex: 0, hasBlobs: true},
    {fork: ForkName.fulu, title: "an unknown proposer", proposerIndex: validatorCount, hasBlobs: true},
    {fork: ForkName.fulu, title: "an invalid signature at a slot without blobs", proposerIndex: 0, hasBlobs: false},
    {fork: ForkName.gloas, title: "an invalid signature", proposerIndex: 0, hasBlobs: true},
    {fork: ForkName.gloas, title: "an invalid signature at a slot without blobs", proposerIndex: 0, hasBlobs: false},
  ])("$fork: only reports the peer that sent blocks with $title", async ({fork, proposerIndex, hasBlobs}) => {
    const startEpoch = fork === ForkName.fulu ? FULU_FORK_EPOCH : GLOAS_FORK_EPOCH;
    const startSlot = computeStartSlotAtEpoch(startEpoch);

    const canonical = hasBlobs
      ? generateBlockWithColumnSidecars({forkName: fork, slot: startSlot, parentRoot: ZERO_HASH})
      : {...generateBlock({forkName: fork, slot: startSlot, parentRoot: ZERO_HASH}), columnSidecars: []};
    const target = ssz[fork].SignedBeaconBlock.defaultValue();
    target.message.slot = startSlot + SLOTS_PER_EPOCH;
    target.message.parentRoot = canonical.blockRoot;
    const targetRoot = ssz[fork].BeaconBlock.hashTreeRoot(target.message as fulu.BeaconBlock & gloas.BeaconBlock);

    // Commits to blobs but has no columns, so the batch is kept and other peers are asked for them
    const invented = ssz[fork].SignedBeaconBlock.defaultValue();
    invented.message.slot = startSlot;
    invented.message.proposerIndex = proposerIndex;
    const commitments = [Buffer.alloc(48, 0x11)];
    if (fork === ForkName.gloas) {
      (invented as gloas.SignedBeaconBlock).message.body.signedExecutionPayloadBid.message.blobKzgCommitments =
        commitments;
    } else {
      (invented as fulu.SignedBeaconBlock).message.body.blobKzgCommitments = commitments;
    }
    const inventedRoot = ssz[fork].BeaconBlock.hashTreeRoot(invented.message as fulu.BeaconBlock & gloas.BeaconBlock);

    const honestData: PeerData[] = [canonical, {block: target, blockRoot: targetRoot, columnSidecars: []}];
    const dataByPeer: Record<string, PeerData[]> = {
      attacker: [{block: invented, blockRoot: inventedRoot, columnSidecars: []}],
      honest1: honestData,
      honest2: honestData,
    };

    const {network, importedRoots, rangeSync} = startSync({
      config: createBeaconConfig(forkConfig, ZERO_HASH),
      startEpoch,
      targetRoot,
      dataByPeer,
    });

    await vi.waitFor(() => expect(network.reportPeer).toHaveBeenCalled());
    expect(network.reportPeer).toHaveBeenCalledExactlyOnceWith(
      "attacker",
      PeerAction.LowToleranceError,
      expect.any(String)
    );
    await vi.waitFor(() => expect(importedRoots).toEqual(new Set([canonical.rootHex, toRootHex(targetRoot)])));
    expect(network.reportPeer).toHaveBeenCalledTimes(1);
    rangeSync.close();
  });

  describe("genesis block", () => {
    const config = createBeaconConfig(
      createChainForkConfig({
        ...forkConfig,
        DENEB_FORK_EPOCH: GENESIS_EPOCH,
        ELECTRA_FORK_EPOCH: GENESIS_EPOCH,
        FULU_FORK_EPOCH: GENESIS_EPOCH,
        GLOAS_FORK_EPOCH: GENESIS_EPOCH,
      }),
      ZERO_HASH
    );
    const toPeerData = (block: gloas.SignedBeaconBlock): PeerData => ({
      block,
      blockRoot: ssz.gloas.BeaconBlock.hashTreeRoot(block.message),
      columnSidecars: [],
    });

    // Peers serve the genesis block without a signature
    const genesis = toPeerData(ssz.gloas.SignedBeaconBlock.defaultValue());
    const genesisRootHex = toRootHex(genesis.blockRoot);
    const child = generateBlockWithColumnSidecars({forkName: ForkName.gloas, slot: 1, parentRoot: genesis.blockRoot});
    const targetBlock = ssz.gloas.SignedBeaconBlock.defaultValue();
    targetBlock.message.slot = SLOTS_PER_EPOCH;
    targetBlock.message.parentRoot = child.blockRoot;
    const target = toPeerData(targetBlock);
    const canonicalRoots = new Set([genesisRootHex, child.rootHex, toRootHex(target.blockRoot)]);
    const honestData: PeerData[] = [genesis, child, target];

    it.each<{title: string; finalizedBlock: Pick<ProtoBlock, "slot" | "blockRoot">}>([
      {title: "is finalized", finalizedBlock: {slot: GENESIS_SLOT, blockRoot: genesisRootHex}},
      {title: "is not known", finalizedBlock: {slot: SLOTS_PER_EPOCH - 1, blockRoot: toRootHex(ZERO_HASH)}},
    ])("keeps it if it $title", async ({finalizedBlock}) => {
      const {network, importedRoots, rangeSync} = startSync({
        config,
        startEpoch: GENESIS_EPOCH,
        targetRoot: target.blockRoot,
        dataByPeer: {noColumns: honestData.map((d) => ({...d, columnSidecars: []})), honest: honestData},
        finalizedBlock,
      });

      await vi.waitFor(() => expect(importedRoots).toEqual(canonicalRoots));
      expect(network.reportPeer).not.toHaveBeenCalled();
      rangeSync.close();
    });

    it("only reports the peer that sent an invented one", async () => {
      const inventedBlock = ssz.gloas.SignedBeaconBlock.defaultValue();
      inventedBlock.message.body.signedExecutionPayloadBid.message.blobKzgCommitments = [Buffer.alloc(48, 0x11)];
      const {network, importedRoots, rangeSync} = startSync({
        config,
        startEpoch: GENESIS_EPOCH,
        targetRoot: target.blockRoot,
        dataByPeer: {attacker: [toPeerData(inventedBlock)], honest1: honestData, honest2: honestData},
        finalizedBlock: {slot: GENESIS_SLOT, blockRoot: genesisRootHex},
      });

      await vi.waitFor(() => expect(importedRoots).toEqual(canonicalRoots));
      expect(network.reportPeer).toHaveBeenCalledExactlyOnceWith(
        "attacker",
        PeerAction.LowToleranceError,
        expect.any(String)
      );
      rangeSync.close();
    });
  });
});
