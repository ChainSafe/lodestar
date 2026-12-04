import {randomBytes} from "node:crypto";
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig, createChainForkConfig, defaultChainConfig} from "@lodestar/config";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {ForkName, ForkPostCapella, LEAF_OFFSET_BEACON_PROPOSER, NUMBER_OF_COLUMNS} from "@lodestar/params";
import {computeXmssLeafIndex, getBlockProposerSignatureSet, interopSecretKey} from "@lodestar/state-transition";
import {ColumnIndex, SignedBeaconBlock, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {BlockInputNoData} from "../../../../src/chain/blocks/blockInput/blockInput.js";
import {BlockInputSource} from "../../../../src/chain/blocks/blockInput/types.js";
import {PayloadEnvelopeInputSource} from "../../../../src/chain/blocks/payloadEnvelopeInput/types.js";
import {BlsSingleThreadVerifier} from "../../../../src/chain/bls/singleThread.js";
import {ChainEventEmitter} from "../../../../src/chain/emitter.js";
import {DataColumnSidecarValidationError} from "../../../../src/chain/errors/dataColumnSidecarError.js";
import {IBeaconChain} from "../../../../src/chain/interface.js";
import {getXmssPubkey} from "../../../../src/chain/pq/index.js";
import {INetwork} from "../../../../src/network/index.js";
import {PeerSyncMeta} from "../../../../src/network/peers/peersData.js";
import {PendingBlockInputStatus} from "../../../../src/sync/types.js";
import {
  DownloadByRootError,
  DownloadByRootErrorCode,
  downloadByRoot,
  fetchAndValidateBlock,
  fetchAndValidateColumns,
  fetchByRoot,
  fetchColumnsByRoot,
} from "../../../../src/sync/utils/downloadByRoot.js";
import {ROOT_SIZE} from "../../../../src/util/sszBytes.js";
import {BlockWithColumnsTestSet, config, generateBlockWithColumnSidecars, slots} from "../../../utils/blocksAndData.js";

describe("downloadByRoot.ts", () => {
  const peerIdStr = "1234567890abcdef1234567890abcdef";
  const peerMeta: PeerSyncMeta = {
    peerId: peerIdStr,
    client: "N/A",
    custodyColumns: Array.from({length: NUMBER_OF_COLUMNS}, (_, i) => i),
    earliestAvailableSlot: 0,
  };
  let network: INetwork;

  const beaconConfig = createBeaconConfig(config, Buffer.alloc(32, 0x01));
  const proposerIndex = 0;
  pubkeyCache.append(proposerIndex, interopSecretKey(proposerIndex).toPublicKey().toBytes());

  function getChain(): IBeaconChain {
    return {
      config: beaconConfig,
      forkChoice: {getFinalizedBlock: () => ({slot: 0})},
      pubkeyCache,
      bls: new BlsSingleThreadVerifier({metrics: null}),
      seenBlockInputCache: {
        isVerifiedProposerSignature: vi.fn().mockReturnValue(false),
        markVerifiedProposerSignature: vi.fn(),
      },
    } as unknown as IBeaconChain;
  }

  function signBlock(block: SignedBeaconBlock, signerIndex = block.message.proposerIndex): Uint8Array {
    const {signingRoot} = getBlockProposerSignatureSet(beaconConfig, block);
    block.signature = interopSecretKey(signerIndex).sign(signingRoot).toBytes();
    return config.getForkTypes(block.message.slot).BeaconBlock.hashTreeRoot(block.message);
  }

  function generateSignedBlock(
    forkName: ForkPostCapella,
    {
      blockProposerIndex = proposerIndex,
      signerIndex = blockProposerIndex,
    }: {
      blockProposerIndex?: number;
      signerIndex?: number;
    } = {}
  ): {block: SignedBeaconBlock; blockRoot: Uint8Array} {
    const block = config.getForkTypes(slots[forkName]).SignedBeaconBlock.defaultValue();
    block.message.slot = slots[forkName];
    block.message.proposerIndex = blockProposerIndex;
    block.message.parentRoot = Uint8Array.from(randomBytes(ROOT_SIZE));
    const blockRoot = signBlock(block, signerIndex);
    return {block, blockRoot};
  }

  describe("fetchAndValidateBlock", () => {
    afterEach(() => {
      vi.resetAllMocks();
    });

    for (const forkName of [ForkName.capella, ForkName.fulu, ForkName.gloas] as const) {
      it(`should return a ${forkName} block with matching root after verifying its proposer signature`, async () => {
        const {block, blockRoot} = generateSignedBlock(forkName);
        const chain = getChain();
        const verifySignatureSets = vi.spyOn(chain.bls, "verifySignatureSets");
        network = {
          sendBeaconBlocksByRoot: vi.fn(() => [block]),
        } as unknown as INetwork;

        const response = await fetchAndValidateBlock({config, chain, network, peerIdStr, blockRoot});

        expect(response).toBe(block);
        expect(verifySignatureSets).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({index: proposerIndex})], {
          verifyOnMainThread: false,
        });
        expect(chain.seenBlockInputCache.markVerifiedProposerSignature).not.toHaveBeenCalled();
      });

      it(`should throw error when a ${forkName} block with matching root has an invalid proposer signature`, async () => {
        const {block, blockRoot} = generateSignedBlock(forkName, {signerIndex: proposerIndex + 1});
        const chain = getChain();
        network = {
          sendBeaconBlocksByRoot: vi.fn(() => [block]),
        } as unknown as INetwork;

        await expect(fetchAndValidateBlock({config, chain, network, peerIdStr, blockRoot})).rejects.toMatchObject({
          type: {code: DownloadByRootErrorCode.PROPOSAL_SIGNATURE_INVALID},
        });
        expect(chain.seenBlockInputCache.markVerifiedProposerSignature).not.toHaveBeenCalled();
      });
    }

    it("should throw error when the proposer index is outside the pubkey cache", async () => {
      const {block, blockRoot} = generateSignedBlock(ForkName.capella, {
        blockProposerIndex: pubkeyCache.size,
        signerIndex: proposerIndex,
      });
      const chain = getChain();
      const verifySignatureSets = vi.spyOn(chain.bls, "verifySignatureSets");
      network = {
        sendBeaconBlocksByRoot: vi.fn(() => [block]),
      } as unknown as INetwork;

      await expect(fetchAndValidateBlock({config, chain, network, peerIdStr, blockRoot})).rejects.toMatchObject({
        type: {code: DownloadByRootErrorCode.UNKNOWN_PROPOSER},
      });
      expect(verifySignatureSets).not.toHaveBeenCalled();
    });

    describe("pq", () => {
      const pqChainConfig = createChainForkConfig({
        ...defaultChainConfig,
        ALTAIR_FORK_EPOCH: 0,
        BELLATRIX_FORK_EPOCH: 0,
        CAPELLA_FORK_EPOCH: 0,
        DENEB_FORK_EPOCH: 0,
        ELECTRA_FORK_EPOCH: 0,
        FULU_FORK_EPOCH: 0,
        GLOAS_FORK_EPOCH: 0,
        PQ_FORK_EPOCH: 0,
      });
      const pqConfig = createBeaconConfig(pqChainConfig, Buffer.alloc(32, 0x01));
      const slot = 9;

      function getPqChain(isValid: boolean): IBeaconChain {
        return {
          ...getChain(),
          config: pqConfig,
          pq: {verifySignatureSets: vi.fn().mockResolvedValue(isValid), verifyProofSets: vi.fn()},
        } as unknown as IBeaconChain;
      }

      function generatePqBlock(): {block: SignedBeaconBlock<ForkName.pq>; blockRoot: Uint8Array} {
        const block = ssz.pq.SignedBeaconBlock.defaultValue();
        block.message.slot = slot;
        block.message.proposerIndex = proposerIndex;
        block.message.parentRoot = Uint8Array.from(randomBytes(ROOT_SIZE));
        block.signature = Uint8Array.from(randomBytes(block.signature.length));
        return {block, blockRoot: ssz.pq.BeaconBlock.hashTreeRoot(block.message)};
      }

      it("should verify a pq block's proposer signature as leanXMSS at the proposer leaf", async () => {
        const {block, blockRoot} = generatePqBlock();
        const chain = getPqChain(true);
        const verifyBlsSignatureSets = vi.spyOn(chain.bls, "verifySignatureSets");
        network = {
          sendBeaconBlocksByRoot: vi.fn(() => [block]),
        } as unknown as INetwork;

        const response = await fetchAndValidateBlock({config: pqChainConfig, chain, network, peerIdStr, blockRoot});

        expect(response).toBe(block);
        expect(chain.pq.verifySignatureSets).toHaveBeenCalledExactlyOnceWith([
          {
            pubkey: getXmssPubkey(proposerIndex),
            leafIndex: computeXmssLeafIndex(slot, LEAF_OFFSET_BEACON_PROPOSER),
            signingRoot: getBlockProposerSignatureSet(pqConfig, block).signingRoot,
            signature: block.signature,
          },
        ]);
        expect(verifyBlsSignatureSets).not.toHaveBeenCalled();
        expect(chain.seenBlockInputCache.markVerifiedProposerSignature).not.toHaveBeenCalled();
      });

      it("should throw error when a pq block has an invalid leanXMSS proposer signature", async () => {
        const {block, blockRoot} = generatePqBlock();
        const chain = getPqChain(false);
        network = {
          sendBeaconBlocksByRoot: vi.fn(() => [block]),
        } as unknown as INetwork;

        await expect(
          fetchAndValidateBlock({config: pqChainConfig, chain, network, peerIdStr, blockRoot})
        ).rejects.toMatchObject({
          type: {code: DownloadByRootErrorCode.PROPOSAL_SIGNATURE_INVALID},
        });
        expect(chain.seenBlockInputCache.markVerifiedProposerSignature).not.toHaveBeenCalled();
      });
    });

    it("should throw error when no block is returned from network", async () => {
      const {blockRoot} = generateSignedBlock(ForkName.capella);
      network = {
        sendBeaconBlocksByRoot: vi.fn(() => []),
      } as unknown as INetwork;

      await expect(
        fetchAndValidateBlock({
          config,
          chain: getChain(),
          network,
          peerIdStr,
          blockRoot,
        })
      ).rejects.toThrow(DownloadByRootError);
    });

    it("should throw error when block root doesn't match requested root", async () => {
      const {block} = generateSignedBlock(ForkName.capella);
      network = {
        sendBeaconBlocksByRoot: vi.fn(() => [block]),
      } as unknown as INetwork;

      const invalidRoot = randomBytes(ROOT_SIZE);

      await expect(
        fetchAndValidateBlock({
          config,
          chain: getChain(),
          network,
          peerIdStr,
          blockRoot: invalidRoot,
        })
      ).rejects.toThrow(DownloadByRootError);
    });
  });

  describe("fetchAndValidateColumns", () => {
    const forkName = ForkName.fulu;
    let fuluBlockWithColumns: BlockWithColumnsTestSet<ForkName.fulu>;
    let missing: ColumnIndex[];

    beforeEach(() => {
      fuluBlockWithColumns = generateBlockWithColumnSidecars({forkName, returnBlobs: true});
      missing = [0, 1, 2, 3, 4, 5, 6, 7]; // Sample a subset of columns
    });

    afterEach(() => {
      vi.resetAllMocks();
    });

    it("should successfully fetch columns from network only", async () => {
      const neededColumns = fuluBlockWithColumns.columnSidecars.filter((c) => missing.includes(c.index));
      const sendDataColumnSidecarsByRootMock = vi.fn(() => Promise.resolve(neededColumns));
      network = {
        sendDataColumnSidecarsByRoot: sendDataColumnSidecarsByRootMock,
        custodyConfig: {
          custodyColumns: [0, 1, 2, 3, 4, 5],
          sampledColumns: missing,
        },
        logger: {
          error: vi.fn(),
        },
      } as unknown as INetwork;

      const response = await fetchAndValidateColumns({
        config,
        chain: null,
        network,
        forkName,
        peerMeta,
        blockRoot: fuluBlockWithColumns.blockRoot,
        block: fuluBlockWithColumns.block,
        missing,
      });

      expect(sendDataColumnSidecarsByRootMock).toHaveBeenCalledExactlyOnceWith(peerIdStr, [
        {blockRoot: fuluBlockWithColumns.blockRoot, columns: missing},
      ]);
      expect(response.result.map((c) => c.index)).toEqual(missing);
    });

    it("should throw error if column validation fails", async () => {
      // biome-ignore lint/style/noNonNullAssertion: exists
      const invalidColumn = ssz.fulu.DataColumnSidecar.clone(fuluBlockWithColumns.columnSidecars.at(1)!);
      // Corrupt the inclusion proof to make validation fail
      invalidColumn.kzgCommitmentsInclusionProof[0] = new Uint8Array(32).fill(255);

      const sendDataColumnSidecarsByRootMock = vi.fn(() =>
        Promise.resolve([
          fuluBlockWithColumns.columnSidecars[0],
          invalidColumn,
          fuluBlockWithColumns.columnSidecars.slice(2, 6),
        ])
      );
      network = {
        sendDataColumnSidecarsByRoot: sendDataColumnSidecarsByRootMock,
        custodyConfig: {
          custodyColumns: [0, 1, 2, 3, 4, 5],
          sampledColumns: [0, 1, 2, 3, 4, 5],
        },
        logger: {
          error: vi.fn(),
        },
      } as unknown as INetwork;

      await expect(
        fetchAndValidateColumns({
          config,
          chain: null,
          network,
          forkName,
          peerMeta,
          blockRoot: fuluBlockWithColumns.blockRoot,
          block: fuluBlockWithColumns.block,
          missing: [0, 1, 2, 3, 4, 5],
        })
      ).rejects.toThrow(DataColumnSidecarValidationError);
    });
  });

  describe("fetchByRoot", () => {
    afterEach(() => {
      vi.resetAllMocks();
    });

    it("does not fetch columns for bare-root gloas block sync", async () => {
      const block = ssz.gloas.SignedBeaconBlock.defaultValue();
      block.message.slot = slots.gloas;
      block.message.proposerIndex = proposerIndex;
      block.message.body.signedExecutionPayloadBid.message.blobKzgCommitments = [Buffer.alloc(48, 0x11)];
      const blockRoot = signBlock(block);
      const sendBeaconBlocksByRoot = vi.fn(() => Promise.resolve([block]));
      const sendDataColumnSidecarsByRoot = vi.fn();
      network = {
        sendBeaconBlocksByRoot,
        sendDataColumnSidecarsByRoot,
      } as unknown as INetwork;

      const response = await fetchByRoot({
        config,
        chain: getChain(),
        network,
        peerMeta,
        blockRoot,
        cacheItem: {
          status: PendingBlockInputStatus.pending,
          rootHex: toRootHex(blockRoot),
          timeAddedSec: 0,
          peerIdStrings: new Set(),
        },
      });

      expect(sendBeaconBlocksByRoot).toHaveBeenCalledOnce();
      expect(sendDataColumnSidecarsByRoot).not.toHaveBeenCalled();
      expect(response.result.block).toEqual(block);
      expect(response.result.columnSidecars).toBeUndefined();
    });
  });

  describe("downloadByRoot", () => {
    afterEach(() => {
      vi.resetAllMocks();
    });

    it("seeds the payload input of a downloaded gloas block as unvalidated", async () => {
      const block = ssz.gloas.SignedBeaconBlock.defaultValue();
      block.message.slot = slots.gloas;
      block.message.proposerIndex = proposerIndex;
      const blockRoot = signBlock(block);
      const rootHex = toRootHex(blockRoot);
      network = {sendBeaconBlocksByRoot: vi.fn(() => Promise.resolve([block]))} as unknown as INetwork;
      const blockInput = BlockInputNoData.createFromBlock({
        block,
        blockRootHex: rootHex,
        forkName: ForkName.gloas,
        daOutOfRange: false,
        source: BlockInputSource.byRoot,
        seenTimestampSec: 0,
        peerIdStr,
      });
      const addPayloadInput = vi.fn();
      const chain = {
        ...getChain(),
        custodyConfig: {sampledColumns: [], custodyColumns: []},
        seenBlockInputCache: {
          isVerifiedProposerSignature: vi.fn().mockReturnValue(false),
          markVerifiedProposerSignature: vi.fn(),
          getByBlock: vi.fn().mockReturnValue(blockInput),
        },
        seenPayloadEnvelopeInputCache: {add: addPayloadInput},
      } as unknown as IBeaconChain;

      await downloadByRoot({
        config,
        chain,
        network,
        emitter: new ChainEventEmitter(),
        peerMeta,
        cacheItem: {
          status: PendingBlockInputStatus.pending,
          rootHex,
          timeAddedSec: 0,
          peerIdStrings: new Set(),
        },
      });

      expect(addPayloadInput).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({blockRootHex: rootHex, source: PayloadEnvelopeInputSource.byRoot}),
        {unvalidated: true}
      );
    });
  });

  describe("fetchColumnsByRoot", () => {
    let fuluBlockWithColumns: BlockWithColumnsTestSet<ForkName.fulu>;
    beforeAll(() => {
      fuluBlockWithColumns = generateBlockWithColumnSidecars({forkName: ForkName.fulu});
      network = {
        sendDataColumnSidecarsByRoot: vi.fn(() => fuluBlockWithColumns.columnSidecars),
      } as unknown as INetwork;
    });
    afterAll(() => {
      vi.resetAllMocks();
    });
    it("should fetch missing columnSidecars ByRoot from network", async () => {
      const blockRoot = fuluBlockWithColumns.blockRoot;
      const missing = fuluBlockWithColumns.columnSidecars.map((c) => c.index);
      const response = await fetchColumnsByRoot({
        network,
        peerMeta,
        blockRoot,
        missing,
      });
      expect(response).toEqual(fuluBlockWithColumns.columnSidecars);
      expect(network.sendDataColumnSidecarsByRoot).toHaveBeenCalledOnce();
      expect(network.sendDataColumnSidecarsByRoot).toHaveBeenCalledWith(peerIdStr, [{blockRoot, columns: missing}]);
    });
  });
});
