import {Mock, beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig} from "@lodestar/config";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {IBeaconStateViewGloas, ISignatureSet} from "@lodestar/state-transition";
import {gloas, ssz} from "@lodestar/types";
import {byteArrayEquals} from "@lodestar/utils";
import {BlockInputNoData} from "../../../../src/chain/blocks/blockInput/blockInput.js";
import {BlockInputSource} from "../../../../src/chain/blocks/blockInput/types.js";
import {
  PayloadEnvelopeInput,
  PayloadEnvelopeInputSource,
} from "../../../../src/chain/blocks/payloadEnvelopeInput/index.js";
import {IBlsVerifier} from "../../../../src/chain/bls/index.js";
import {ChainEventEmitter} from "../../../../src/chain/emitter.js";
import {SeenBlockInput} from "../../../../src/chain/seenCache/seenGossipBlockInput.js";
import {SeenPayloadEnvelopeInput} from "../../../../src/chain/seenCache/seenPayloadEnvelopeInput.js";
import {ZERO_HASH} from "../../../../src/constants/index.js";
import {IBeaconDb} from "../../../../src/db/index.js";
import {Batch} from "../../../../src/sync/range/batch.js";
import {SyncChain} from "../../../../src/sync/range/chain.js";
import {RangeSync} from "../../../../src/sync/range/range.js";
import {downloadByRange} from "../../../../src/sync/utils/downloadByRange.js";
import {RangeSyncType} from "../../../../src/sync/utils/remoteSyncType.js";
import {SerializedCache} from "../../../../src/util/serializedCache.js";
import {getMockedBeaconChain} from "../../../mocks/mockedBeaconChain.js";
import {getMockedNetwork} from "../../../mocks/mockedNetwork.js";
import {
  GLOAS_FORK_EPOCH,
  clock,
  config as forkConfig,
  generateBlockWithColumnSidecars,
} from "../../../utils/blocksAndData.js";
import {validPeerIdStr} from "../../../utils/peer.js";

vi.mock("../../../../src/sync/range/chain.js", () => ({
  SyncChain: vi.fn().mockImplementation(function MockedSyncChain(...args: ConstructorParameters<typeof SyncChain>) {
    return {firstBatchEpoch: args[0], target: args[1], syncType: args[2], addPeer: vi.fn(), startSyncing: vi.fn()};
  }),
}));

vi.mock("../../../../src/sync/utils/downloadByRange.js", async (importActual) => ({
  ...(await importActual<typeof import("../../../../src/sync/utils/downloadByRange.js")>()),
  downloadByRange: vi.fn(),
}));

const VALID_SIGNATURE = Buffer.alloc(96, 1);
const INVALID_SIGNATURE = Buffer.alloc(96, 2);

describe("sync / range / cached payload envelopes", () => {
  const config = createBeaconConfig(forkConfig, ZERO_HASH);
  const slot = GLOAS_FORK_EPOCH * SLOTS_PER_EPOCH;
  const {block, blockRoot, rootHex, columnSidecars} = generateBlockWithColumnSidecars({forkName: ForkName.gloas, slot});
  const [firstColumn, secondColumn] = columnSidecars;
  const custodyConfig = {sampledColumns: [0, 1], custodyColumns: [0, 1]};

  let cache: SeenPayloadEnvelopeInput;
  let chain: ReturnType<typeof getMockedBeaconChain>;
  let verifySignatureSets: Mock<IBlsVerifier["verifySignatureSets"]>;

  beforeEach(() => {
    vi.clearAllMocks();
    chain = getMockedBeaconChain({config});
    cache = new SeenPayloadEnvelopeInput({
      config,
      clock,
      forkChoice: chain.forkChoice,
      chainEvents: new ChainEventEmitter(),
      signal: new AbortController().signal,
      serializedCache: new SerializedCache(),
      db: {} as IBeaconDb,
      seenBlockInputCache: chain.seenBlockInputCache as unknown as SeenBlockInput,
      custodyConfig: custodyConfig as never,
      metrics: null,
      logger: chain.logger,
    });
    verifySignatureSets = vi.fn(async (sets: ISignatureSet[]) =>
      sets.every(({signature}) => byteArrayEquals(signature, VALID_SIGNATURE))
    );
    Object.assign(chain, {seenPayloadEnvelopeInputCache: cache, custodyConfig, bls: {verifySignatureSets}});
    mockHeadState(() => ({pubkey: Buffer.alloc(48, 1)}));
  });

  function mockHeadState(getBuilder: () => {pubkey: Uint8Array}): void {
    chain.getHeadState.mockReturnValue({
      forkName: ForkName.gloas,
      latestBlockHeader: ssz.phase0.BeaconBlockHeader.defaultValue(),
      latestExecutionPayloadBid: ssz.gloas.ExecutionPayloadBid.defaultValue(),
      getBuilder,
    } as unknown as IBeaconStateViewGloas);
  }

  function signedEnvelope(signature: Uint8Array): gloas.SignedExecutionPayloadEnvelope {
    const envelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
    envelope.message.beaconBlockRoot = blockRoot;
    envelope.message.payload.slotNumber = slot;
    envelope.message.builderIndex = block.message.body.signedExecutionPayloadBid.message.builderIndex;
    return {...envelope, signature};
  }

  function cacheInput(
    envelope: gloas.SignedExecutionPayloadEnvelope | null,
    source = PayloadEnvelopeInputSource.byRange
  ): PayloadEnvelopeInput {
    const props = {
      blockRootHex: rootHex,
      block,
      forkName: ForkName.gloas,
      ...custodyConfig,
      seenTimestampSec: 0,
      source,
    };
    const input = cache.add(props as Parameters<typeof cache.add>[0]);
    if (envelope) input.addPayloadEnvelope({envelope, source, seenTimestampSec: 0});
    return input;
  }

  /** Downloads a batch with one block, `batchInput` is set if the batch already has the block */
  async function download(
    envelope: gloas.SignedExecutionPayloadEnvelope | null,
    batchInput?: PayloadEnvelopeInput
  ): Promise<PayloadEnvelopeInput | undefined> {
    const blockInput = BlockInputNoData.createFromBlock({
      block,
      blockRootHex: rootHex,
      forkName: ForkName.gloas,
      daOutOfRange: false,
      source: BlockInputSource.byRange,
      seenTimestampSec: 0,
    });
    chain.seenBlockInputCache.getByBlock.mockReturnValue(blockInput);
    vi.mocked(downloadByRange).mockResolvedValue({
      result: {
        responses: {validatedBlocks: batchInput ? [] : [{block, blockRoot}]},
        payloadEnvelopes: envelope && new Map([[slot, envelope]]),
      },
      warnings: null,
    });
    const rangeSync = new RangeSync({chain, network: getMockedNetwork(), config, logger: chain.logger, metrics: null});
    const localStatus = ssz.fulu.Status.defaultValue();
    rangeSync.addPeer(validPeerIdStr, localStatus, {...localStatus, finalizedEpoch: 1});
    const {downloadByRange: downloadBatch} = vi.mocked(SyncChain).mock.calls[0][3];
    const batch = {
      getBlocks: () => (batchInput ? [blockInput] : []),
      getRequestsForPeer: () => ({}),
      getPayloadEnvelopes: () => batchInput && new Map([[slot, batchInput]]),
      getMetadata: () => ({}),
    } as unknown as Batch;
    const peer = {peerId: "honest", client: "lodestar", custodyColumns: []};
    const {result} = await downloadBatch(peer, batch, RangeSyncType.Finalized);
    return result.payloadEnvelopes?.get(slot);
  }

  it.each([
    {cached: "valid envelope", signature: VALID_SIGNATURE, replaced: false},
    {cached: "invalid signature", signature: INVALID_SIGNATURE, replaced: true},
    {cached: "envelope of an unknown builder", signature: VALID_SIGNATURE, replaced: true},
    {cached: "envelope signed by another builder", signature: VALID_SIGNATURE, replaced: true},
  ])(
    "reuses the envelope of an earlier download only if it is valid, $cached",
    async ({cached, signature, replaced}) => {
      const cachedEnvelope = signedEnvelope(signature);
      if (cached === "envelope of an unknown builder") {
        mockHeadState(() => {
          throw Error("Unknown builder");
        });
      }
      if (cached === "envelope signed by another builder") {
        cachedEnvelope.message.builderIndex++;
      }
      const cachedInput = cacheInput(cachedEnvelope);
      for (const columnSidecar of [firstColumn, secondColumn]) {
        cachedInput.addColumn({columnSidecar, source: PayloadEnvelopeInputSource.byRange, seenTimestampSec: 0});
      }
      const envelope = signedEnvelope(VALID_SIGNATURE);

      const input = await download(envelope);

      expect(input?.getPayloadEnvelope()).toBe(replaced ? envelope : cachedEnvelope);
      expect(input?.hasComputedAllData()).toBe(true);
      expect(cache.get(rootHex)).toBe(input);
      // An import or another sync chain may still use the input of the earlier download
      expect(cachedInput.getPayloadEnvelope()).toBe(cachedEnvelope);
    }
  );

  it("does not use an invalid envelope of an earlier download if the peer sends none", async () => {
    cacheInput(signedEnvelope(INVALID_SIGNATURE));

    expect((await download(null))?.hasPayloadEnvelope()).toBe(false);
  });

  it("replaces an invalid envelope that another sync chain added to the input of the batch", async () => {
    const batchInput = cacheInput(signedEnvelope(INVALID_SIGNATURE));
    const envelope = signedEnvelope(VALID_SIGNATURE);

    expect((await download(envelope, batchInput))?.getPayloadEnvelope()).toBe(envelope);
  });

  it("does not verify an envelope received over gossip again", async () => {
    const input = cacheInput(signedEnvelope(VALID_SIGNATURE), PayloadEnvelopeInputSource.gossip);

    expect(await download(signedEnvelope(VALID_SIGNATURE))).toBe(input);
    expect(verifySignatureSets).not.toHaveBeenCalled();
  });
});
