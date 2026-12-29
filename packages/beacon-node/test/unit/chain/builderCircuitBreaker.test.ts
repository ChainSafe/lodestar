import {beforeEach, describe, expect, it, vi} from "vitest";
import {createChainForkConfig, defaultChainConfig} from "@lodestar/config";
import {IForkChoice, ProtoBlock, ProtoNode, PtcQuorum} from "@lodestar/fork-choice";
import {testLogger} from "@lodestar/logger/test-utils";
import {BUILDER_INDEX_SELF_BUILD, ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {RootHex, Slot, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {PayloadEnvelopeInputSource} from "../../../src/chain/blocks/payloadEnvelopeInput/index.js";
import {
  BuilderBanReason,
  BuilderCircuitBreaker,
  BuilderCircuitBreakerModules,
  BuilderCircuitBreakerOpts,
  PayloadCheckResult,
} from "../../../src/chain/builderCircuitBreaker.js";
import {ExecutionPayloadBidPool} from "../../../src/chain/opPools/executionPayloadBidPool.js";
import {OpPool} from "../../../src/chain/opPools/opPool.js";
import {SeenBlockProposers} from "../../../src/chain/seenCache/seenBlockProposers.js";
import {SeenExecutionPayloadBids} from "../../../src/chain/seenCache/seenExecutionPayloadBids.js";
import {SeenPayloadEnvelopeInput} from "../../../src/chain/seenCache/seenPayloadEnvelopeInput.js";
import {getFaultInspectionParams} from "../../../src/execution/builder/http.js";
import {Metrics} from "../../../src/metrics/index.js";
import {IClock} from "../../../src/util/clock.js";

const config = createChainForkConfig({
  ...defaultChainConfig,
  GLOAS_FORK_EPOCH: 0,
  MIN_BUILDER_WITHDRAWABILITY_DELAY: 64,
});
const maxBanSlots = 32 * SLOTS_PER_EPOCH;
const payloadDueSec = config.getPayloadDueMs(ForkName.gloas) / 1000;
// Payment quorum is 60% of the per slot balance of 100 increments
const quorum = 60n * 10n ** 9n;

function createBreaker(
  opts: BuilderCircuitBreakerOpts,
  modules: Partial<BuilderCircuitBreakerModules> = {}
): BuilderCircuitBreaker {
  return new BuilderCircuitBreaker(opts, {
    config,
    clock: {currentSlot: 0} as IClock,
    forkChoice: {} as IForkChoice,
    seenPayloadEnvelopeInputCache: {} as SeenPayloadEnvelopeInput,
    executionPayloadBidPool: new ExecutionPayloadBidPool(),
    seenExecutionPayloadBids: new SeenExecutionPayloadBids(),
    seenBlockProposers: {isEquivocating: () => false} as unknown as SeenBlockProposers,
    opPool: {hasSeenProposerSlashing: () => false} as unknown as OpPool,
    logger: testLogger("builderCircuitBreaker"),
    metrics: null,
    ...modules,
  });
}

describe("BuilderCircuitBreaker", () => {
  const faultInspectionWindow = 32;
  const allowedFaults = 8;
  const head = {} as ProtoBlock;

  function setup(counts: {full: number; empty: number}) {
    const getCanonicalPayloadCounts = vi.fn().mockReturnValue(counts);
    const forkChoice = {getCanonicalPayloadCounts} as unknown as IForkChoice;
    const breaker = createBreaker({faultInspectionWindow, allowedFaults}, {forkChoice});
    return {breaker, getCanonicalPayloadCounts};
  }

  const testCases: [string, {full: number; empty: number}, boolean][] = [
    ["empty window keeps initial state", {full: 0, empty: 0}, false],
    ["full window, no faults", {full: 32, empty: 0}, false],
    ["full window, faults at budget", {full: 24, empty: 8}, false],
    ["full window, faults above budget", {full: 23, empty: 9}, true],
    ["sparse window, faults within scaled budget", {full: 6, empty: 2}, false],
    ["sparse window, faults above scaled budget", {full: 5, empty: 3}, true],
    ["single EMPTY block", {full: 0, empty: 1}, true],
    ["sparse window, all blocks EMPTY", {full: 0, empty: 4}, true],
  ];

  for (const [name, stats, expected] of testCases) {
    it(`${name} - active=${expected}`, () => {
      const {breaker} = setup(stats);
      expect(breaker.isActive(100, head)).toBe(expected);
    });
  }

  it("inspects the window excluding the current slot", () => {
    const {breaker, getCanonicalPayloadCounts} = setup({full: 32, empty: 0});
    breaker.isActive(100, head);
    expect(getCanonicalPayloadCounts).toHaveBeenCalledWith(100 - faultInspectionWindow, 99, head);
  });

  it("requires a minimum sample to deactivate", () => {
    const {breaker, getCanonicalPayloadCounts} = setup({full: 0, empty: 1});
    expect(breaker.isActive(100, head)).toBe(true);

    getCanonicalPayloadCounts.mockReturnValue({full: 0, empty: 0});
    expect(breaker.isActive(101, head)).toBe(true);

    getCanonicalPayloadCounts.mockReturnValue({full: 3, empty: 0});
    expect(breaker.isActive(102, head)).toBe(true);

    getCanonicalPayloadCounts.mockReturnValue({full: 3, empty: 1});
    expect(breaker.isActive(103, head)).toBe(false);
  });

  it("only updates once per slot", () => {
    const {breaker, getCanonicalPayloadCounts} = setup({full: 32, empty: 0});
    expect(breaker.isActive(100, head)).toBe(false);

    getCanonicalPayloadCounts.mockReturnValue({full: 0, empty: 32});
    expect(breaker.isActive(100, head)).toBe(false);
    expect(getCanonicalPayloadCounts).toHaveBeenCalledTimes(1);

    expect(breaker.isActive(101, head)).toBe(true);
    expect(getCanonicalPayloadCounts).toHaveBeenCalledTimes(2);
  });

  describe("getFaultInspectionParams", () => {
    it("caps allowed faults at a quarter of the fault inspection window", () => {
      expect(getFaultInspectionParams({faultInspectionWindow: 64, allowedFaults: 32})).toEqual({
        faultInspectionWindow: 64,
        allowedFaults: 16,
      });
    });

    it("enforces a minimum window of SLOTS_PER_EPOCH", () => {
      const params = getFaultInspectionParams({faultInspectionWindow: 1, allowedFaults: 1});
      expect(params.faultInspectionWindow).toBe(SLOTS_PER_EPOCH);
      expect(params.allowedFaults).toBe(1);
    });

    it("randomizes defaults within the recommended ranges", () => {
      const params = getFaultInspectionParams({});
      expect(params.faultInspectionWindow).toBeGreaterThanOrEqual(SLOTS_PER_EPOCH);
      expect(params.faultInspectionWindow).toBeLessThan(2 * SLOTS_PER_EPOCH);
      expect(params.allowedFaults).toBe(Math.floor(params.faultInspectionWindow / 4));
    });
  });
});

describe("BuilderCircuitBreaker builder bans", () => {
  const builderIndex = 3;
  const clockSlot = 100;
  const slot = clockSlot - 1;
  const blockRoot = toRootHex(Buffer.alloc(32, 1));

  type Scenario = {
    forkChoiceTime: number;
    block: ProtoBlock | null;
    builderIndex: number;
    envelope: {source: PayloadEnvelopeInputSource; seenSec: number} | null;
    equivocation: boolean;
    seenEquivocation: boolean;
    seenProposerSlashing: boolean;
    payloadImported: boolean;
    payloadInputCached: boolean;
    ptcQuorum: PtcQuorum | null;
    attestationScore: bigint;
  };

  let scenario: Scenario;

  beforeEach(() => {
    scenario = {
      forkChoiceTime: clockSlot,
      block: {slot, blockRoot, timeliness: true, importedTimely: true} as ProtoBlock,
      builderIndex,
      envelope: null,
      equivocation: false,
      seenEquivocation: false,
      seenProposerSlashing: false,
      payloadImported: true,
      payloadInputCached: true,
      ptcQuorum: {payloadPresent: false, blobDataAvailable: true},
      attestationScore: quorum,
    };
  });

  function setup(opts: BuilderCircuitBreakerOpts = {}) {
    const clock = {currentSlot: clockSlot, secFromSlot: (_slot: number, toSec: number) => toSec} as IClock;
    const forkChoice = {
      getTime: () => scenario.forkChoiceTime,
      getCanonicalBlockClosestLteSlot: () => scenario.block,
      hasPayloadHexUnsafe: () => scenario.payloadImported,
      isProposerEquivocation: () => scenario.equivocation,
      getPtcQuorum: () => scenario.ptcQuorum,
      getAncestor: (root: RootHex, ancestorSlot: Slot) =>
        ({attestationScore: root === blockRoot && ancestorSlot === slot ? scenario.attestationScore : 0n}) as ProtoNode,
      getJustifiedTotalBalanceIncrements: () => SLOTS_PER_EPOCH * 100,
    } as unknown as IForkChoice;
    const seenPayloadEnvelopeInputCache = {
      get: () =>
        scenario.payloadInputCached
          ? {
              getBuilderIndex: () => scenario.builderIndex,
              hasPayloadEnvelope: () => scenario.envelope !== null,
              getPayloadEnvelopeSource: () => ({
                source: scenario.envelope?.source,
                seenTimestampSec: scenario.envelope?.seenSec,
              }),
            }
          : undefined,
    } as unknown as SeenPayloadEnvelopeInput;
    const executionPayloadBidPool = new ExecutionPayloadBidPool();
    const seenExecutionPayloadBids = new SeenExecutionPayloadBids();
    const seenBlockProposers = {isEquivocating: () => scenario.seenEquivocation} as unknown as SeenBlockProposers;
    const opPool = {hasSeenProposerSlashing: () => scenario.seenProposerSlashing} as unknown as OpPool;
    const payloadChecks = vi.fn();
    const bans = vi.fn();
    const metrics = {
      builderCircuitBreaker: {
        payloadChecks: {inc: payloadChecks},
        bans: {inc: bans},
        bannedBuilders: {set: vi.fn()},
      },
    } as unknown as Metrics;
    const breaker = createBreaker(opts, {
      clock,
      forkChoice,
      seenPayloadEnvelopeInputCache,
      executionPayloadBidPool,
      seenExecutionPayloadBids,
      seenBlockProposers,
      opPool,
      metrics,
    });
    return {breaker, clock, executionPayloadBidPool, seenExecutionPayloadBids, payloadChecks, bans};
  }

  it("bans the builder of a well attested block without payload for one epoch from the offending slot", () => {
    const {breaker, payloadChecks, bans} = setup();
    breaker.updateBans(clockSlot);
    expect(payloadChecks).toHaveBeenCalledExactlyOnceWith({result: PayloadCheckResult.charged});
    expect(bans).toHaveBeenCalledExactlyOnceWith({reason: BuilderBanReason.missedReveal});
    expect(breaker.isBuilderBanned(builderIndex, slot + SLOTS_PER_EPOCH - 1)).toBe(true);
    expect(breaker.isBuilderBanned(builderIndex, slot + SLOTS_PER_EPOCH)).toBe(false);
    expect(breaker.isBuilderBanned(builderIndex + 1, clockSlot)).toBe(false);
  });

  const notCharged: [string, (s: Scenario) => void, PayloadCheckResult | null][] = [
    ["self-built block", (s) => (s.builderIndex = BUILDER_INDEX_SELF_BUILD), null],
    ["fork choice not at the clock slot", (s) => (s.forkChoiceTime = clockSlot - 1), null],
    ["no block at the previous slot", (s) => (s.block = null), null],
    ["block from an earlier slot", (s) => (s.block = {...(s.block as ProtoBlock), slot: slot - 1}), null],
    ["payload input not cached", (s) => (s.payloadInputCached = false), PayloadCheckResult.noPayloadInput],
    ["late block", (s) => (s.block = {...(s.block as ProtoBlock), timeliness: false}), PayloadCheckResult.lateBlock],
    [
      "block imported late",
      (s) => (s.block = {...(s.block as ProtoBlock), importedTimely: false}),
      PayloadCheckResult.lateBlock,
    ],
    ["proposer equivocation", (s) => (s.equivocation = true), PayloadCheckResult.proposerEquivocation],
    [
      "PTC voted the payload present",
      (s) => (s.ptcQuorum = {payloadPresent: true, blobDataAvailable: true}),
      PayloadCheckResult.ptcNotAbsent,
    ],
    [
      "no PTC majority",
      (s) => (s.ptcQuorum = {payloadPresent: null, blobDataAvailable: null}),
      PayloadCheckResult.ptcNotAbsent,
    ],
    ["no PTC votes", (s) => (s.ptcQuorum = null), PayloadCheckResult.ptcNotAbsent],
    [
      "conflicting block of the proposer seen but not in fork choice",
      (s) => (s.seenEquivocation = true),
      PayloadCheckResult.proposerEquivocation,
    ],
    [
      "proposer slashing of the proposer seen",
      (s) => (s.seenProposerSlashing = true),
      PayloadCheckResult.proposerEquivocation,
    ],
    ["block below the payment quorum", (s) => (s.attestationScore = quorum - 1n), PayloadCheckResult.belowQuorum],
    [
      "envelope seen via gossip before payload due",
      (s) => {
        s.envelope = {source: PayloadEnvelopeInputSource.gossip, seenSec: payloadDueSec - 0.1};
        s.ptcQuorum = {payloadPresent: true, blobDataAvailable: true};
      },
      PayloadCheckResult.delivered,
    ],
    [
      "envelope seen via api before payload due",
      (s) => {
        s.envelope = {source: PayloadEnvelopeInputSource.api, seenSec: payloadDueSec - 0.1};
        s.ptcQuorum = {payloadPresent: true, blobDataAvailable: true};
      },
      PayloadCheckResult.delivered,
    ],
    [
      "envelope only received via req/resp before payload due",
      (s) => {
        s.envelope = {source: PayloadEnvelopeInputSource.byRoot, seenSec: payloadDueSec - 0.1};
        s.ptcQuorum = {payloadPresent: true, blobDataAvailable: true};
      },
      PayloadCheckResult.ptcNotAbsent,
    ],
  ];

  for (const [name, modify, result] of notCharged) {
    it(`does not ban the builder, ${name}`, () => {
      modify(scenario);
      const {breaker, payloadChecks} = setup();
      breaker.updateBans(clockSlot);
      expect(breaker.isBuilderBanned(builderIndex, clockSlot)).toBe(false);
      if (result === null) {
        expect(payloadChecks).not.toHaveBeenCalled();
      } else {
        expect(payloadChecks).toHaveBeenCalledExactlyOnceWith({result});
      }
    });
  }

  it("counts a block that is checked again in the same slot only if the result changed", () => {
    scenario.ptcQuorum = null;
    const {breaker, payloadChecks} = setup();
    breaker.updateBans(clockSlot);
    breaker.updateBans(clockSlot);
    expect(payloadChecks).toHaveBeenCalledExactlyOnceWith({result: PayloadCheckResult.ptcNotAbsent});

    // The block of the current slot included the missing PTC votes
    scenario.ptcQuorum = {payloadPresent: false, blobDataAvailable: false};
    breaker.updateBans(clockSlot);
    expect(payloadChecks).toHaveBeenCalledTimes(2);
    expect(payloadChecks).toHaveBeenLastCalledWith({result: PayloadCheckResult.charged});
  });

  for (const source of [PayloadEnvelopeInputSource.gossip, PayloadEnvelopeInputSource.byRoot]) {
    it(`bans the builder of an envelope received via ${source} after payload due`, () => {
      scenario.envelope = {source, seenSec: payloadDueSec};
      const {breaker} = setup();
      breaker.updateBans(clockSlot);
      expect(breaker.isBuilderBanned(builderIndex, clockSlot)).toBe(true);
    });
  }

  it("bans the builder of a timely envelope whose blob data a PTC majority voted unavailable", () => {
    scenario.envelope = {source: PayloadEnvelopeInputSource.gossip, seenSec: payloadDueSec - 0.1};
    scenario.ptcQuorum = {payloadPresent: true, blobDataAvailable: false};
    const {breaker, payloadChecks, bans} = setup();
    breaker.updateBans(clockSlot);
    expect(breaker.isBuilderBanned(builderIndex, clockSlot)).toBe(true);
    expect(payloadChecks).toHaveBeenCalledExactlyOnceWith({result: PayloadCheckResult.charged});
    expect(bans).toHaveBeenCalledExactlyOnceWith({reason: BuilderBanReason.blobDataUnavailable});
  });

  it("bans the builder of an envelope downloaded before payload due if a PTC majority voted the payload absent", () => {
    scenario.envelope = {source: PayloadEnvelopeInputSource.byRoot, seenSec: payloadDueSec - 0.1};
    scenario.ptcQuorum = {payloadPresent: false, blobDataAvailable: true};
    const {breaker, payloadChecks} = setup();
    breaker.updateBans(clockSlot);
    expect(breaker.isBuilderBanned(builderIndex, clockSlot)).toBe(true);
    expect(payloadChecks).toHaveBeenCalledExactlyOnceWith({result: PayloadCheckResult.charged});
  });

  it("doubles the ban with each offense up to the cap", () => {
    const {breaker, clock} = setup();
    scenario.forkChoiceTime = -1;
    const banLengths: number[] = [];
    let offendingSlot = slot;
    for (let i = 0; i < 8; i++) {
      (clock as {currentSlot: number}).currentSlot = offendingSlot + 1;
      // Only prunes, fork choice is not at the checked slot
      breaker.updateBans(offendingSlot + 1);
      breaker.banBuilder(
        builderIndex,
        offendingSlot,
        toRootHex(Buffer.alloc(32, i + 2)),
        BuilderBanReason.missedReveal
      );
      let bannedUntil = offendingSlot;
      while (breaker.isBuilderBanned(builderIndex, bannedUntil)) bannedUntil++;
      banLengths.push(bannedUntil - offendingSlot);
      offendingSlot = bannedUntil;
    }
    expect(banLengths).toEqual([1, 2, 4, 8, 16, 32, 32, 32].map((epochs) => epochs * SLOTS_PER_EPOCH));
  });

  it("counts on for an offense in the last slot before the count resets", () => {
    const {breaker, clock} = setup();
    breaker.banBuilder(builderIndex, slot, blockRoot, BuilderBanReason.missedReveal);
    const nextOffense = slot + SLOTS_PER_EPOCH + maxBanSlots - 1;
    (clock as {currentSlot: number}).currentSlot = nextOffense + 1;
    // Only prunes, fork choice is not at this slot
    breaker.updateBans(nextOffense + 1);
    breaker.banBuilder(builderIndex, nextOffense, toRootHex(Buffer.alloc(32, 2)), BuilderBanReason.missedReveal);
    expect(breaker.isBuilderBanned(builderIndex, nextOffense + 2 * SLOTS_PER_EPOCH - 1)).toBe(true);
    expect(breaker.isBuilderBanned(builderIndex, nextOffense + 2 * SLOTS_PER_EPOCH)).toBe(false);
  });

  it("does not shorten a ban with a new first offense", () => {
    const {breaker, clock} = setup();
    const firstOffense = slot - SLOTS_PER_EPOCH - 1;
    (clock as {currentSlot: number}).currentSlot = firstOffense + 1;
    breaker.banBuilder(builderIndex, firstOffense, toRootHex(Buffer.alloc(32, 2)), BuilderBanReason.missedReveal);
    const secondOffense = firstOffense + SLOTS_PER_EPOCH;
    (clock as {currentSlot: number}).currentSlot = secondOffense + 1;
    breaker.banBuilder(builderIndex, secondOffense, toRootHex(Buffer.alloc(32, 3)), BuilderBanReason.missedReveal);
    const bannedUntil = secondOffense + 2 * SLOTS_PER_EPOCH;

    (clock as {currentSlot: number}).currentSlot = clockSlot;
    scenario.envelope = {source: PayloadEnvelopeInputSource.gossip, seenSec: 0};
    scenario.ptcQuorum = {payloadPresent: true, blobDataAvailable: true};
    breaker.updateBans(clockSlot);
    breaker.banBuilder(builderIndex, clockSlot, toRootHex(Buffer.alloc(32, 4)), BuilderBanReason.missedReveal);
    expect(clockSlot + SLOTS_PER_EPOCH).toBeLessThan(bannedUntil);
    expect(breaker.isBuilderBanned(builderIndex, bannedUntil - 1)).toBe(true);
    expect(breaker.isBuilderBanned(builderIndex, bannedUntil)).toBe(false);
  });

  it("keeps the offense count on a timely delivery of a payload that was not imported", () => {
    const {breaker} = setup();
    breaker.banBuilder(builderIndex, slot - 1, toRootHex(Buffer.alloc(32, 2)), BuilderBanReason.missedReveal);
    scenario.envelope = {source: PayloadEnvelopeInputSource.gossip, seenSec: 0};
    scenario.ptcQuorum = {payloadPresent: true, blobDataAvailable: true};
    scenario.payloadImported = false;
    breaker.updateBans(clockSlot);

    breaker.banBuilder(builderIndex, slot, toRootHex(Buffer.alloc(32, 3)), BuilderBanReason.invalidPayload);
    expect(breaker.isBuilderBanned(builderIndex, slot + 2 * SLOTS_PER_EPOCH - 1)).toBe(true);
  });

  for (const [name, ptcQuorum] of [
    ["voted the payload absent", {payloadPresent: false, blobDataAvailable: true}],
    ["did not vote the payload present", {payloadPresent: null, blobDataAvailable: true}],
    ["did not vote the blob data available", {payloadPresent: true, blobDataAvailable: null}],
  ] as [string, PtcQuorum][]) {
    it(`keeps the offense count on a timely delivery if a PTC majority ${name}`, () => {
      const {breaker, payloadChecks} = setup();
      breaker.banBuilder(builderIndex, slot - 1, toRootHex(Buffer.alloc(32, 2)), BuilderBanReason.missedReveal);
      scenario.envelope = {source: PayloadEnvelopeInputSource.gossip, seenSec: 0};
      scenario.ptcQuorum = ptcQuorum;
      breaker.updateBans(clockSlot);
      expect(payloadChecks).toHaveBeenCalledExactlyOnceWith({result: PayloadCheckResult.delivered});

      breaker.banBuilder(builderIndex, slot, toRootHex(Buffer.alloc(32, 3)), BuilderBanReason.invalidPayload);
      expect(breaker.isBuilderBanned(builderIndex, slot + 2 * SLOTS_PER_EPOCH - 1)).toBe(true);
    });
  }

  it("charges a block only once", () => {
    const {breaker} = setup();
    breaker.updateBans(clockSlot);
    breaker.updateBans(clockSlot);
    breaker.banBuilder(builderIndex, slot, blockRoot, BuilderBanReason.invalidPayload);
    expect(breaker.isBuilderBanned(builderIndex, slot + SLOTS_PER_EPOCH)).toBe(false);
  });

  it("resets the offense count on a timely delivery without lifting the ban", () => {
    const {breaker} = setup();
    breaker.banBuilder(builderIndex, slot - 1, toRootHex(Buffer.alloc(32, 2)), BuilderBanReason.missedReveal);
    scenario.envelope = {source: PayloadEnvelopeInputSource.gossip, seenSec: 0};
    scenario.ptcQuorum = {payloadPresent: true, blobDataAvailable: true};
    breaker.updateBans(clockSlot);
    // Only prunes, fork choice is not at this slot
    breaker.updateBans(clockSlot + 1);
    expect(breaker.isBuilderBanned(builderIndex, slot - 1 + SLOTS_PER_EPOCH - 1)).toBe(true);

    breaker.banBuilder(builderIndex, slot, toRootHex(Buffer.alloc(32, 3)), BuilderBanReason.missedReveal);
    expect(breaker.isBuilderBanned(builderIndex, slot + SLOTS_PER_EPOCH)).toBe(false);
  });

  it("counts a delivery in the previous slot before an invalid payload of the current slot", () => {
    const {breaker, clock} = setup();
    const earlierOffense = clockSlot - SLOTS_PER_EPOCH - 2;
    (clock as {currentSlot: number}).currentSlot = earlierOffense + 1;
    breaker.banBuilder(builderIndex, earlierOffense, toRootHex(Buffer.alloc(32, 3)), BuilderBanReason.missedReveal);
    (clock as {currentSlot: number}).currentSlot = clockSlot;
    scenario.envelope = {source: PayloadEnvelopeInputSource.gossip, seenSec: 0};
    scenario.ptcQuorum = {payloadPresent: true, blobDataAvailable: true};

    breaker.banBuilder(builderIndex, clockSlot, toRootHex(Buffer.alloc(32, 2)), BuilderBanReason.invalidPayload);
    expect(breaker.isBuilderBanned(builderIndex, clockSlot + SLOTS_PER_EPOCH - 1)).toBe(true);
    expect(breaker.isBuilderBanned(builderIndex, clockSlot + SLOTS_PER_EPOCH)).toBe(false);

    // Checking the delivered block again later must not reset the newer offense
    breaker.updateBans(clockSlot);
    const nextOffense = clockSlot + SLOTS_PER_EPOCH + 1;
    breaker.banBuilder(builderIndex, nextOffense, toRootHex(Buffer.alloc(32, 4)), BuilderBanReason.invalidPayload);
    expect(breaker.isBuilderBanned(builderIndex, nextOffense + 2 * SLOTS_PER_EPOCH - 1)).toBe(true);
    expect(breaker.isBuilderBanned(builderIndex, nextOffense + 2 * SLOTS_PER_EPOCH)).toBe(false);
  });

  it("resets the offense count once the cap passed without an offense after the ban", () => {
    const {breaker, clock} = setup();
    breaker.banBuilder(builderIndex, slot, toRootHex(Buffer.alloc(32, 2)), BuilderBanReason.missedReveal);
    const nextOffense = slot + SLOTS_PER_EPOCH + maxBanSlots;
    (clock as {currentSlot: number}).currentSlot = nextOffense + 1;
    breaker.banBuilder(builderIndex, nextOffense, toRootHex(Buffer.alloc(32, 3)), BuilderBanReason.missedReveal);
    expect(breaker.isBuilderBanned(builderIndex, nextOffense + SLOTS_PER_EPOCH - 1)).toBe(true);
    expect(breaker.isBuilderBanned(builderIndex, nextOffense + SLOTS_PER_EPOCH)).toBe(false);
  });

  it("ignores an offense whose ban already expired", () => {
    const {breaker} = setup();
    breaker.banBuilder(builderIndex, clockSlot - SLOTS_PER_EPOCH, blockRoot, BuilderBanReason.invalidPayload);
    expect(breaker.isBuilderBanned(builderIndex, clockSlot - 1)).toBe(false);
  });

  it("removes the pooled bids of a banned builder and lowers the highest bid value", () => {
    const {breaker, executionPayloadBidPool, seenExecutionPayloadBids} = setup();
    const parentBlockRoot = toRootHex(Buffer.alloc(32, 5));
    const parentBlockHash = toRootHex(Buffer.alloc(32, 6));
    for (const [index, value] of [
      [builderIndex + 1, 10],
      [builderIndex, 20],
    ]) {
      const bid = ssz.gloas.SignedExecutionPayloadBid.defaultValue();
      bid.message.slot = clockSlot;
      bid.message.parentBlockRoot = Buffer.alloc(32, 5);
      bid.message.parentBlockHash = Buffer.alloc(32, 6);
      bid.message.builderIndex = index;
      bid.message.value = value;
      executionPayloadBidPool.add(bid, 0);
      seenExecutionPayloadBids.add(clockSlot, index, parentBlockHash, parentBlockRoot, 1, value);
    }

    breaker.banBuilder(builderIndex, slot, blockRoot, BuilderBanReason.missedReveal);
    expect(
      executionPayloadBidPool.getBestBid(clockSlot, parentBlockHash, parentBlockRoot)?.signedBid.message.builderIndex
    ).toBe(builderIndex + 1);
    expect(seenExecutionPayloadBids.getHighestValue(clockSlot, parentBlockHash, parentBlockRoot)).toBe(10);

    breaker.banBuilder(builderIndex + 1, slot, toRootHex(Buffer.alloc(32, 2)), BuilderBanReason.missedReveal);
    expect(executionPayloadBidPool.getBestBid(clockSlot, parentBlockHash, parentBlockRoot)).toBeNull();
    expect(seenExecutionPayloadBids.getHighestValue(clockSlot, parentBlockHash, parentBlockRoot)).toBeUndefined();
  });

  it("does not ban with banSlots 0", () => {
    const {breaker} = setup({builderBanSlots: 0});
    breaker.updateBans(clockSlot);
    breaker.banBuilder(builderIndex, slot, toRootHex(Buffer.alloc(32, 2)), BuilderBanReason.invalidPayload);
    expect(breaker.isBuilderBanned(builderIndex, clockSlot)).toBe(false);
  });

  it("caps bans at half of MIN_BUILDER_WITHDRAWABILITY_DELAY", () => {
    const shortDelayConfig = createChainForkConfig({...config, MIN_BUILDER_WITHDRAWABILITY_DELAY: 2});
    const breaker = createBreaker({builderBanSlots: 4 * SLOTS_PER_EPOCH}, {config: shortDelayConfig});
    expect(breaker.maxBanSlots).toBe(SLOTS_PER_EPOCH);
    expect(breaker.banSlots).toBe(SLOTS_PER_EPOCH);
  });
});
