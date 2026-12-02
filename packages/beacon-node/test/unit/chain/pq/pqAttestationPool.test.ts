import {beforeAll, describe, expect, it} from "vitest";
import {XMSS_CLAIM_SIZE, XMSS_SIGNED_SIZE, XmssSecretKey, aggregateXmssSignatures} from "@lodestar/native/leanvm";
import {MIN_ATTESTATION_INCLUSION_DELAY_PQ} from "@lodestar/params";
import {computeXmssAttestationLeafIndex} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {
  PROOF_LOG_INV_RATE,
  PqAttestationFilters,
  PqAttestationPool,
} from "../../../../src/chain/opPools/pqAttestationPool.js";
import {InsertOutcome} from "../../../../src/chain/opPools/types.js";
import {PqVerifier, canonicalClaims} from "../../../../src/chain/pq/verifier.js";

describe("PqAttestationPool", () => {
  const committeeSize = 4;
  const data = ssz.phase0.AttestationData.defaultValue();
  data.slot = 9;
  data.target.epoch = 1;
  const dataRootHex = "0x01";
  const signingRoot = new Uint8Array(32).fill(7);
  const verifier = new PqVerifier();

  const signed: Uint8Array[] = [];
  const claims: Uint8Array[] = [];

  beforeAll(async () => {
    // At once: a key and its first signature each take seconds on one thread
    const made = await Promise.all(
      Array.from({length: committeeSize}, async (_, i) => {
        const key = await XmssSecretKey.fromSeed(new Uint8Array(32).fill(i + 1));
        const claim = new Uint8Array(XMSS_CLAIM_SIZE);
        claim.set(key.toPublicKey(), 0);
        claim.set(signingRoot, 32);
        const signature = await key.sign(signingRoot, computeXmssAttestationLeafIndex(data.target.epoch));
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

    // With the first vote now available too, the proposer can prove the same signers directly.
    pool.addSingle(0, data, dataRootHex, 0, 3, signed[0]);
    const direct = await pool.getAttestationsForBlock(blockSlot, all, 60_000);
    const leaf = await aggregateXmssSignatures(
      [],
      Buffer.concat([signed[1], signed[2], signed[0]]),
      PROOF_LOG_INV_RATE
    );
    expect(direct.attestations).toEqual(attestations);
    expect(Buffer.compare(direct.proof, leaf.proof)).toBe(0);
    expect(await verifier.verifyProofSets([{claims: Buffer.concat(claims.slice(0, 3)), proof: direct.proof}])).toBe(
      true
    );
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
});
