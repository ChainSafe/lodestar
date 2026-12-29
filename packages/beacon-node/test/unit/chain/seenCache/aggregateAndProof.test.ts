import {afterEach, describe, expect, it, vi} from "vitest";
import {BitArray} from "@chainsafe/ssz";
import {MapDef} from "@lodestar/utils";
import {
  AggregationInfo,
  SeenAggregatedAttestations,
  insertDesc,
} from "../../../../src/chain/seenCache/seenAggregateAndProof.js";

describe("SeenAggregatedAttestations.isKnown", () => {
  const testCases: {
    id: string;
    seenAttestingBits: number[];
    checkAttestingBits: {bits: number[]; isKnown: boolean}[];
  }[] = [
    // Note: attestationsToAdd MUST intersect in order to not be aggregated and distort the results
    {
      id: "All have attested",
      seenAttestingBits: [0b11111111],
      checkAttestingBits: [
        {bits: [0b11111110], isKnown: true},
        {bits: [0b00000011], isKnown: true},
      ],
    },
    {
      id: "Some have attested",
      seenAttestingBits: [0b11110001], // equals to indexes [ 0, 4, 5, 6, 7 ]
      checkAttestingBits: [
        {bits: [0b11111110], isKnown: false},
        {bits: [0b00000011], isKnown: false},
        {bits: [0b11010001], isKnown: true},
      ],
    },
    {
      id: "Non have attested",
      seenAttestingBits: [0b00000000],
      checkAttestingBits: [
        {bits: [0b11111110], isKnown: false},
        {bits: [0b00000011], isKnown: false},
      ],
    },
    {
      id: "Seen bits span bytes the checked bits leave empty",
      seenAttestingBits: [0b11111111, 0b00001111],
      checkAttestingBits: [
        {bits: [0b00001111, 0b00000000], isKnown: true},
        {bits: [0b00000000, 0b00000011], isKnown: true},
        {bits: [0b00000000, 0b00010000], isKnown: false},
        {bits: [0b00001111], isKnown: false},
      ],
    },
  ];

  const targetEpoch = 10;
  const attDataRoot = "0x";

  for (const {id, seenAttestingBits, checkAttestingBits} of testCases) {
    it(id, () => {
      const cache = new SeenAggregatedAttestations(null);
      const aggregationBits = new BitArray(new Uint8Array(seenAttestingBits), seenAttestingBits.length * 8);
      cache.add(
        targetEpoch,
        0,
        attDataRoot,
        {aggregationBits, trueBitCount: aggregationBits.getTrueBitIndexes().length},
        false
      );
      for (const {bits, isKnown} of checkAttestingBits) {
        // expect(cache.participantsKnown(subsetContribution)).to.equal(isKnown);
        const toCheckAggBits = new BitArray(new Uint8Array(bits), bits.length * 8);
        expect(cache.isKnown(targetEpoch, 0, attDataRoot, toCheckAggBits)).toBe(isKnown);
      }
    });
  }

  afterEach(() => vi.restoreAllMocks());

  it("does not create an entry on lookup", () => {
    const cache = new SeenAggregatedAttestations(null);
    const aggregationBits = new BitArray(new Uint8Array([0b00000011]), 8);
    const mapSet = vi.spyOn(MapDef.prototype, "set");

    expect(cache.isKnown(targetEpoch, 0, attDataRoot, aggregationBits)).toBe(false);
    expect(mapSet).not.toHaveBeenCalled();

    cache.add(targetEpoch, 0, attDataRoot, {aggregationBits, trueBitCount: 2}, false);
    expect(cache.isKnown(targetEpoch, 0, attDataRoot, aggregationBits)).toBe(true);
  });
});

describe("insertDesc", () => {
  const testCases: {
    id: string;
    arr: number[][];
    bits: number[];
    result: number[][];
  }[] = [
    {
      id: "Insert first",
      arr: [[0b11110001], [0b11100001]],
      bits: [0b11110001],
      result: [[0b11110001], [0b11110001], [0b11100001]],
    },
    {
      id: "Insert second",
      arr: [[0b11110001], [0b00000001]],
      bits: [0b00010001],
      result: [[0b11110001], [0b00010001], [0b00000001]],
    },
    {
      id: "Insert last",
      arr: [[0b11110001], [0b00000011]],
      bits: [0b00000001],
      result: [[0b11110001], [0b00000011], [0b00000001]],
    },
  ];

  const toAggregationBits = (bits: number[]): AggregationInfo => {
    const aggregationBits = new BitArray(new Uint8Array(bits), 8);
    return {
      aggregationBits,
      trueBitCount: aggregationBits.getTrueBitIndexes().length,
    };
  };

  for (const {id, arr, bits, result} of testCases) {
    it(id, () => {
      const seenAggregationInfoArr = arr.map(toAggregationBits);

      insertDesc(seenAggregationInfoArr, toAggregationBits(bits));
      expect(seenAggregationInfoArr).toEqual(result.map(toAggregationBits));
    });
  }
});
