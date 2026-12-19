import {beforeAll, describe, expect, it} from "vitest";
import {
  LEANVM_AVAILABLE,
  LEANVM_PROTOCOL_VERSION,
  XMSS_AGGREGATE_MAX_CHILDREN,
  XMSS_CLAIM_SIZE,
  XMSS_SIGNED_SIZE,
  type XmssAggregate,
  aggregateXmssSignatures,
  leanvmAllocatorStats,
  setupXmssAggregation,
  verifyXmssAggregate,
} from "../src/leanvm.js";
import {XMSS_MESSAGE_SIZE, XMSS_PUBKEY_SIZE, XMSS_SIGNATURE_SIZE, XmssSecretKey} from "../src/xmss.js";

const LOG_INV_RATE = 2;
const MESSAGE_A = new Uint8Array(XMSS_MESSAGE_SIZE).fill(0xaa);
const MESSAGE_B = new Uint8Array(XMSS_MESSAGE_SIZE).fill(0xbb);

function concat(...parts: Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat(parts));
}

function sortedClaims(...claims: Uint8Array[]): Uint8Array {
  return concat(...claims.sort((a, b) => Buffer.compare(a, b)));
}

describe.skipIf(!LEANVM_AVAILABLE)("leanvm", () => {
  let first: XmssSecretKey;
  let second: XmssSecretKey;
  /** `first` on A, `second` on A, `first` on B. */
  let signatures: Uint8Array[];
  let claims: Uint8Array[];
  let root: XmssAggregate;

  beforeAll(async () => {
    await setupXmssAggregation();
    first = await XmssSecretKey.generate(new Uint8Array(32).fill(1), 0, 15);
    second = await XmssSecretKey.generate(new Uint8Array(32).fill(2), 0, 15);
    signatures = await Promise.all([first.sign(MESSAGE_A, 7), second.sign(MESSAGE_A, 7), first.sign(MESSAGE_B, 8)]);
    claims = [
      concat(first.publicKey(), MESSAGE_A),
      concat(second.publicKey(), MESSAGE_A),
      concat(first.publicKey(), MESSAGE_B),
    ];

    const signed = claims.map((claim, i) => concat(claim, signatures[i]));
    const left = await aggregateXmssSignatures([], concat(signed[0], signed[1]), LOG_INV_RATE);
    const right = await aggregateXmssSignatures([], signed[2], LOG_INV_RATE);
    root = await aggregateXmssSignatures([left, right], new Uint8Array(0), LOG_INV_RATE);
  }, 120_000);

  it("packs claims in the sizes of the xmss keys", () => {
    expect(LEANVM_PROTOCOL_VERSION).toBeGreaterThan(0);
    expect(XMSS_CLAIM_SIZE).toBe(XMSS_PUBKEY_SIZE + XMSS_MESSAGE_SIZE);
    expect(XMSS_SIGNED_SIZE).toBe(XMSS_CLAIM_SIZE + XMSS_SIGNATURE_SIZE);
    expect(XMSS_AGGREGATE_MAX_CHILDREN).toBe(16);
  });

  it("claims the union of its children's claims, sorted", () => {
    expect(root.claims).toEqual(sortedClaims(...claims));
  });

  it("verifies against exactly its claims", async () => {
    expect(await verifyXmssAggregate(root.proof, root.claims)).toBe(true);
    expect(await verifyXmssAggregate(root.proof, root.claims.subarray(XMSS_CLAIM_SIZE))).toBe(false);

    const tampered = root.proof.slice();
    tampered[tampered.length - 1] ^= 1;
    expect(await verifyXmssAggregate(tampered, root.claims)).toBe(false);
    expect(await verifyXmssAggregate(new Uint8Array(7), root.claims)).toBe(false);
  });

  it("does not verify against a claim nobody signed", async () => {
    // `second` never signed B.
    const wrong = sortedClaims(claims[0], concat(second.publicKey(), MESSAGE_B), claims[2]);
    expect(await verifyXmssAggregate(root.proof, wrong)).toBe(false);
  });

  it("takes unsorted claims as unproven", async () => {
    const [a, b] = [
      root.claims.subarray(0, XMSS_CLAIM_SIZE),
      root.claims.subarray(XMSS_CLAIM_SIZE, 2 * XMSS_CLAIM_SIZE),
    ];
    const rest = root.claims.subarray(2 * XMSS_CLAIM_SIZE);
    expect(await verifyXmssAggregate(root.proof, concat(b, a, rest))).toBe(false);
    await expect(verifyXmssAggregate(root.proof, root.claims.subarray(1))).rejects.toThrow("InvalidClaimsLength");
  });

  it("narrows to declared claims", async () => {
    const onA = sortedClaims(claims[0], claims[1]);
    const narrowed = await aggregateXmssSignatures([root], new Uint8Array(0), LOG_INV_RATE, onA);
    expect(narrowed.claims).toEqual(onA);
    expect(await verifyXmssAggregate(narrowed.proof, onA)).toBe(true);
    expect(await verifyXmssAggregate(narrowed.proof, root.claims)).toBe(false);
  }, 60_000);

  it("serves a later proof from the blocks an earlier one freed", async () => {
    const before = leanvmAllocatorStats();
    expect(before.mappedBlocks).toBeGreaterThan(0);
    expect(before.retainedBytes).toBeGreaterThan(0);

    await aggregateXmssSignatures([root], new Uint8Array(0), LOG_INV_RATE);
    expect(leanvmAllocatorStats().reusedBlocks).toBeGreaterThan(before.reusedBlocks);
  }, 60_000);

  it("rejects what it cannot prove", async () => {
    await expect(aggregateXmssSignatures([], new Uint8Array(0), LOG_INV_RATE)).rejects.toThrow("InvalidInput");
    await expect(aggregateXmssSignatures([root], new Uint8Array(0), 9)).rejects.toThrow("InvalidInput");

    // `second` never signed B.
    const uncovered = sortedClaims(concat(second.publicKey(), MESSAGE_B));
    await expect(aggregateXmssSignatures([root], new Uint8Array(0), LOG_INV_RATE, uncovered)).rejects.toThrow(
      "InvalidInput"
    );

    const forged = concat(claims[1], signatures[0]);
    await expect(aggregateXmssSignatures([], forged, LOG_INV_RATE)).rejects.toThrow("InvalidSignature");
    await expect(aggregateXmssSignatures([], forged.subarray(1), LOG_INV_RATE)).rejects.toThrow("InvalidSignedLength");
    await expect(
      aggregateXmssSignatures(new Array(XMSS_AGGREGATE_MAX_CHILDREN + 1).fill(root), new Uint8Array(0), LOG_INV_RATE)
    ).rejects.toThrow("TooManyChildren");
  }, 60_000);
});
