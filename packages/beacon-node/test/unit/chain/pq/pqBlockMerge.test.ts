import {beforeEach, describe, expect, it, vi} from "vitest";
import {BitArray} from "@chainsafe/ssz";
import {XMSS_CLAIM_SIZE, XMSS_SIGNED_SIZE, aggregateXmssSignatures} from "@lodestar/native/leanvm";
import {MIN_ATTESTATION_INCLUSION_DELAY_PQ} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {PqAttestationPool} from "../../../../src/chain/opPools/pqAttestationPool.js";

vi.mock("@lodestar/native/leanvm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@lodestar/native/leanvm")>()),
  aggregateXmssSignatures: vi.fn(),
}));

const prove = vi.mocked(aggregateXmssSignatures);
const filters = {isIncludable: () => true, isOnChain: () => () => false};
const slot = 9;
const blockSlot = slot + MIN_ATTESTATION_INCLUSION_DELAY_PQ;

describe("PQ block merge inputs", () => {
  beforeEach(() => {
    prove.mockReset().mockResolvedValue({claims: new Uint8Array(XMSS_CLAIM_SIZE), proof: Uint8Array.of(255)});
  });

  it.each([
    {votes: 64, missingFirst: false, children: 0, raw: 64},
    {votes: 65, missingFirst: false, children: 1, raw: 1},
    {votes: 4, missingFirst: true, children: 1, raw: 1},
  ])("selects $children proofs and $raw singles for $votes votes, missingFirst=$missingFirst", async (c) => {
    const pool = new PqAttestationPool();
    const data = ssz.phase0.AttestationData.defaultValue();
    data.slot = slot;
    const bits = BitArray.fromBitLen(c.votes);
    const records = Array.from({length: c.votes}, (_, i) => {
      const signed = new Uint8Array(XMSS_SIGNED_SIZE);
      signed[0] = i;
      if (i < c.votes - 1) bits.set(i, true);
      if (!c.missingFirst || i !== 0) pool.addSingle(0, data, "0x01", i, c.votes, signed);
      return signed;
    });
    pool.addAggregate(
      0,
      data,
      "0x01",
      bits,
      Uint8Array.of(1),
      Buffer.concat(records.slice(0, -1).map((v) => v.subarray(0, XMSS_CLAIM_SIZE)))
    );
    await pool.prepareBlock(blockSlot, filters, 60_000);
    const result = await pool.getAttestationsForBlock(blockSlot, filters, 0);
    expect(result.attestations[0].aggregationBits.getTrueBitIndexes()).toHaveLength(c.votes);
    expect(prove).toHaveBeenCalledTimes(1);
    const [[children, raw]] = prove.mock.calls;
    expect(children).toHaveLength(c.children);
    expect(raw).toEqual(Buffer.concat(c.children ? records.slice(-1) : records));
  });

  it.each([
    {sizes: [4], missing: false, children: 0, raw: 0},
    {sizes: [32, 32], missing: false, children: 0, raw: 64},
    {sizes: [32, 33], missing: false, children: 2, raw: 0},
    {sizes: [4, 4], missing: true, children: 2, raw: 0},
  ])("uses the combined selection for committees $sizes, missing=$missing", async (c) => {
    const pool = new PqAttestationPool();
    const data = ssz.phase0.AttestationData.defaultValue();
    data.slot = slot;
    for (const [committee, size] of c.sizes.entries()) {
      const bits = BitArray.fromBitLen(size);
      const claims: Uint8Array[] = [];
      for (let position = 0; position < size; position++) {
        bits.set(position, true);
        const signed = new Uint8Array(XMSS_SIGNED_SIZE);
        signed.set([committee, position]);
        claims.push(signed.subarray(0, XMSS_CLAIM_SIZE));
        if (!(c.missing && committee === 1 && position === 0)) {
          pool.addSingle(committee, data, "0x01", position, size, signed);
        }
      }
      pool.addAggregate(committee, data, "0x01", bits, Uint8Array.of(committee), Buffer.concat(claims));
    }
    await pool.prepareBlock(blockSlot, filters, 60_000);
    const result = await pool.getAttestationsForBlock(blockSlot, filters, 0);
    expect(result.source).toBe("prepared");
    if (c.sizes.length === 1) {
      expect(prove).not.toHaveBeenCalled();
      expect(result.proof).toEqual(Uint8Array.of(0));
    } else {
      expect(prove).toHaveBeenCalledTimes(1);
      const [[children, raw]] = prove.mock.calls;
      expect(children).toHaveLength(c.children);
      expect(raw).toHaveLength(c.raw * XMSS_SIGNED_SIZE);
    }
  });
});
