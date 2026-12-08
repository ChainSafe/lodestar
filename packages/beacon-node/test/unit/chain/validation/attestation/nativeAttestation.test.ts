import {EventEmitter} from "node:events";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {ExecutionStatus} from "@lodestar/fork-choice";
import {
  type NativeAttestationResults,
  gossipValidation,
  nativeAttestationCode,
} from "@lodestar/native/gossip-validation";
import {ForkName} from "@lodestar/params";
import {IBeaconStateView, NativeBeaconStateView} from "@lodestar/state-transition";
import {AttestationError, AttestationErrorCode, GossipAction} from "../../../../../src/chain/errors/index.js";
import {IBeaconChain} from "../../../../../src/chain/index.js";
import {SeenAttesters} from "../../../../../src/chain/seenCache/seenAttesters.js";
import {
  GossipAttestation,
  validateGossipAttestationsSameAttData,
} from "../../../../../src/chain/validation/attestation.js";
import {
  NativeAttestationValidator,
  NativeSeenAttesters,
} from "../../../../../src/chain/validation/nativeAttestation.js";

vi.mock("@lodestar/native/gossip-validation", async (importOriginal) => {
  const original = await importOriginal<typeof import("@lodestar/native/gossip-validation")>();
  return {
    ...original,
    gossipValidation: {
      publish: vi.fn(),
      cacheShufflings: vi.fn(() => true),
      clear: vi.fn(),
      validateAttestations: vi.fn(),
      advanceSeen: vi.fn(),
      markSeen: vi.fn(),
      isSeen: vi.fn(() => false),
    },
  };
});
vi.mock("../../../../../src/chain/validation/attestation.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../../../src/chain/validation/attestation.js")>();
  return {...original, validateGossipAttestationsSameAttData: vi.fn()};
});

const {
  valid,
  fallback,
  invalidSubnetId,
  futureSlot,
  attestationAlreadyKnown,
  executionPayloadNotSeen,
  invalidPayloadStatusValue,
  badTargetEpoch,
  nonZeroAttestationDataIndex,
} = nativeAttestationCode;

function attestation(subnet = 3, payloadVote = false): GossipAttestation {
  const serializedData = new Uint8Array(240);
  // AttestationData.index, the payload status of a gloas vote.
  serializedData[24] = payloadVote ? 1 : 0;
  return {attestation: null, serializedData, attSlot: 0, attDataBase64: "", subnet};
}

function nativeResults(
  codes: number[],
  opts: {signatureValid?: number[]; validators?: number[]; expectedSubnets?: number[]} = {}
): NativeAttestationResults {
  const n = codes.length;
  return {
    codes: Uint8Array.from(codes),
    signatureValid: Uint8Array.from(opts.signatureValid ?? Array(n).fill(1)),
    validatorIndices: Float64Array.from(opts.validators ?? codes.map((_, i) => i)),
    committeeIndices: new Uint32Array(n),
    committeePositions: Uint32Array.from(codes.map((_, i) => i)),
    committeeSizes: new Uint32Array(n).fill(64),
    expectedSubnets: Uint8Array.from(opts.expectedSubnets ?? Array(n).fill(3)),
    dataRoot: new Uint8Array(32),
    signingRoot: new Uint8Array(32),
  };
}

function errorCode(result: {err: Error | null}): string | null {
  if (result.err === null) return null;
  return result.err instanceof AttestationError ? result.err.type.code : "ERROR";
}

describe("NativeAttestationValidator", () => {
  let chain: IBeaconChain;
  let validator: NativeAttestationValidator;
  const validateNative = vi.mocked(gossipValidation.validateAttestations);
  const validateTs = vi.mocked(validateGossipAttestationsSameAttData);

  beforeEach(() => {
    chain = {
      emitter: new EventEmitter(),
      clock: {slotWithFutureTolerance: () => 100, slotWithPastTolerance: () => 100},
      config: {MAXIMUM_GOSSIP_CLOCK_DISPARITY: 500},
      seenAttesters: new SeenAttesters(),
      opts: {minSameMessageSignatureSetsToBatch: 2},
      getHeadState: () => ({}),
      shufflingCache: {setStateListener: vi.fn()},
      forkChoice: {
        getAllNodes: () => [],
        getFinalizedBlock: () => ({slot: 0}),
        getBlockDefaultStatus: () => ({slot: 0, blockRoot: "0x", targetRoot: "0x"}),
        getBlockHex: () => ({executionStatus: ExecutionStatus.Valid}),
      },
    } as unknown as IBeaconChain;
    validator = new NativeAttestationValidator(chain, "on", {debug: vi.fn(), warn: vi.fn()} as never, null);
  });

  afterEach(() => {
    validator.close();
    vi.clearAllMocks();
  });

  it("runs the seen attester check before the signature and inserts in message order", async () => {
    chain.seenAttesters.add(0, 13);
    validateNative.mockResolvedValue(
      nativeResults([valid, valid, valid, valid, valid, valid], {
        validators: [10, 11, 12, 12, 13, 10],
        signatureValid: [1, 1, 0, 1, 0, 1],
      })
    );
    const {results} = await validator.validate(
      ForkName.fulu,
      Array.from({length: 6}, () => attestation())
    );
    expect(results.map(errorCode)).toEqual([
      null,
      null,
      AttestationErrorCode.INVALID_SIGNATURE,
      null,
      // Already seen before the batch: ignored even with a bad signature, as TypeScript does.
      AttestationErrorCode.ATTESTATION_ALREADY_KNOWN,
      // Accepted earlier in this batch.
      AttestationErrorCode.ATTESTATION_ALREADY_KNOWN,
    ]);
    for (const index of [10, 11, 12]) expect(chain.seenAttesters.isKnown(0, index)).toBe(true);
    expect(validateTs).not.toHaveBeenCalled();
  });

  it("maps native rejections to attestation errors", async () => {
    validateNative.mockResolvedValue(nativeResults([invalidSubnetId, futureSlot], {expectedSubnets: [5, 0]}));
    const {results} = await validator.validate(ForkName.fulu, [attestation(3), attestation(3)]);
    const [subnet, future] = results.map((r) => r.err as AttestationError);
    expect(subnet.action).toBe(GossipAction.REJECT);
    expect(subnet.type).toEqual({code: AttestationErrorCode.INVALID_SUBNET_ID, received: 3, expected: 5});
    expect(future.action).toBe(GossipAction.IGNORE);
    expect(future.type).toMatchObject({code: AttestationErrorCode.FUTURE_SLOT, latestPermissibleSlot: 100});
  });

  it("sends only the fallback messages to the TypeScript path", async () => {
    const fallbackError = new AttestationError(GossipAction.IGNORE, {code: AttestationErrorCode.BAD_TARGET_EPOCH});
    validateNative.mockResolvedValue(nativeResults([valid, fallback]));
    validateTs.mockResolvedValue({results: [{err: fallbackError}], batchableBls: false});
    const attestations = [attestation(), attestation()];
    const {results} = await validator.validate(ForkName.fulu, attestations);
    expect(validateTs).toHaveBeenCalledWith(ForkName.fulu, chain, [attestations[1]]);
    expect(results[0].err).toBeNull();
    expect(results[1].err).toBe(fallbackError);
  });

  it("leaves votes for a block pruned since the snapshot to the TypeScript path", async () => {
    chain.forkChoice.getBlockDefaultStatus = () => null;
    const pruned = new AttestationError(GossipAction.IGNORE, {
      code: AttestationErrorCode.UNKNOWN_OR_PREFINALIZED_BEACON_BLOCK_ROOT,
      root: "0x",
    });
    validateNative.mockResolvedValue(nativeResults([valid, invalidSubnetId, futureSlot]));
    validateTs.mockResolvedValue({results: [{err: pruned}, {err: pruned}], batchableBls: false});
    const attestations = [attestation(), attestation(), attestation()];
    const {results} = await validator.validate(ForkName.fulu, attestations);
    expect(validateTs).toHaveBeenCalledWith(ForkName.fulu, chain, [attestations[0], attestations[1]]);
    expect(results.map(errorCode)).toEqual([
      AttestationErrorCode.UNKNOWN_OR_PREFINALIZED_BEACON_BLOCK_ROOT,
      AttestationErrorCode.UNKNOWN_OR_PREFINALIZED_BEACON_BLOCK_ROOT,
      AttestationErrorCode.FUTURE_SLOT,
    ]);
  });

  it("keeps the shufflings of native states the shuffling cache processes until closed", async () => {
    const setStateListener = vi.mocked(chain.shufflingCache.setStateListener);
    const listener = setStateListener.mock.calls[0][0];
    if (listener === null) throw Error("no state listener");
    const binding = {};
    const nativeState = Object.assign(Object.create(NativeBeaconStateView.prototype), {binding}) as IBeaconStateView;
    const nextTick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
    // The mocked head state is not native, so each publish clears the snapshot.
    const publishes = vi.mocked(gossipValidation.clear);
    await nextTick();
    publishes.mockClear();

    listener({} as IBeaconStateView);
    expect(gossipValidation.cacheShufflings).not.toHaveBeenCalled();
    vi.mocked(gossipValidation.cacheShufflings).mockReturnValueOnce(false);
    listener(nativeState);
    await nextTick();
    expect(publishes).not.toHaveBeenCalled();
    listener(nativeState);
    expect(gossipValidation.cacheShufflings).toHaveBeenCalledWith(binding);
    await nextTick();
    expect(publishes).toHaveBeenCalledOnce();

    vi.mocked(gossipValidation.cacheShufflings).mockImplementationOnce(() => {
      throw Error("released");
    });
    expect(() => listener(nativeState)).not.toThrow();

    validator.close();
    expect(setStateListener).toHaveBeenLastCalledWith(null);
  });

  it("uses the TypeScript path when native validation fails or the fork is unsupported", async () => {
    const tsResult = {results: [], batchableBls: false};
    validateTs.mockResolvedValue(tsResult);
    validateNative.mockRejectedValue(new Error("native"));
    expect(await validator.validate(ForkName.fulu, [attestation()])).toBe(tsResult);
    expect(await validator.validate(ForkName.gloas, [attestation()])).toBe(tsResult);
    expect(await validator.validate(ForkName.deneb, [attestation()])).toBe(tsResult);
    expect(validateNative).toHaveBeenCalledTimes(2);
  });

  it("counts shadow matches and mismatches against the TypeScript verdicts", async () => {
    const inc = {messages: vi.fn(), comparisons: vi.fn(), mismatches: vi.fn()};
    const metrics = {
      nativeGossipValidation: {
        messages: {inc: inc.messages},
        shadowComparisons: {inc: inc.comparisons},
        shadowMismatches: {inc: inc.mismatches},
        batchTime: {startTimer: () => () => {}},
        errors: {inc: vi.fn()},
        publishedBlocks: {set: vi.fn()},
      },
    };
    const shadow = new NativeAttestationValidator(
      chain,
      "shadow",
      {debug: vi.fn(), warn: vi.fn()} as never,
      metrics as never
    );
    const known = new AttestationError(GossipAction.IGNORE, {
      code: AttestationErrorCode.ATTESTATION_ALREADY_KNOWN,
      targetEpoch: 0,
      validatorIndex: 2,
    });
    validateTs.mockResolvedValue({
      results: [{err: null, result: {} as never}, {err: null, result: {} as never}, {err: known}, {err: known}],
      batchableBls: false,
    });
    validateNative.mockResolvedValue(nativeResults([valid, invalidSubnetId, valid, fallback]));
    await shadow.validate(
      ForkName.fulu,
      Array.from({length: 4}, () => attestation())
    );
    await vi.waitFor(() => expect(inc.comparisons).toHaveBeenCalledTimes(3));
    expect(inc.comparisons.mock.calls.map(([labels]) => labels.result)).toEqual(["match", "mismatch", "skipped"]);
    expect(inc.mismatches).toHaveBeenCalledWith({
      typescript: "VALID",
      native: AttestationErrorCode.INVALID_SUBNET_ID,
    });
    expect(inc.messages).toHaveBeenCalledWith({path: "fallback"});
    shadow.close();
  });

  it("keeps the TypeScript verdicts in shadow mode", async () => {
    const shadow = new NativeAttestationValidator(chain, "shadow", {debug: vi.fn(), warn: vi.fn()} as never, null);
    const tsResult = {results: [{err: null, result: {} as never}], batchableBls: false};
    validateTs.mockResolvedValue(tsResult);
    validateNative.mockResolvedValue(nativeResults([invalidSubnetId]));
    expect(await shadow.validate(ForkName.fulu, [attestation()])).toBe(tsResult);
    expect(validateNative).toHaveBeenCalledTimes(1);
    shadow.close();
  });

  describe("queued batches", () => {
    beforeEach(() => {
      validator.close();
      (chain as {seenAttesters: SeenAttesters}).seenAttesters = new NativeSeenAttesters();
      (chain.clock as {currentEpoch?: number}).currentEpoch = 0;
      validator = new NativeAttestationValidator(chain, "on", {debug: vi.fn(), warn: vi.fn()} as never, null);
    });

    it("takes native verdicts, seen attesters included, and mirrors accepted attesters to the host", async () => {
      expect(gossipValidation.advanceSeen).toHaveBeenCalledWith(0);
      // The host added validator 14 after the native mark: the native verdict still stands.
      chain.seenAttesters.add(0, 14);
      vi.mocked(gossipValidation.markSeen).mockClear();
      const fallbackError = new AttestationError(GossipAction.IGNORE, {code: AttestationErrorCode.BAD_TARGET_EPOCH});
      validateTs.mockResolvedValue({results: [{err: fallbackError}], batchableBls: false});
      const native = nativeResults([valid, valid, valid, attestationAlreadyKnown, fallback, futureSlot, valid], {
        validators: [10, 11, 12, 13, 15, 16, 14],
        signatureValid: [1, 0, 1, 0, 0, 0, 1],
      });
      // Message 2 came from a fatal peer and was dropped before validation.
      const indices = [0, 1, 3, 4, 5, 6];
      const attestations = indices.map(() => attestation());
      const {results} = await validator.applyQueued(
        ForkName.fulu,
        attestations,
        indices.map((index) => ({results: native, index}))
      );
      expect(results.map(errorCode)).toEqual([
        null,
        AttestationErrorCode.INVALID_SIGNATURE,
        AttestationErrorCode.ATTESTATION_ALREADY_KNOWN,
        AttestationErrorCode.BAD_TARGET_EPOCH,
        AttestationErrorCode.FUTURE_SLOT,
        null,
      ]);
      expect(validateTs).toHaveBeenCalledWith(ForkName.fulu, chain, [attestations[3]]);
      expect(validateNative).not.toHaveBeenCalled();
      // Native validation already marked its accepted attesters.
      expect(gossipValidation.markSeen).not.toHaveBeenCalled();
      expect(chain.seenAttesters.isKnown(0, 10)).toBe(true);
      expect(chain.seenAttesters.isKnown(0, 11)).toBe(false);
    });

    it("shares host seen attesters with native validation", () => {
      const seen = chain.seenAttesters;
      vi.mocked(gossipValidation.isSeen).mockReturnValueOnce(true);
      expect(seen.isKnown(3, 1)).toBe(true);
      expect(gossipValidation.isSeen).toHaveBeenCalledWith(3, 1);
      seen.add(3, 2);
      expect(gossipValidation.markSeen).toHaveBeenCalledWith(3, 2);
      expect(seen.isKnown(3, 2)).toBe(true);
      seen.prune(5);
      expect(gossipValidation.advanceSeen).toHaveBeenLastCalledWith(5);
      // An index read from an unchecked message may not fit the native u32 arguments.
      vi.mocked(gossipValidation.isSeen).mockClear();
      expect(seen.isKnown(5, 2 ** 40)).toBe(false);
      expect(gossipValidation.isSeen).not.toHaveBeenCalled();
    });
  });

  describe("gloas", () => {
    it("maps payload status verdicts that still hold", async () => {
      chain.forkChoice.getBlockHex = () => null;
      validateNative.mockResolvedValue(nativeResults([executionPayloadNotSeen, invalidPayloadStatusValue]));
      const {results} = await validator.validate(ForkName.gloas, [attestation(3, true), attestation(3, true)]);
      const [notSeen, badIndex] = results.map((r) => r.err as AttestationError);
      expect(notSeen.action).toBe(GossipAction.IGNORE);
      expect(notSeen.type.code).toBe(AttestationErrorCode.EXECUTION_PAYLOAD_NOT_SEEN);
      expect(badIndex.action).toBe(GossipAction.REJECT);
      expect(badIndex.type).toEqual({code: AttestationErrorCode.INVALID_PAYLOAD_STATUS_VALUE, attDataIndex: 1});
      expect(validateTs).not.toHaveBeenCalled();
    });

    it("leaves votes for a payload whose state changed since the snapshot to the TypeScript path", async () => {
      const tsResult = {results: [{err: null}], batchableBls: false} as never;
      validateTs.mockResolvedValue(tsResult);
      // The snapshot had no FULL payload; it has been imported since.
      validateNative.mockResolvedValue(nativeResults([executionPayloadNotSeen]));
      const imported = await validator.validate(ForkName.gloas, [attestation(3, true)]);
      expect(imported.results[0].err).toBeNull();
      // The snapshot had a valid payload; the execution layer has since found it invalid.
      chain.forkChoice.getBlockHex = () => ({executionStatus: ExecutionStatus.Invalid}) as never;
      validateNative.mockResolvedValue(nativeResults([valid]));
      await validator.validate(ForkName.gloas, [attestation(3, true)]);
      expect(validateTs).toHaveBeenCalledTimes(2);
      // Outcomes past the payload check, such as an epoch check, were drawn from it too.
      validateNative.mockResolvedValue(nativeResults([badTargetEpoch]));
      await validator.validate(ForkName.gloas, [attestation(3, true)]);
      expect(validateTs).toHaveBeenCalledTimes(3);
      // So was the native seen attester check of a queued batch.
      await validator.applyQueued(
        ForkName.gloas,
        [attestation(3, true)],
        [{results: nativeResults([attestationAlreadyKnown]), index: 0}]
      );
      expect(validateTs).toHaveBeenCalledTimes(4);
    });

    it("keeps index rule verdicts decided before the payload state", async () => {
      // A gloas topic carrying a vote from a slot before the fork keeps the zero index rule.
      chain.forkChoice.getBlockHex = () => null;
      validateNative.mockResolvedValue(nativeResults([nonZeroAttestationDataIndex]));
      const {results} = await validator.validate(ForkName.gloas, [attestation(3, true)]);
      expect((results[0].err as AttestationError).type.code).toBe(AttestationErrorCode.NON_ZERO_ATTESTATION_DATA_INDEX);
      expect(validateTs).not.toHaveBeenCalled();
    });

    it("keeps native verdicts for votes for the empty payload when the FULL payload changed", async () => {
      chain.forkChoice.getBlockHex = () => ({executionStatus: ExecutionStatus.Invalid}) as never;
      validateNative.mockResolvedValue(nativeResults([valid]));
      const {results} = await validator.validate(ForkName.gloas, [attestation(3, false)]);
      expect(results[0].err).toBeNull();
      expect(validateTs).not.toHaveBeenCalled();
    });
  });
});
