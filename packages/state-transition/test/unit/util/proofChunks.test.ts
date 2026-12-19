import {describe, expect, it} from "vitest";
import {digest} from "@chainsafe/as-sha256";
import {VectorCompositeType} from "@chainsafe/ssz";
import {MAX_PROOF_CHUNK_SIZE, PROOF_CHUNK_INCLUSION_PROOF_DEPTH, TOTAL_PROOF_CHUNKS} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {
  buildProofChunks,
  computeProofChunks,
  computeProofChunksRoot,
  proofFromChunks,
  verifyProofChunkInclusionProof,
} from "../../../src/util/proofChunks.js";

function proof(length: number): Uint8Array {
  return Uint8Array.from({length}, (_, i) => i % 251);
}

describe("proofChunks", () => {
  it("constants are consistent", () => {
    expect(2 ** PROOF_CHUNK_INCLUSION_PROOF_DEPTH).toBe(TOTAL_PROOF_CHUNKS);
    expect(Math.floor(ssz.izar.AttestationProof.limitBytes / TOTAL_PROOF_CHUNKS)).toBe(MAX_PROOF_CHUNK_SIZE);
  });

  it("chunks concatenate to the proof", () => {
    for (const length of [0, 1, 63, 64, 65, 200_000, MAX_PROOF_CHUNK_SIZE * TOTAL_PROOF_CHUNKS]) {
      const data = proof(length);
      const chunks = computeProofChunks(data);
      const chunkSize = Math.ceil(length / TOTAL_PROOF_CHUNKS);

      expect(chunks.length).toBe(TOTAL_PROOF_CHUNKS);
      for (const chunk of chunks) {
        expect(chunk.length).toBeLessThanOrEqual(chunkSize);
      }
      expect(Buffer.concat(chunks)).toEqual(Buffer.from(data));
      expect(proofFromChunks(chunks)).toEqual(data);
    }
  });

  it("chunks of the example proof are 3125 bytes", () => {
    const chunks = computeProofChunks(proof(200_000));
    for (const chunk of chunks) {
      expect(chunk.length).toBe(3_125);
    }
  });

  it("chunks are unpadded", () => {
    const total = TOTAL_PROOF_CHUNKS;
    for (const [dataLength, chunkSize, nonEmpty] of [
      [0, 0, 0],
      [1, 1, 1],
      [total - 1, 1, total - 1],
      [total, 1, total],
      [total + 1, 2, total / 2 + 1],
      [10 * total + 3, 11, Math.ceil((10 * total + 3) / 11)],
    ]) {
      const data = proof(dataLength);
      const chunks = computeProofChunks(data);

      for (const [index, chunk] of chunks.entries()) {
        const start = Math.min(index * chunkSize, dataLength);
        const end = Math.min(start + chunkSize, dataLength);
        expect(chunk).toEqual(data.subarray(start, end));
        expect(chunk.length > 0).toBe(index < nonEmpty);
      }
    }
  });

  it("only canonical chunks reassemble", () => {
    const data = proof(10_000);
    const chunks = computeProofChunks(data);
    expect(proofFromChunks(chunks)).toEqual(data);

    const movedByte = chunks.map((chunk) => Uint8Array.from(chunk));
    const first = movedByte[0];
    movedByte[0] = first.subarray(0, first.length - 1);
    movedByte[1] = Buffer.concat([first.subarray(first.length - 1), movedByte[1]]);
    expect(proofFromChunks(movedByte)).toBeNull();

    expect(proofFromChunks(chunks.slice(0, chunks.length - 1))).toBeNull();
  });

  it("oversized data is rejected", () => {
    expect(() => computeProofChunks(proof(MAX_PROOF_CHUNK_SIZE * TOTAL_PROOF_CHUNKS + 1))).toThrow();
  });

  it("root is the hash_tree_root of the chunk hashes", () => {
    const data = proof(10_000);
    const leaves = computeProofChunks(data).map((chunk) => digest(chunk));
    const leavesType = new VectorCompositeType(ssz.Root, TOTAL_PROOF_CHUNKS);
    expect(computeProofChunksRoot(data)).toEqual(leavesType.hashTreeRoot(leaves));
  });

  it("root commits to every byte", () => {
    const data = proof(10_000);
    const root = computeProofChunksRoot(data);
    for (const changedByte of [0, 5_000, 9_999]) {
      const changed = Uint8Array.from(data);
      changed[changedByte] ^= 1;
      expect(computeProofChunksRoot(changed)).not.toEqual(root);
    }
  });

  it("built chunks have valid inclusion proofs", () => {
    const data = proof(10_000);
    const {chunks, proofChunksRoot} = buildProofChunks(data);
    const expectedChunks = computeProofChunks(data);

    expect(proofChunksRoot).toEqual(computeProofChunksRoot(data));
    expect(chunks.length).toBe(TOTAL_PROOF_CHUNKS);
    for (const [index, chunk] of chunks.entries()) {
      expect(chunk.index).toBe(index);
      expect(chunk.chunk).toEqual(expectedChunks[index]);
      expect(verifyProofChunkInclusionProof(chunk, proofChunksRoot)).toBe(true);
    }
  });

  it("tampered chunks fail their inclusion proof", () => {
    const {chunks, proofChunksRoot} = buildProofChunks(proof(10_000));

    const wrongChunk = {...chunks[5], chunk: chunks[6].chunk};
    expect(verifyProofChunkInclusionProof(wrongChunk, proofChunksRoot)).toBe(false);

    const wrongIndex = {...chunks[5], index: 6};
    expect(verifyProofChunkInclusionProof(wrongIndex, proofChunksRoot)).toBe(false);

    const outOfRange = {...chunks[5], index: TOTAL_PROOF_CHUNKS};
    expect(verifyProofChunkInclusionProof(outOfRange, proofChunksRoot)).toBe(false);

    expect(verifyProofChunkInclusionProof(chunks[5], new Uint8Array(32).fill(9))).toBe(false);
  });
});
