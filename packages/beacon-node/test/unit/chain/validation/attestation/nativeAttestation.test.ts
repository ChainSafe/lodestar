import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {NativeForkChoice} from "@lodestar/fork-choice";
import {
  type NativeAttestationResults,
  gossipValidation,
  nativeAttestationCode,
} from "@lodestar/native/gossip-validation";
import {ForkName} from "@lodestar/params";
import {IBeaconStateView, NativeBeaconStateView} from "@lodestar/state-transition";
import {toRootHex} from "@lodestar/utils";
import {AttestationError, AttestationErrorCode, GossipAction} from "../../../../../src/chain/errors/index.js";
import {IBeaconChain} from "../../../../../src/chain/index.js";
import {RegenCaller} from "../../../../../src/chain/regen/index.js";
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
      attach: vi.fn(),
      detach: vi.fn(),
      cacheShufflings: vi.fn(),
      hasShuffling: vi.fn(() => false),
      validateAttestations: vi.fn(),
      advanceSeen: vi.fn(),
      markSeen: vi.fn(),
      isSeen: vi.fn(() => false),
    },
  };
});
vi.mock("../../../../../src/chain/validation/attestation.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../../../src/chain/validation/attestation.js")>();
  return {
    ...original,
    validateGossipAttestationsSameAttData: vi.fn(),
  };
});

const {
  valid,
  undecidable,
  invalidSubnetId,
  futureSlot,
  attestationAlreadyKnown,
  executionPayloadNotSeen,
  invalidPayloadStatusValue,
  unknownBlock,
  missingShuffling,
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

function queued(codes: number[], opts?: Parameters<typeof nativeResults>[1], payloadVote = false) {
  const native = nativeResults(codes, opts);
  return {
    attestations: codes.map(() => attestation(3, payloadVote)),
    refs: codes.map((_, index) => ({results: native, index})),
  };
}

describe("NativeAttestationValidator", () => {
  const nativeStore = {};
  const forkChoice = {nativeStore} as unknown as NativeForkChoice;
  let chain: IBeaconChain;
  let validator: NativeAttestationValidator;
  const validateNative = vi.mocked(gossipValidation.validateAttestations);
  const validateTs = vi.mocked(validateGossipAttestationsSameAttData);

  beforeEach(() => {
    chain = {
      clock: {slotWithFutureTolerance: () => 100, slotWithPastTolerance: () => 100, currentEpoch: 0},
      config: {MAXIMUM_GOSSIP_CLOCK_DISPARITY: 500},
      seenAttesters: new NativeSeenAttesters(),
      opts: {minSameMessageSignatureSetsToBatch: 2},
      getHeadState: () => ({}),
      shufflingCache: {setStateListener: vi.fn()},
    } as unknown as IBeaconChain;
    validator = new NativeAttestationValidator(chain, forkChoice, "on", {debug: vi.fn(), warn: vi.fn()} as never, null);
  });

  afterEach(() => {
    validator.close();
    vi.clearAllMocks();
    vi.mocked(gossipValidation.hasShuffling).mockImplementation(() => false);
  });

  it("attaches the native store, keeps the shufflings of native states and detaches when closed", () => {
    expect(gossipValidation.attach).toHaveBeenCalledWith(nativeStore, -1);
    expect(gossipValidation.advanceSeen).toHaveBeenCalledWith(0);
    const setStateListener = vi.mocked(chain.shufflingCache.setStateListener);
    const listener = setStateListener.mock.calls[0][0];
    if (listener === null) throw Error("no state listener");
    const binding = {};
    const nativeState = Object.assign(Object.create(NativeBeaconStateView.prototype), {binding}) as IBeaconStateView;

    listener.onState({} as IBeaconStateView);
    expect(gossipValidation.cacheShufflings).not.toHaveBeenCalled();
    listener.onState(nativeState);
    expect(gossipValidation.cacheShufflings).toHaveBeenCalledWith(binding);
    vi.mocked(gossipValidation.cacheShufflings).mockImplementationOnce(() => {
      throw Error("released");
    });
    expect(() => listener.onState(nativeState)).not.toThrow();
    vi.mocked(gossipValidation.hasShuffling).mockReturnValueOnce(true);
    expect(listener.has(4, toRootHex(new Uint8Array(32).fill(5)))).toBe(true);
    expect(gossipValidation.hasShuffling).toHaveBeenCalledWith(4, new Uint8Array(32).fill(5));

    validator.close();
    expect(setStateListener).toHaveBeenLastCalledWith(null);
    expect(gossipValidation.detach).toHaveBeenCalledOnce();
  });

  it("regenerates each shuffling the native cache lacks once, at most two at a time, and counts the outcome", async () => {
    const known = new Uint8Array(32).fill(1);
    const block = {blockRoot: toRootHex(known), slot: 0};
    const dependentRoot = toRootHex(new Uint8Array(32).fill(3));
    const kept = new Set<string>();
    let decisionRoot = dependentRoot;
    let keep = true;
    const regenState = vi.fn(async () => ({getShufflingDecisionRoot: () => decisionRoot}));
    const processState = vi.fn(() => {
      if (keep) kept.add(`1:${dependentRoot}`);
    });
    vi.mocked(gossipValidation.hasShuffling).mockImplementation((epoch, root) =>
      kept.has(`${epoch}:${toRootHex(root)}`)
    );
    const inc = vi.fn();
    validator.close();
    Object.assign(chain, {
      forkChoice: {
        getBlockHexDefaultStatus: (root: string) => (root === block.blockRoot ? block : null),
        getDependentRoot: () => dependentRoot,
      },
      regenShufflingState: regenState,
      shufflingCache: {processState, setStateListener: vi.fn()},
    });
    const metrics = {nativeGossipValidation: {shufflingMisses: {inc}}};
    validator = new NativeAttestationValidator(chain, forkChoice, "on", {debug: vi.fn()} as never, metrics as never);
    const supplied = (label: string) => expect(inc).toHaveBeenLastCalledWith({supply: label});

    // Two batches missing the same shuffling share one regen.
    await Promise.all([validator.supplyShuffling(1, known), validator.supplyShuffling(1, known)]);
    expect(regenState).toHaveBeenCalledOnce();
    expect(regenState).toHaveBeenCalledWith(1, block, RegenCaller.validateGossipAttestation);
    expect(processState).toHaveBeenCalledOnce();
    supplied("supplied");

    await validator.supplyShuffling(1, known);
    expect(regenState).toHaveBeenCalledOnce();
    supplied("cached");

    kept.clear();
    keep = false;
    await validator.supplyShuffling(1, known);
    supplied("refused");
    decisionRoot = toRootHex(new Uint8Array(32).fill(4));
    processState.mockClear();
    await validator.supplyShuffling(1, known);
    expect(processState).not.toHaveBeenCalled();
    supplied("failed");
    regenState.mockRejectedValueOnce(Error("regen"));
    await expect(validator.supplyShuffling(1, known)).resolves.toBeUndefined();
    supplied("failed");

    decisionRoot = dependentRoot;
    keep = true;
    let release = () => {};
    const regenerated = new Promise<void>((resolve) => {
      release = resolve;
    });
    regenState.mockClear();
    regenState.mockImplementation(async () => {
      await regenerated;
      return {getShufflingDecisionRoot: () => decisionRoot};
    });
    const running = [validator.supplyShuffling(2, known), validator.supplyShuffling(3, known)];
    await validator.supplyShuffling(4, known);
    supplied("busy");
    running.push(validator.supplyShuffling(2, known));
    expect(regenState).toHaveBeenCalledTimes(2);
    release();
    await Promise.all(running);
    expect(inc.mock.calls.filter(([label]) => label.supply === "busy")).toHaveLength(1);

    regenState.mockClear();
    await validator.supplyShuffling(1, new Uint8Array(32).fill(2));
    supplied("unknown_block");
    validator.close();
    kept.clear();
    inc.mockClear();
    await validator.supplyShuffling(1, known);
    expect(regenState).not.toHaveBeenCalled();
    expect(inc).not.toHaveBeenCalled();
  });

  it("warns and keeps running when attaching fails", () => {
    validator.close();
    vi.mocked(gossipValidation.attach).mockImplementationOnce(() => {
      throw Error("attach");
    });
    const warn = vi.fn();
    const setStateListener = vi.mocked(chain.shufflingCache.setStateListener);
    setStateListener.mockClear();
    validator = new NativeAttestationValidator(chain, forkChoice, "on", {debug: vi.fn(), warn} as never, null);
    expect(warn).toHaveBeenCalledOnce();
    expect(setStateListener).not.toHaveBeenCalledWith(expect.anything());
    expect(gossipValidation.advanceSeen).toHaveBeenCalledTimes(2);
  });

  it("validates batches the queue did not hand over on the TypeScript path", async () => {
    const tsResult = {results: [], batchableBls: false};
    validateTs.mockResolvedValue(tsResult);
    expect(await validator.validate(ForkName.fulu, [attestation()])).toBe(tsResult);
    expect(await validator.validate(ForkName.deneb, [attestation()])).toBe(tsResult);
    expect(validateNative).not.toHaveBeenCalled();
  });

  it("takes native verdicts, seen attesters included, and mirrors accepted attesters to the host", () => {
    // The host added validator 14 after the native mark: the native verdict still stands.
    chain.seenAttesters.add(0, 14);
    vi.mocked(gossipValidation.markSeen).mockClear();
    const native = nativeResults([valid, valid, valid, attestationAlreadyKnown, futureSlot, valid], {
      validators: [10, 11, 12, 13, 16, 14],
      signatureValid: [1, 0, 1, 0, 0, 1],
    });
    // Message 2 came from a fatal peer and was dropped before validation.
    const indices = [0, 1, 3, 4, 5];
    const {results, batchableBls} = validator.applyQueued(
      indices.map(() => attestation()),
      indices.map((index) => ({results: native, index}))
    );
    expect(results.map(errorCode)).toEqual([
      null,
      AttestationErrorCode.INVALID_SIGNATURE,
      AttestationErrorCode.ATTESTATION_ALREADY_KNOWN,
      AttestationErrorCode.FUTURE_SLOT,
      null,
    ]);
    expect(batchableBls).toBe(true);
    expect(validateTs).not.toHaveBeenCalled();
    // Native validation already marked its accepted attesters.
    expect(gossipValidation.markSeen).not.toHaveBeenCalled();
    expect(chain.seenAttesters.isKnown(0, 10)).toBe(true);
    expect(chain.seenAttesters.isKnown(0, 11)).toBe(false);
  });

  it("maps every native rejection and ignore to an attestation error", () => {
    const {attestations, refs} = queued([invalidSubnetId, futureSlot, unknownBlock, missingShuffling, undecidable], {
      expectedSubnets: [5, 0, 0, 0, 0],
    });
    const errors = validator.applyQueued(attestations, refs).results.map((r) => r.err as AttestationError);
    expect(errors.map((e) => e.action)).toEqual([
      GossipAction.REJECT,
      GossipAction.IGNORE,
      GossipAction.IGNORE,
      GossipAction.IGNORE,
      GossipAction.IGNORE,
    ]);
    expect(errors[0].type).toEqual({code: AttestationErrorCode.INVALID_SUBNET_ID, received: 3, expected: 5});
    expect(errors[1].type).toMatchObject({code: AttestationErrorCode.FUTURE_SLOT, latestPermissibleSlot: 100});
    expect(errors.slice(2).map((e) => e.type.code)).toEqual([
      AttestationErrorCode.UNKNOWN_OR_PREFINALIZED_BEACON_BLOCK_ROOT,
      AttestationErrorCode.MISSING_STATE_TO_VERIFY_ATTESTATION,
      AttestationErrorCode.MISSING_STATE_TO_VERIFY_ATTESTATION,
    ]);
    expect(validateTs).not.toHaveBeenCalled();
  });

  it("maps gloas payload status verdicts", () => {
    const {attestations, refs} = queued([executionPayloadNotSeen, invalidPayloadStatusValue], {}, true);
    const [notSeen, badIndex] = validator.applyQueued(attestations, refs).results.map((r) => r.err as AttestationError);
    expect(notSeen.action).toBe(GossipAction.IGNORE);
    expect(notSeen.type.code).toBe(AttestationErrorCode.EXECUTION_PAYLOAD_NOT_SEEN);
    expect(badIndex.action).toBe(GossipAction.REJECT);
    expect(badIndex.type).toEqual({code: AttestationErrorCode.INVALID_PAYLOAD_STATUS_VALUE, attDataIndex: 1});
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

  describe("shadow mode", () => {
    const inc = {messages: vi.fn(), comparisons: vi.fn(), mismatches: vi.fn(), errors: vi.fn()};
    let shadow: NativeAttestationValidator;

    beforeEach(() => {
      const metrics = {
        nativeGossipValidation: {
          messages: {inc: inc.messages},
          shadowComparisons: {inc: inc.comparisons},
          shadowMismatches: {inc: inc.mismatches},
          batchTime: {startTimer: () => () => {}},
          errors: {inc: inc.errors},
        },
      };
      shadow = new NativeAttestationValidator(
        chain,
        forkChoice,
        "shadow",
        {debug: vi.fn(), warn: vi.fn()} as never,
        metrics as never
      );
    });

    afterEach(() => shadow.close());

    it("counts matches and mismatches against the TypeScript verdicts", async () => {
      const known = new AttestationError(GossipAction.IGNORE, {
        code: AttestationErrorCode.ATTESTATION_ALREADY_KNOWN,
        targetEpoch: 0,
        validatorIndex: 2,
      });
      validateTs.mockResolvedValue({
        results: [{err: null, result: {} as never}, {err: null, result: {} as never}, {err: known}, {err: known}],
        batchableBls: false,
      });
      validateNative.mockResolvedValue(nativeResults([valid, invalidSubnetId, valid, undecidable]));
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
      expect(inc.messages).toHaveBeenCalledWith({path: "undecidable"});
    });

    it("keeps the TypeScript verdicts, also when native validation fails", async () => {
      const tsResult = {results: [{err: null, result: {} as never}], batchableBls: false};
      validateTs.mockResolvedValue(tsResult);
      validateNative.mockResolvedValue(nativeResults([invalidSubnetId]));
      expect(await shadow.validate(ForkName.fulu, [attestation()])).toBe(tsResult);
      validateNative.mockRejectedValue(new Error("native"));
      expect(await shadow.validate(ForkName.fulu, [attestation()])).toBe(tsResult);
      expect(validateNative).toHaveBeenCalledTimes(2);
      await vi.waitFor(() => expect(inc.errors).toHaveBeenCalledOnce());
    });
  });
});
