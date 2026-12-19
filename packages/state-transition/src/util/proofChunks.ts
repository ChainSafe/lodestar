import {digest, digest64} from "@chainsafe/as-sha256";
import {MAX_PROOF_CHUNK_SIZE, PROOF_CHUNK_INCLUSION_PROOF_DEPTH, TOTAL_PROOF_CHUNKS} from "@lodestar/params";
import {izar} from "@lodestar/types";
import {verifyMerkleBranch} from "@lodestar/utils";

/**
 * Chunked dissemination of an aggregate's `AttestationProof` over waggle (WOOF):
 * https://notes.ethereum.org/9UKySJrWQSiChqHlPDlLwg
 *
 * The serialized proof splits into `TOTAL_PROOF_CHUNKS` chunks of `ceil(length / TOTAL_PROOF_CHUNKS)`
 * bytes with no padding: the last non-empty chunk can be shorter and trailing chunks can be empty.
 * `proofChunksRoot` is the `hash_tree_root` of the vector of the chunks' SHA-256 hashes, so each
 * chunk is verifiable on its own against the signed header.
 */

export function computeProofChunks(proof: Uint8Array): Uint8Array[] {
  const chunkSize = Math.ceil(proof.length / TOTAL_PROOF_CHUNKS);
  if (chunkSize > MAX_PROOF_CHUNK_SIZE) {
    throw Error(`Proof of ${proof.length} bytes does not fit into ${TOTAL_PROOF_CHUNKS} chunks`);
  }

  const chunks: Uint8Array[] = [];
  for (let index = 0; index < TOTAL_PROOF_CHUNKS; index++) {
    const start = Math.min(index * chunkSize, proof.length);
    const end = Math.min(start + chunkSize, proof.length);
    chunks.push(proof.subarray(start, end));
  }
  return chunks;
}

export function computeProofChunksRoot(proof: Uint8Array): Uint8Array {
  return chunksTreeLayers(computeProofChunks(proof))[PROOF_CHUNK_INCLUSION_PROOF_DEPTH][0];
}

export function buildProofChunks(proof: Uint8Array): {chunks: izar.ProofChunk[]; proofChunksRoot: Uint8Array} {
  const chunkBytes = computeProofChunks(proof);
  const layers = chunksTreeLayers(chunkBytes);

  const chunks = chunkBytes.map((chunk, index) => {
    const chunkInclusionProof: Uint8Array[] = [];
    for (let depth = 0; depth < PROOF_CHUNK_INCLUSION_PROOF_DEPTH; depth++) {
      chunkInclusionProof.push(layers[depth][(index >> depth) ^ 1]);
    }
    return {index, chunk, chunkInclusionProof};
  });

  return {chunks, proofChunksRoot: layers[PROOF_CHUNK_INCLUSION_PROOF_DEPTH][0]};
}

export function verifyProofChunkInclusionProof(chunk: izar.ProofChunk, proofChunksRoot: Uint8Array): boolean {
  if (chunk.index >= TOTAL_PROOF_CHUNKS) {
    return false;
  }
  return verifyMerkleBranch(
    digest(chunk.chunk),
    chunk.chunkInclusionProof,
    PROOF_CHUNK_INCLUSION_PROOF_DEPTH,
    chunk.index,
    proofChunksRoot
  );
}

/**
 * Reassembles a proof from all of its chunks in index order. Returns null unless the chunks are
 * split exactly like `computeProofChunks` splits the result, so an aggregator cannot commit to a
 * second chunking of the same proof.
 */
export function proofFromChunks(chunks: Uint8Array[]): Uint8Array | null {
  if (chunks.length !== TOTAL_PROOF_CHUNKS) {
    return null;
  }

  let totalLength = 0;
  for (const chunk of chunks) {
    totalLength += chunk.length;
  }

  const chunkSize = Math.ceil(totalLength / TOTAL_PROOF_CHUNKS);
  const proof = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    if (chunk.length !== Math.min(chunkSize, totalLength - offset)) {
      return null;
    }
    proof.set(chunk, offset);
    offset += chunk.length;
  }
  return proof;
}

function chunksTreeLayers(chunks: Uint8Array[]): Uint8Array[][] {
  const layers: Uint8Array[][] = [chunks.map((chunk) => digest(chunk))];
  for (let depth = 0; depth < PROOF_CHUNK_INCLUSION_PROOF_DEPTH; depth++) {
    const previous = layers[depth];
    const next: Uint8Array[] = [];
    for (let i = 0; i < previous.length; i += 2) {
      next.push(digest64(Buffer.concat([previous[i], previous[i + 1]])));
    }
    layers.push(next);
  }
  return layers;
}
