import {describe, expect, it, vi} from "vitest";
import {IForkChoice, ProtoBlock} from "@lodestar/fork-choice";
import {shouldProposerBuildOnFull} from "../../../../src/chain/produceBlock/produceBlockBody.js";

describe("shouldProposerBuildOnFull", () => {
  const head = {blockRoot: "0x" + "aa".repeat(32), slot: 10} as ProtoBlock;

  function forkChoiceWith(shouldBuildOnFull: boolean, verdict: boolean | null | undefined): IForkChoice {
    return {
      shouldBuildOnFull: vi.fn().mockReturnValue(shouldBuildOnFull),
      getPayloadInclusionListSatisfaction: vi.fn().mockReturnValue(verdict),
    } as unknown as IForkChoice;
  }

  const testCases: {
    name: string;
    shouldBuildOnFull: boolean;
    verdict: boolean | null | undefined;
    expected: boolean;
  }[] = [
    {name: "satisfied verdict", shouldBuildOnFull: true, verdict: true, expected: true},
    {name: "no inclusion list constraints", shouldBuildOnFull: true, verdict: undefined, expected: true},
    {name: "unsatisfied verdict", shouldBuildOnFull: true, verdict: false, expected: false},
    {name: "pending verdict", shouldBuildOnFull: true, verdict: null, expected: false},
    {name: "fork choice builds on empty", shouldBuildOnFull: false, verdict: true, expected: false},
  ];

  for (const {name, shouldBuildOnFull, verdict, expected} of testCases) {
    it(`${name} -> ${expected}`, () => {
      expect(shouldProposerBuildOnFull(forkChoiceWith(shouldBuildOnFull, verdict), head, head.slot + 1)).toBe(expected);
    });
  }
});
