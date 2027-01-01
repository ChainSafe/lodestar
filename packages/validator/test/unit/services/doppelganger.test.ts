import {describe, expect, it, vi} from "vitest";
import {ApiClient} from "@lodestar/api";
import {computeStartSlotAtEpoch} from "@lodestar/state-transition";
import {Epoch, Slot, ValidatorIndex} from "@lodestar/types";
import {sleep} from "@lodestar/utils";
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
      await doppelganger.registerValidator(pubkeyHex, 0, Infinity);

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
    await doppelganger.registerValidator(pubkeyHex, 0, Infinity);

    // Assert doppelganger status right away
    const status = doppelganger.getStatus(pubkeyHex);
    expect(status).toBe(DoppelgangerStatus.VerifiedSafe);
  });

  it.each([5, 8])("own votes with a key that is replaced at a fork, started at epoch %i", async (initialEpoch) => {
    const index = 0;
    const forkEpoch = 10;
    const oldKey = "0x" + "aa".repeat(48);
    const newKey = "0x" + "bb".repeat(48);

    const livenessMap: LivenessMap = new Map();
    const logger = testLogger();
    const indicesService = new IndicesService(logger, getMockBeaconApi(livenessMap), null);
    // The new key is not known before the fork
    indicesService.pollValidatorIndices = async () => [];
    const clock = new ClockMockMsToSlot(initialEpoch);
    const onShutdown = vi.fn();
    const doppelganger = new DoppelgangerService(
      logger,
      clock,
      getMockBeaconApi(livenessMap),
      indicesService,
      new SlashingProtectionMock(),
      onShutdown,
      null
    );
    await doppelganger.registerValidator(oldKey, 0, forkEpoch);
    await doppelganger.registerValidator(newKey, forkEpoch, Infinity);

    livenessMap.set(initialEpoch - 1, new Map([[index, false]]));
    for (let epoch = initialEpoch; epoch <= forkEpoch + 2; epoch++) {
      const key = epoch < forkEpoch ? oldKey : newKey;
      indicesService.index2pubkey.set(index, key);
      indicesService.pubkey2index.set(key, index);
      // The validator votes as soon as its key is safe
      livenessMap.set(epoch, new Map([[index, doppelganger.isDoppelgangerSafe(key)]]));
      await clock.tickEpoch(epoch, new AbortController().signal);
    }

    expect(livenessMap.get(forkEpoch)?.get(index)).toBe(true);
    expect(onShutdown).not.toHaveBeenCalled();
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
