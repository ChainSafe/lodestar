import {describe, expect, it} from "vitest";
import {ForkName, SLOTS_PER_EPOCH} from "@lodestar/params";
import {phase0} from "@lodestar/types";
import {IrrelevantPeerCode, assertPeerRelevance} from "../../../../../src/network/peers/utils/assertPeerRelevance.js";

describe("network / peers / utils / assertPeerRelevance", () => {
  const correctForkDigest = Buffer.alloc(4, 0);
  const differentForkDigest = Buffer.alloc(4, 1);
  const ZERO_HASH = Buffer.alloc(32, 0);
  const differedRoot = Buffer.alloc(32, 1);

  const testCases: {
    id: string;
    remote: phase0.Status;
    currentSlot?: number;
    irrelevantType: ReturnType<typeof assertPeerRelevance>;
    forkName?: ForkName;
    forkDigestsWithinClockDisparity?: Uint8Array[];
  }[] = [
    {
      id: "Reject incompatible forks",
      remote: {
        forkDigest: differentForkDigest,
        finalizedRoot: ZERO_HASH,
        finalizedEpoch: 0,
        headRoot: ZERO_HASH,
        headSlot: 0,
      },
      irrelevantType: {
        code: IrrelevantPeerCode.INCOMPATIBLE_FORKS,
        ours: correctForkDigest,
        theirs: differentForkDigest,
      },
    },
    {
      id: "Accept the fork digest of the other side of a close fork boundary",
      remote: {
        forkDigest: differentForkDigest,
        finalizedRoot: ZERO_HASH,
        finalizedEpoch: 0,
        headRoot: ZERO_HASH,
        headSlot: 0,
      },
      forkDigestsWithinClockDisparity: [correctForkDigest, differentForkDigest],
      irrelevantType: null,
    },
    {
      id: "Reject a fork digest of neither side of a close fork boundary",
      remote: {
        forkDigest: Buffer.alloc(4, 2),
        finalizedRoot: ZERO_HASH,
        finalizedEpoch: 0,
        headRoot: ZERO_HASH,
        headSlot: 0,
      },
      forkDigestsWithinClockDisparity: [correctForkDigest, differentForkDigest],
      irrelevantType: {
        code: IrrelevantPeerCode.INCOMPATIBLE_FORKS,
        ours: correctForkDigest,
        theirs: Buffer.alloc(4, 2),
      },
    },
    {
      id: "Head is too far away from our clock",
      remote: {
        forkDigest: correctForkDigest,
        finalizedRoot: differedRoot,
        finalizedEpoch: 0,
        headRoot: ZERO_HASH,
        headSlot: 100, // Too far from current slot (= 0)
      },
      irrelevantType: {code: IrrelevantPeerCode.DIFFERENT_CLOCKS, slotDiff: 100},
    },
    {
      id: "Accept a finalized epoch equal to ours, with same root",
      remote: {
        forkDigest: correctForkDigest,
        finalizedRoot: ZERO_HASH,
        finalizedEpoch: 0,
        headRoot: ZERO_HASH,
        headSlot: 0,
      },
      irrelevantType: null,
    },
    {
      id: "Accept finalized epoch greater than ours",
      remote: {
        forkDigest: correctForkDigest,
        finalizedRoot: differedRoot,
        finalizedEpoch: 100, // Greater than ours (= 0)
        headRoot: ZERO_HASH,
        headSlot: 102 * SLOTS_PER_EPOCH,
      },
      currentSlot: 102 * SLOTS_PER_EPOCH,
      irrelevantType: null,
    },
    {
      id: "Reject finalized epoch at current epoch - 1",
      remote: {
        forkDigest: correctForkDigest,
        finalizedRoot: differedRoot,
        finalizedEpoch: 101,
        headRoot: ZERO_HASH,
        headSlot: 102 * SLOTS_PER_EPOCH,
      },
      currentSlot: 102 * SLOTS_PER_EPOCH,
      irrelevantType: {code: IrrelevantPeerCode.FINALIZED_EPOCH_TOO_HIGH, finalizedEpoch: 101, maxFinalizedEpoch: 100},
    },
    {
      id: "Accept finalized epoch at current epoch - 1 when clock is within tolerance of next epoch",
      remote: {
        forkDigest: correctForkDigest,
        finalizedRoot: differedRoot,
        finalizedEpoch: 101,
        headRoot: ZERO_HASH,
        headSlot: 103 * SLOTS_PER_EPOCH - 1,
      },
      currentSlot: 103 * SLOTS_PER_EPOCH - 1,
      irrelevantType: null,
    },
    {
      id: "Reject zero finalized root for a non-genesis epoch",
      remote: {
        forkDigest: correctForkDigest,
        finalizedRoot: ZERO_HASH,
        finalizedEpoch: 100,
        headRoot: ZERO_HASH,
        headSlot: 102 * SLOTS_PER_EPOCH,
      },
      currentSlot: 102 * SLOTS_PER_EPOCH,
      irrelevantType: {code: IrrelevantPeerCode.INVALID_FINALIZED_ROOT},
    },
    {
      id: "Accept during pre-genesis clock",
      remote: {
        forkDigest: correctForkDigest,
        finalizedRoot: ZERO_HASH,
        finalizedEpoch: 0,
        headRoot: ZERO_HASH,
        headSlot: 0,
      },
      // clock slot pre-genesis (< 0) by a good margin
      currentSlot: -50,
      irrelevantType: null,
    },
    {
      id: "No earliestAvailableSlot post fulu",
      remote: {
        forkDigest: correctForkDigest,
        finalizedRoot: ZERO_HASH,
        finalizedEpoch: 0,
        headRoot: ZERO_HASH,
        headSlot: 0,
      },
      forkName: ForkName.fulu,
      irrelevantType: {code: IrrelevantPeerCode.NO_EARLIEST_AVAILABLE_SLOT},
    },
  ];

  for (const {id, remote, currentSlot, irrelevantType, forkName, forkDigestsWithinClockDisparity} of testCases) {
    it(id, async () => {
      const local = {
        forkDigest: correctForkDigest,
        finalizedRoot: ZERO_HASH,
        finalizedEpoch: 0,
        headRoot: ZERO_HASH,
        headSlot: 0,
      };

      expect(
        assertPeerRelevance(
          forkName ?? ForkName.electra,
          remote,
          local,
          currentSlot ?? 0,
          forkDigestsWithinClockDisparity ?? [correctForkDigest]
        )
      ).toEqual(irrelevantType);
    });
  }
});
