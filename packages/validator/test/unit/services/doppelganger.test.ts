import {describe, expect, it, vi} from "vitest";
import {ApiClient} from "@lodestar/api";
import {computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {Epoch, Slot, ValidatorIndex, ssz} from "@lodestar/types";
import {fromHex, sleep, toHex} from "@lodestar/utils";
import {DoppelgangerService, DoppelgangerStatus} from "../../../src/services/doppelgangerService.js";
import {IndicesService} from "../../../src/services/indices.js";
import {mockApiErrorResponse, mockApiResponse} from "../../utils/apiStub.js";
import {ClockMock} from "../../utils/clock.js";
import {testLogger} from "../../utils/logger.js";
import {SlashingProtectionMock} from "../../utils/slashingProtectionMock.js";

// At genesis start validating immediately

/** `null` = liveness request for that epoch fails */
type IsLivePrevEpoch = boolean | null;
type IsLiveCurrEpoch = boolean | null;

type DoppelgangerTest = [IsLivePrevEpoch, IsLiveCurrEpoch, DoppelgangerStatus][];
const noop = (): null => null;

/**
 * Test cases data structure, each row represents an epoch:
 *
 *  [prev, curr, expectedStatus]
 *
 *  prev = isLive in previous epoch
 *  curr = isLive in current epoch
 *  expectedStatus = assert doppelganger status at the end of epoch
 */
const testCases: Record<string, DoppelgangerTest> = {
  "isLive first epoch": [
    [true, true, DoppelgangerStatus.Unverified], // start epoch ignored
    [false, false, DoppelgangerStatus.Unverified], // !isLive, one more to go
    [false, false, DoppelgangerStatus.VerifiedSafe], // prevEpoch !isLive = safe
    [true, true, DoppelgangerStatus.VerifiedSafe], // isLive after safe ignored
  ],

  "isLive first epoch and prev": [
    [true, true, DoppelgangerStatus.Unverified],
    [true, false, DoppelgangerStatus.Unverified], // in startingEpoch + 1, prev isLive ignored
    [false, false, DoppelgangerStatus.VerifiedSafe],
  ],
  "isLive prev starting epoch": [
    [false, false, DoppelgangerStatus.Unverified],
    [true, false, DoppelgangerStatus.Unverified], // in startingEpoch + 1, prev isLive ignored
    [false, false, DoppelgangerStatus.VerifiedSafe], // no detection, then safe
  ],

  "never isLive": [
    [false, false, DoppelgangerStatus.Unverified],
    [false, false, DoppelgangerStatus.Unverified],
    [false, false, DoppelgangerStatus.VerifiedSafe], // takes 2 epoch for safe
  ],

  "isLive always": [
    [true, true, DoppelgangerStatus.Unverified], // start epoch ignored
    [true, true, DoppelgangerStatus.DoppelgangerDetected], // first isLive, detect
    [true, true, DoppelgangerStatus.DoppelgangerDetected], // already detected
  ],

  // Variations of isLive at multiple instances

  "isLive once 2": [
    [false, false, DoppelgangerStatus.Unverified],
    [false, true, DoppelgangerStatus.DoppelgangerDetected],
    [false, false, DoppelgangerStatus.DoppelgangerDetected],
  ],
  "isLive once 3": [
    [false, false, DoppelgangerStatus.Unverified],
    [false, false, DoppelgangerStatus.Unverified],
    [true, false, DoppelgangerStatus.DoppelgangerDetected],
  ],
  "isLive once 4": [
    [false, false, DoppelgangerStatus.Unverified],
    [false, false, DoppelgangerStatus.Unverified],
    [false, true, DoppelgangerStatus.DoppelgangerDetected],
  ],

  // Liveness request failures

  "curr epoch request fails at final poll": [
    [false, false, DoppelgangerStatus.Unverified],
    [false, false, DoppelgangerStatus.Unverified],
    [false, null, DoppelgangerStatus.Unverified], // curr epoch not observed, wait for next poll
    [false, false, DoppelgangerStatus.VerifiedSafe],
  ],
  "isLive in epoch whose curr epoch request failed": [
    [false, false, DoppelgangerStatus.Unverified],
    [false, false, DoppelgangerStatus.Unverified],
    [false, null, DoppelgangerStatus.Unverified],
    [true, false, DoppelgangerStatus.DoppelgangerDetected], // detected when queried as prev epoch
  ],
};

describe("doppelganger service", () => {
  for (const [id, testCase] of Object.entries(testCases)) {
    it(id, async () => {
      const livenessMap = new MapDef<Epoch, Map<ValidatorIndex, boolean | null>>(
        () => new Map<ValidatorIndex, boolean | null>()
      );
      const index = 0;
      const pubkeyHex = "0x" + "aa".repeat(48);

      const beaconApi = getMockBeaconApi(livenessMap);

      const logger = testLogger();
      const controller = new AbortController();

      // Register validator to IndicesService for doppelganger to resolve pubkey -> index
      const indicesService = new IndicesService(logger, beaconApi, null);
      indicesService.index2pubkey.set(index, pubkeyHex);
      indicesService.pubkey2index.set(pubkeyHex, index);

      // Use custom clock that allows to trigger epochs at will
      const initialEpoch = 1;
      const clock = new ClockMockMsToSlot(initialEpoch);

      const slashingProtection = new SlashingProtectionMock();

      const doppelganger = new DoppelgangerService(
        logger,
        clock,
        beaconApi,
        indicesService,
        slashingProtection,
        noop,
        null
      );

      // Add validator to doppelganger
      await doppelganger.registerValidator(pubkeyHex, {firstEpoch: 0, endEpoch: Infinity});

      // Go step by step
      for (const [step, [isLivePrev, isLiveCurr, expectedStatus]] of testCase.entries()) {
        const epoch = step + initialEpoch;
        logger.debug(`step ${step}`, {epoch, isLivePrev, isLiveCurr, expectedStatus});

        // Update liveness values at step epoch
        livenessMap.getOrDefault(epoch - 1).set(index, isLivePrev);
        livenessMap.getOrDefault(epoch).set(index, isLiveCurr);

        // Trigger clock onSlot for slot 0
        await clock.tickEpoch(epoch, controller.signal);

        // Wait for validator client to query states
        // doppelganger polls for liveness 3/4 of the last slot of the epoch
        await sleep(clock.msToSlot(computeStartSlotAtEpoch(epoch + 1)));

        // Assert doppelganger status
        const status = doppelganger.getStatus(pubkeyHex);
        expect(status).toBe(expectedStatus);
      }
    });
  }

  it("attested in prev epoch", async () => {
    const index = 0;
    const pubkeyHex = "0x" + "aa".repeat(48);

    const beaconApi = getMockBeaconApi(new Map());
    const logger = testLogger();

    // Register validator to IndicesService for doppelganger to resolve pubkey -> index
    const indicesService = new IndicesService(logger, beaconApi, null);
    indicesService.index2pubkey.set(index, pubkeyHex);
    indicesService.pubkey2index.set(pubkeyHex, index);

    // Initial epoch must be > 0 else doppelganger detection is skipped due to pre-genesis
    const initialEpoch = 10;
    const clock = new ClockMockMsToSlot(initialEpoch);

    const slashingProtection = new SlashingProtectionMock();
    // Attestation from previous epoch exists in slashing protection db
    slashingProtection.hasAttestedInEpoch = async (_, epoch: Epoch) => {
      return epoch === initialEpoch - 1;
    };

    const doppelganger = new DoppelgangerService(
      logger,
      clock,
      beaconApi,
      indicesService,
      slashingProtection,
      noop,
      null
    );

    // Add validator to doppelganger
    await doppelganger.registerValidator(pubkeyHex, {firstEpoch: 0, endEpoch: Infinity});

    // Assert doppelganger status right away
    const status = doppelganger.getStatus(pubkeyHex);
    expect(status).toBe(DoppelgangerStatus.VerifiedSafe);
  });

  describe("key replaced at a fork", () => {
    const index = 0;
    const forkEpoch = 10;
    const oldKey = "0x" + "aa".repeat(48);
    const newKey = "0x" + "bb".repeat(48);

    type ForkTestCase = {
      id: string;
      startEpoch: Epoch;
      keys?: string[];
      /** The old key attested in the epoch before `startEpoch` */
      isRestart?: boolean;
      /** Liveness response for the epoch before the fork */
      badLiveness?: "failed" | "partial";
      /** Epoch the old key is removed in */
      removedEpoch?: Epoch;
      noDutyEpoch?: Epoch;
      /** Epochs another validator client votes in, with the key of the epoch */
      otherVotes?: Epoch[];
      /** Epochs this validator client votes in */
      expectedVotes: Epoch[];
      expectedShutdown?: boolean;
    };

    const forkTestCases: ForkTestCase[] = [
      {id: "verified before the fork", startEpoch: 6, expectedVotes: [9, 10, 11, 12, 13]},
      {id: "started before genesis", startEpoch: 0, expectedVotes: Array.from({length: 14}, (_, epoch) => epoch)},
      {id: "restarted right before the fork", startEpoch: 9, isRestart: true, expectedVotes: [9, 10, 11, 12, 13]},
      {id: "no duty in the fork epoch", startEpoch: 6, noDutyEpoch: 10, expectedVotes: [9, 11, 12, 13]},
      // The new key is checked from the fork on if the check of the old key is not complete by then
      {id: "started right before the fork", startEpoch: 9, otherVotes: [9], expectedVotes: [12, 13]},
      {id: "started too late before the fork", startEpoch: 8, expectedVotes: [12, 13]},
      {id: "failed liveness before the fork", startEpoch: 7, badLiveness: "failed", expectedVotes: [12, 13]},
      {id: "partial liveness before the fork", startEpoch: 7, badLiveness: "partial", expectedVotes: [12, 13]},
      {id: "old key removed before the fork", startEpoch: 6, removedEpoch: 9, expectedVotes: [12, 13]},
      {id: "only new key", startEpoch: 6, keys: [newKey], otherVotes: [7, 8, 9], expectedVotes: [12, 13]},
      {id: "only new key before genesis", startEpoch: 0, keys: [newKey], expectedVotes: [12, 13]},
      {id: "doppelganger", startEpoch: 8, otherVotes: [10], expectedVotes: [], expectedShutdown: true},
      {
        id: "doppelganger of only new key",
        startEpoch: 6,
        keys: [newKey],
        otherVotes: [11],
        expectedVotes: [],
        expectedShutdown: true,
      },
    ];

    for (const {id, keys = [oldKey, newKey], ...testCase} of forkTestCases) {
      for (const order of keys.length > 1 ? [keys, keys.toReversed()] : [keys]) {
        const firstKey = order[0] === oldKey ? "old" : "new";
        it(`${id}, ${firstKey} key registered first`, () => runForkTestCase(order, testCase));
      }
    }

    async function runForkTestCase(
      keys: string[],
      {
        startEpoch,
        isRestart = false,
        badLiveness,
        removedEpoch,
        noDutyEpoch,
        otherVotes,
        expectedVotes,
        expectedShutdown = false,
      }: Omit<ForkTestCase, "id" | "keys">
    ): Promise<void> {
      const liveEpochs = new Set(otherVotes);
      let headEpoch = startEpoch;
      const beaconApi = {
        beacon: {
          // Only finds the key of the head state
          async postStateValidators({validatorIds}) {
            const pubkey = headEpoch < forkEpoch ? oldKey : newKey;
            const validator = {...ssz.phase0.Validator.defaultValue(), pubkey: fromHex(pubkey)};
            const response = {index, balance: 0, status: "active_ongoing" as const, validator};
            return mockApiResponse({
              data: validatorIds?.includes(pubkey) ? [response] : [],
              meta: {executionOptimistic: false, finalized: false},
            });
          },
        } as Partial<ApiClient["beacon"]>,
        validator: {
          async getLiveness({epoch}) {
            if (epoch === forkEpoch - 1 && badLiveness === "failed") {
              return mockApiErrorResponse(503, {code: 503, message: "beacon node overloaded"});
            }
            const isMissing = epoch === forkEpoch - 1 && badLiveness === "partial";
            return mockApiResponse({data: isMissing ? [] : [{index, isLive: liveEpochs.has(epoch)}]});
          },
        } as Partial<ApiClient["validator"]>,
      } as ApiClient;

      const logger = testLogger();
      const indicesService = new IndicesService(logger, beaconApi, null);
      // The duties services poll all keys, and concurrent polls share their result
      const pollValidatorIndices = indicesService.pollValidatorIndices.bind(indicesService);
      indicesService.pollValidatorIndices = () => pollValidatorIndices(keys);

      const clock = new ClockMockMsToSlot(startEpoch);
      const slashingProtection = new SlashingProtectionMock();
      slashingProtection.hasAttestedInEpoch = async (pubkey) => isRestart && toHex(pubkey) === oldKey;
      const onShutdown = vi.fn();

      const doppelganger = new DoppelgangerService(
        logger,
        clock,
        beaconApi,
        indicesService,
        slashingProtection,
        onShutdown,
        null
      );
      for (const key of keys) {
        await doppelganger.registerValidator(
          key,
          key === oldKey ? {firstEpoch: 0, endEpoch: forkEpoch} : {firstEpoch: forkEpoch, endEpoch: Infinity}
        );
      }

      const votes: Epoch[] = [];
      for (let epoch = startEpoch; epoch <= forkEpoch + 3 && !onShutdown.mock.calls.length; epoch++) {
        if (epoch === removedEpoch) {
          doppelganger.unregisterValidator(oldKey);
          indicesService.removeForKey(oldKey);
        }

        // At the start of the epoch the head is still of the previous epoch
        await indicesService.pollValidatorIndices([]);
        const dutyKey = epoch < forkEpoch ? oldKey : newKey;
        if (epoch !== noDutyEpoch && doppelganger.isDoppelgangerSafe(dutyKey, index)) {
          votes.push(epoch);
          liveEpochs.add(epoch);
        }

        headEpoch = epoch;
        await clock.tickEpoch(epoch, new AbortController().signal);
      }

      expect(votes).toEqual(expectedVotes);
      expect(onShutdown).toHaveBeenCalledTimes(expectedShutdown ? 1 : 0);
    }
  });
});

class MapDef<K, V> extends Map<K, V> {
  constructor(private readonly getDefault: () => V) {
    super();
  }

  getOrDefault(key: K): V {
    let value = super.get(key);
    if (value === undefined) {
      value = this.getDefault();
      this.set(key, value);
    }
    return value;
  }
}

type LivenessMap = Map<Epoch, Map<ValidatorIndex, boolean | null>>;

function getMockBeaconApi(livenessMap: LivenessMap): ApiClient {
  return {
    validator: {
      async getLiveness({epoch, indices}) {
        const livenessEpoch = livenessMap.get(epoch);
        if (!livenessEpoch) throw Error(`Unknown epoch ${epoch}`);
        if (indices.some((index) => livenessEpoch.get(index) === null)) {
          return mockApiErrorResponse(503, {code: 503, message: "beacon node overloaded"});
        }
        return mockApiResponse({
          data: indices.map((index) => {
            const isLive = livenessEpoch.get(index);
            if (isLive === undefined || isLive === null) throw Error(`No liveness for epoch ${epoch} index ${index}`);
            return {index, isLive};
          }),
        });
      },
    } as Partial<ApiClient["validator"]>,
  } as Partial<ApiClient> as ApiClient;
}

class ClockMockMsToSlot extends ClockMock {
  currentEpoch: Epoch;
  constructor(currentEpoch: Epoch) {
    super();
    this.currentEpoch = currentEpoch;
  }

  async tickEpoch(epoch: Epoch, signal: AbortSignal): Promise<void> {
    if (epoch < this.currentEpoch) {
      throw Error(`tickEpoch ${epoch} < currentEpoch ${this.currentEpoch}`);
    }
    this.currentEpoch = epoch;
    await this.tickEpochFns(epoch, signal);
  }

  /** Milliseconds from now to a specific slot */
  msToSlot = (_slot: Slot): number => 0;
}
