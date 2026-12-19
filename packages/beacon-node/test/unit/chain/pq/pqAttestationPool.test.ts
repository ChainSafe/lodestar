import {beforeAll, describe, expect, it, vi} from "vitest";
import {XmssSecretKey} from "@lodestar/native/xmss";
import {MIN_ATTESTATION_INCLUSION_DELAY_PQ, XMSS_PUBKEY_SIZE} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {PqAttestationFilters, PqAttestationPool} from "../../../../src/chain/opPools/pqAttestationPool.js";
import {InsertOutcome} from "../../../../src/chain/opPools/types.js";
import {XMSS_CLAIM_SIZE, XMSS_SIGNED_SIZE} from "../../../../src/chain/pq/leanvm.js";
import {PqVerifier, canonicalClaims} from "../../../../src/chain/pq/verifier.js";
import {xmssMessage} from "../../../../src/chain/xmss.js";

// Proving needs the leanVM prover of the native bindings, which not every build has
const LEANVM_MODULE: string = "@lodestar/native/leanvm";
const leanvmAvailable = await import(LEANVM_MODULE).then(
  (leanvm: {LEANVM_AVAILABLE?: boolean}) => leanvm.LEANVM_AVAILABLE === true,
  () => false
);

describe("PqVerifier", () => {
  const verifier = new PqVerifier();
  const claims = Array.from({length: 4}, (_, i) => new Uint8Array(XMSS_CLAIM_SIZE).fill(i + 1));

  it("accepts an empty proof for no claims only", async () => {
    expect(await verifier.verifyProofSets([{claims: new Uint8Array(0), proof: new Uint8Array(0)}])).toBe(true);
    expect(await verifier.verifyProofSets([{claims: new Uint8Array(0), proof: new Uint8Array(1)}])).toBe(false);
    expect(await verifier.verifyProofSets([{claims: claims[0], proof: new Uint8Array(0)}])).toBe(false);
  });

  it("sorts and deduplicates claims", () => {
    const sorted = [...claims].sort(Buffer.compare);
    expect(
      Buffer.from(canonicalClaims(Buffer.concat([claims[2], claims[0], claims[3], claims[2], claims[1]])))
    ).toEqual(Buffer.concat(sorted));
  });

  it("rejects claims that are not a multiple of a claim", () => {
    expect(() => canonicalClaims(new Uint8Array(XMSS_CLAIM_SIZE + 1))).toThrow();
  });
});

describe.runIf(leanvmAvailable)("PqAttestationPool", () => {
  const committeeSize = 4;
  const data = ssz.phase0.AttestationData.defaultValue();
  data.slot = 9;
  data.target.epoch = 1;
  const dataRootHex = "0x01";
  const message = xmssMessage(new Uint8Array(32).fill(7));
  const verifier = new PqVerifier();

  const signed: Uint8Array[] = [];
  const claims: Uint8Array[] = [];

  beforeAll(async () => {
    // At once: a key takes time in proportion to its leaves
    const made = await Promise.all(
      Array.from({length: committeeSize}, async (_, i) => {
        const key = await XmssSecretKey.generate(new Uint8Array(32).fill(i + 1), 0, 7);
        const claim = new Uint8Array(XMSS_CLAIM_SIZE);
        claim.set(key.publicKey(), 0);
        claim.set(message, XMSS_PUBKEY_SIZE);
        const signature = await key.sign(message, 1);
        const signedClaim = new Uint8Array(XMSS_SIGNED_SIZE);
        signedClaim.set(claim, 0);
        signedClaim.set(signature, XMSS_CLAIM_SIZE);
        return {claim, signedClaim};
      })
    );
    for (const {claim, signedClaim} of made) {
      claims.push(claim);
      signed.push(signedClaim);
    }
  }, 120_000);

  it("proves a committee's single attestations for an aggregator", async () => {
    const pool = new PqAttestationPool();
    expect(await pool.getAggregate(data.slot, dataRootHex, 0)).toBeNull();

    for (const position of [0, 2, 3]) {
      expect(pool.addSingle(0, data, dataRootHex, position, committeeSize, signed[position])).toBe(
        InsertOutcome.NewData
      );
    }
    expect(pool.addSingle(0, data, dataRootHex, 2, committeeSize, signed[2])).toBe(InsertOutcome.AlreadyKnown);

    const proven = await pool.getAggregate(data.slot, dataRootHex, 0);
    if (proven === null) throw Error("no aggregate");
    expect(proven.aggregate.aggregationBits.toBoolArray()).toEqual([true, false, true, true]);

    const proof = proven.aggregate.aggregate.proof;
    const attested = Buffer.concat([claims[3], claims[0], claims[2], claims[0]]);
    expect(await verifier.verifyProofSets([{claims: attested, proof}])).toBe(true);
    // The proof covers exactly its attesters
    expect(await verifier.verifyProofSets([{claims: Buffer.concat(claims), proof}])).toBe(false);
    expect(await verifier.verifyProofSets([{claims: Buffer.concat([claims[0], claims[2]]), proof}])).toBe(false);
  }, 120_000);

  it("keeps for an aggregator the aggregate proven at its cutoff", async () => {
    const pool = new PqAttestationPool();
    await pool.proveAggregate(data.slot, 0);
    expect(await pool.getAggregate(data.slot, dataRootHex, 0)).toBeNull();

    pool.addSingle(0, data, dataRootHex, 0, committeeSize, signed[0]);
    pool.addSingle(0, data, dataRootHex, 2, committeeSize, signed[2]);
    await pool.proveAggregate(data.slot, 0);
    // After the cutoff
    pool.addSingle(0, data, dataRootHex, 3, committeeSize, signed[3]);

    const proven = await pool.getAggregate(data.slot, dataRootHex, 0);
    if (proven === null) throw Error("no aggregate");
    expect(proven.aggregate.aggregationBits.toBoolArray()).toEqual([true, false, true, false]);
    const {proof} = proven.aggregate.aggregate;
    expect(await verifier.verifyProofSets([{claims: Buffer.concat([claims[0], claims[2]]), proof}])).toBe(true);
    expect((await pool.getAggregate(data.slot, dataRootHex, 0))?.aggregate).toBe(proven.aggregate);
  }, 120_000);

  it("merges two committees into one block proof", async () => {
    const pool = new PqAttestationPool();
    // Committee 0 arrives as single attestations, committee 1 as a network aggregate
    pool.addSingle(0, data, dataRootHex, 0, 2, signed[0]);
    pool.addSingle(0, data, dataRootHex, 1, 2, signed[1]);

    const other = new PqAttestationPool();
    other.addSingle(1, data, dataRootHex, 0, 2, signed[2]);
    other.addSingle(1, data, dataRootHex, 1, 2, signed[3]);
    const networkAggregate = await other.getAggregate(data.slot, dataRootHex, 1);
    if (networkAggregate === null) throw Error("no aggregate");
    const {aggregationBits, aggregate} = networkAggregate.aggregate;
    expect(
      pool.addAggregate(1, data, dataRootHex, aggregationBits, aggregate.proof, Buffer.concat([claims[3], claims[2]]))
    ).toBe(InsertOutcome.Aggregated);

    const blockSlot = data.slot + MIN_ATTESTATION_INCLUSION_DELAY_PQ;
    const all: PqAttestationFilters = {isIncludable: () => true, isOnChain: () => () => false};
    const tooSoon = await pool.getAttestationsForBlock(data.slot + 1, all, 60_000);
    expect(tooSoon.attestations).toHaveLength(0);

    const excluded = await pool.getAttestationsForBlock(blockSlot, {...all, isIncludable: () => false}, 60_000);
    expect(excluded).toEqual({attestations: [], proof: new Uint8Array(0), source: "empty"});

    // Committee 1's attesters are on chain already, so only committee 0 is worth a block's space
    const onlyNew = await pool.getAttestationsForBlock(
      blockSlot,
      {...all, isOnChain: (_data, committeeIndex) => () => committeeIndex === 1},
      60_000
    );
    expect(onlyNew.attestations[0].committeeBits.getTrueBitIndexes()).toEqual([0]);

    const late = await pool.getAttestationsForBlock(blockSlot, all, 0);
    expect(late).toEqual({attestations: [], proof: new Uint8Array(0), source: "late"});

    const {attestations, proof, source} = await pool.getAttestationsForBlock(blockSlot, all, 60_000);
    expect(source).toBe("merged");
    expect(attestations.length).toBe(1);
    expect(attestations[0].committeeBits.getTrueBitIndexes()).toEqual([0, 1]);
    expect(attestations[0].aggregationBits.toBoolArray()).toEqual([true, true, true, true]);
    expect(await verifier.verifyProofSets([{claims: Buffer.concat(claims), proof}])).toBe(true);
    expect(await verifier.verifyProofSets([{claims: Buffer.concat(claims.slice(1)), proof}])).toBe(false);
  }, 120_000);

  it("merges a committee's aggregate with the single attestations it lacks", async () => {
    const other = new PqAttestationPool();
    other.addSingle(0, data, dataRootHex, 0, 3, signed[0]);
    other.addSingle(0, data, dataRootHex, 1, 3, signed[1]);
    const networkAggregate = await other.getAggregate(data.slot, dataRootHex, 0);
    if (networkAggregate === null) throw Error("no aggregate");
    const {aggregationBits, aggregate} = networkAggregate.aggregate;

    const pool = new PqAttestationPool();
    pool.addAggregate(0, data, dataRootHex, aggregationBits, aggregate.proof, Buffer.concat(claims.slice(0, 2)));
    pool.addSingle(0, data, dataRootHex, 1, 3, signed[1]);
    pool.addSingle(0, data, dataRootHex, 2, 3, signed[2]);

    const blockSlot = data.slot + MIN_ATTESTATION_INCLUSION_DELAY_PQ;
    const all: PqAttestationFilters = {isIncludable: () => true, isOnChain: () => () => false};
    const {attestations, proof} = await pool.getAttestationsForBlock(blockSlot, all, 60_000);
    expect(attestations[0].aggregationBits.toBoolArray()).toEqual([true, true, true]);
    expect(await verifier.verifyProofSets([{claims: Buffer.concat(claims.slice(0, 3)), proof}])).toBe(true);
  }, 120_000);

  it("merges a block's proof ahead of its slot, and again for more attesters", async () => {
    const pool = new PqAttestationPool();
    const blockSlot = data.slot + MIN_ATTESTATION_INCLUSION_DELAY_PQ;
    const all: PqAttestationFilters = {isIncludable: () => true, isOnChain: () => () => false};
    pool.addSingle(0, data, dataRootHex, 0, 2, signed[0]);

    await pool.prepareBlock(blockSlot, all, 60_000);
    const first = await pool.getAttestationsForBlock(blockSlot, all, 0);
    expect(first.source).toBe("prepared");
    expect(first.attestations[0].aggregationBits.toBoolArray()).toEqual([true, false]);

    // Nothing new: what is held stays
    await pool.prepareBlock(blockSlot, all, 60_000);
    expect((await pool.getAttestationsForBlock(blockSlot, all, 0)).proof).toBe(first.proof);

    // No time for the merge: what is held stays
    pool.addSingle(0, data, dataRootHex, 1, 2, signed[1]);
    await pool.prepareBlock(blockSlot, all, 0);
    expect((await pool.getAttestationsForBlock(blockSlot, all, 0)).proof).toBe(first.proof);

    await pool.prepareBlock(blockSlot, all, 60_000);
    const second = await pool.getAttestationsForBlock(blockSlot, all, 0);
    expect(second.source).toBe("prepared");
    expect(second.attestations[0].aggregationBits.toBoolArray()).toEqual([true, true]);
    expect(await verifier.verifyProofSets([{claims: Buffer.concat(claims.slice(0, 2)), proof: second.proof}])).toBe(
      true
    );

    // A state that does not accept what was merged gets none of it
    const other = await pool.getAttestationsForBlock(blockSlot, {...all, isIncludable: () => false}, 0);
    expect(other.source).toBe("empty");
  }, 120_000);

  it("merges a block's first proof however little time is left, and has the block wait for it", async () => {
    const pool = new PqAttestationPool();
    const blockSlot = data.slot + MIN_ATTESTATION_INCLUSION_DELAY_PQ;
    const all: PqAttestationFilters = {isIncludable: () => true, isOnChain: () => () => false};
    pool.addSingle(0, data, dataRootHex, 0, 2, signed[0]);
    pool.addSingle(0, data, dataRootHex, 1, 2, signed[1]);

    const preparing = pool.prepareBlock(blockSlot, all, 0);
    expect((await pool.getAttestationsForBlock(blockSlot, all, 0)).source).toBe("late");
    expect((await pool.getAttestationsForBlock(blockSlot, all, 60_000)).source).toBe("prepared");
    await preparing;
  }, 120_000);

  it("keeps a verified committee proof ready while a larger block proof is being prepared", async () => {
    const source = new PqAttestationPool();
    const pool = new PqAttestationPool();
    const blockSlot = data.slot + MIN_ATTESTATION_INCLUSION_DELAY_PQ;
    const filters: PqAttestationFilters = {
      isIncludable: () => true,
      isOnChain: (_, committeeIndex) => (position) => committeeIndex === 0 && position < 2,
    };
    for (const [committeeIndex, positions] of [
      [0, 1, 2],
      [2, 3],
    ].entries()) {
      for (const position of positions) {
        source.addSingle(committeeIndex, data, dataRootHex, position, committeeSize, signed[position]);
      }
      const proven = await source.getAggregate(data.slot, dataRootHex, committeeIndex);
      if (!proven) throw Error("missing committee proof");
      const {aggregate, aggregationBits} = proven.aggregate;
      pool.addAggregate(committeeIndex, data, dataRootHex, aggregationBits, aggregate.proof, aggregate.claims);
    }
    // This signed vote can only be included once there is a new proof.
    pool.addSingle(1, data, dataRootHex, 0, committeeSize, signed[0]);
    await pool.prepareBlock(blockSlot, filters, 0);
    const upgrading = pool.prepareBlock(blockSlot, filters, 60_000);
    const first = await pool.getAttestationsForBlock(blockSlot, filters, 0);
    expect(first.source).toBe("prepared");
    expect(first.attestations).toHaveLength(1);
    expect(first.attestations[0].committeeBits.getTrueBitIndexes()).toEqual([1]);
    expect(first.attestations[0].aggregationBits.getTrueBitIndexes()).toEqual([2, 3]);
    expect(await verifier.verifyProofSets([{claims: Buffer.concat([claims[2], claims[3]]), proof: first.proof}])).toBe(
      true
    );
    await upgrading;
    const second = await pool.getAttestationsForBlock(blockSlot, filters, 0);
    expect(second.attestations[0].committeeBits.getTrueBitIndexes()).toEqual([0, 1]);
    expect(await verifier.verifyProofSets([{claims: Buffer.concat(claims), proof: second.proof}])).toBe(true);
    const other = await pool.getAttestationsForBlock(blockSlot, {...filters, isIncludable: () => false}, 0);
    expect(other.source).toBe("empty");
  }, 120_000);

  it("uses the merge budget for the committees adding the most attesters and packs them in committee order", async () => {
    const pool = new PqAttestationPool();
    const earlier = {...data, slot: data.slot - 1};
    pool.addSingle(0, earlier, "0x02", 0, committeeSize, signed[0]);
    const all: PqAttestationFilters = {isIncludable: () => true, isOnChain: () => () => false};
    // Measure one committee at one second, independent of the test machine.
    const clock = vi.spyOn(Date, "now").mockReturnValueOnce(5000).mockReturnValue(6000);
    const calibration = await pool
      .mergeForBlock(earlier.slot + MIN_ATTESTATION_INCLUSION_DELAY_PQ, all, 60_000, null)
      .finally(() => clock.mockRestore());
    if (!calibration) throw Error("missing calibration proof");
    pool.addAggregate(0, data, dataRootHex, calibration.attestations[0].aggregationBits, calibration.proof, claims[0]);
    for (const [committeeIndex, positions] of [[1], [1, 2], [0, 2, 3]].entries()) {
      for (const position of positions) {
        pool.addSingle(committeeIndex, data, dataRootHex, position, committeeSize, signed[position]);
      }
    }
    const filters: PqAttestationFilters = {
      isIncludable: (candidate) => candidate === data,
      isOnChain: (_, index) => (position) => index === 0 && position === 1,
    };
    const blockSlot = data.slot + MIN_ATTESTATION_INCLUSION_DELAY_PQ;
    await pool.prepareBlock(blockSlot, filters, 0);
    await pool.prepareBlock(blockSlot, filters, 4000);
    const packed = await pool.getAttestationsForBlock(blockSlot, filters, 0);
    expect(packed.source).toBe("prepared");
    expect(packed.attestations[0].committeeBits.getTrueBitIndexes()).toEqual([1, 2]);
    expect(packed.attestations[0].aggregationBits.getTrueBitIndexes()).toEqual([1, 2, 4, 6, 7]);
    expect(await verifier.verifyProofSets([{claims: Buffer.concat(claims), proof: packed.proof}])).toBe(true);
  }, 120_000);

  it.each([
    {name: "a newer committee over an older one adding a few more attesters", newer: [1, 2], expected: "newer"},
    {name: "an older committee adding many more attesters over a newer one", newer: [], expected: "older"},
  ])(
    "uses the merge budget for $name",
    async ({newer, expected}) => {
      const pool = new PqAttestationPool();
      const earlier = {...data, slot: data.slot - 1};
      pool.addSingle(0, earlier, "0x02", 0, committeeSize, signed[0]);
      const all: PqAttestationFilters = {isIncludable: () => true, isOnChain: () => () => false};
      // Measure one committee at one second, independent of the test machine.
      const clock = vi.spyOn(Date, "now").mockReturnValueOnce(5000).mockReturnValue(6000);
      const calibration = await pool
        .mergeForBlock(earlier.slot + MIN_ATTESTATION_INCLUSION_DELAY_PQ, all, 60_000, null)
        .finally(() => clock.mockRestore());
      if (!calibration) throw Error("missing calibration proof");
      pool.addAggregate(
        0,
        data,
        dataRootHex,
        calibration.attestations[0].aggregationBits,
        calibration.proof,
        claims[0]
      );
      for (const position of newer) pool.addSingle(0, data, dataRootHex, position, committeeSize, signed[position]);
      for (const position of [1, 2, 3]) pool.addSingle(0, earlier, "0x02", position, committeeSize, signed[position]);

      const blockSlot = data.slot + MIN_ATTESTATION_INCLUSION_DELAY_PQ;
      await pool.prepareBlock(blockSlot, all, 0);
      // Time for one committee
      await pool.prepareBlock(blockSlot, all, 2500);
      const packed = await pool.getAttestationsForBlock(blockSlot, all, 0);
      expect(packed.source).toBe("prepared");
      const positions = expected === "newer" ? [0, ...newer] : [0, 1, 2, 3];
      expect(packed.attestations.map((attestation) => attestation.data.slot)).toEqual([
        expected === "newer" ? data.slot : earlier.slot,
      ]);
      expect(packed.attestations[0].aggregationBits.getTrueBitIndexes()).toEqual(positions);
      expect(
        await verifier.verifyProofSets([
          {claims: Buffer.concat(positions.map((position) => claims[position])), proof: packed.proof},
        ])
      ).toBe(true);
    },
    120_000
  );
});
