import {describe, expect, it, vi} from "vitest";
import {encodeKey} from "@lodestar/db";
import {IForkChoice} from "@lodestar/fork-choice";
import {toHex} from "@lodestar/utils";
import {getBlockResponse, resolveBlockId} from "../../../../../../src/api/impl/beacon/blocks/utils.js";
import {ValidationError} from "../../../../../../src/api/impl/errors.js";
import {IBeaconChain} from "../../../../../../src/chain/interface.js";
import {Bucket} from "../../../../../../src/db/buckets.js";
import {generateSignedBlockAtSlot} from "../../../../../utils/typeGenerator.js";

describe("beacon block api utils", () => {
  describe("resolveBlockId", () => {
    const forkChoice = {} as IForkChoice;

    it("resolves valid slots up to Number.MAX_SAFE_INTEGER", () => {
      expect(resolveBlockId(forkChoice, 0)).toBe(0);
      expect(resolveBlockId(forkChoice, "0")).toBe(0);
      expect(resolveBlockId(forkChoice, "42")).toBe(42);
      expect(resolveBlockId(forkChoice, Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
      expect(resolveBlockId(forkChoice, String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
    });

    it("lowercases a valid block root", () => {
      expect(resolveBlockId(forkChoice, `0x${"aB".repeat(32)}`)).toBe(`0x${"ab".repeat(32)}`);
    });

    it.each([
      "9007199254740992",
      Number.MAX_SAFE_INTEGER + 1,
      "18446744073709551000",
      "18446744073709551615",
      "18446744073709555712",
      "36893488147419103232",
      "99999999999999999999",
      "-1",
      -1,
      "1.5",
      1.5,
      "1abc",
      "1e5",
      "",
      "foo",
      "0x1234",
    ])("rejects invalid or out-of-range block id %j", (blockId) => {
      expect(() => resolveBlockId(forkChoice, blockId)).toThrow(ValidationError);
    });
  });

  describe("getBlockResponse", () => {
    it("rejects block ids near 2^64 instead of wrapping archive keys to genesis or another slot", async () => {
      const genesisBlock = generateSignedBlockAtSlot(0);
      const slot4096Block = generateSignedBlockAtSlot(4096);
      const archive = new Map([
        [toHex(encodeKey(Bucket.allForks_blockArchive, 0)), genesisBlock],
        [toHex(encodeKey(Bucket.allForks_blockArchive, 4096)), slot4096Block],
      ]);
      const getCanonicalBlockAtSlot = vi.fn(async (slot: number) => {
        const block = archive.get(toHex(encodeKey(Bucket.allForks_blockArchive, slot)));
        return block ? {block, executionOptimistic: false, finalized: true} : null;
      });
      const chain = {
        forkChoice: {} as IForkChoice,
        getCanonicalBlockAtSlot,
      } as unknown as IBeaconChain;

      await expect(getBlockResponse(chain, "0")).resolves.toMatchObject({block: genesisBlock});
      await expect(getBlockResponse(chain, String(Number.MAX_SAFE_INTEGER))).rejects.toMatchObject({statusCode: 404});

      for (const blockId of ["18446744073709551615", "18446744073709555712", "36893488147419103232"]) {
        await expect(getBlockResponse(chain, blockId), `blockId ${blockId}`).rejects.toThrow(ValidationError);
      }
      expect(getCanonicalBlockAtSlot).toHaveBeenCalledTimes(2);
    });
  });
});
