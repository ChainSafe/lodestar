import {beforeEach, describe, expect, it, vi} from "vitest";
import {ForkName, INCLUSION_LIST_COMMITTEE_SIZE} from "@lodestar/params";
import {gloas, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {IJsonRpcHttpClient, JsonRpcHttpClientEventEmitter} from "../../../src/execution/engine/jsonRpcHttpClient.js";
import {JsonRpcEngineTransport} from "../../../src/execution/engine/jsonRpcTransport.js";
import {emptyInclusionLists} from "../../../src/execution/engine/omissionClaimSideband.js";

describe("ExecutionEngine / JsonRpcEngineTransport newPayload", () => {
  const payload = {...ssz.gloas.ExecutionPayload.defaultValue(), blockHash: new Uint8Array(32).fill(0x77)};
  const blockHash = toRootHex(payload.blockHash);

  const fetchWithRetries = vi.fn();
  const transport = new JsonRpcEngineTransport({
    fetchWithRetries,
    emitter: new JsonRpcHttpClientEventEmitter(),
  } as unknown as IJsonRpcHttpClient);

  function listsWith(position: number, byte: number): Uint8Array[][] {
    const lists = emptyInclusionLists();
    lists[position] = [Uint8Array.of(byte)];
    return lists;
  }

  function claimsWith(byte: number, evaluationIndex: bigint): gloas.OmissionClaim[] {
    return [{transactionHash: new Uint8Array(32).fill(byte), evaluationIndex}];
  }

  function newPayload(lists?: Uint8Array[][], claims?: gloas.OmissionClaim[]): Promise<unknown> {
    return transport.newPayload(
      ForkName.heze,
      payload,
      [],
      new Uint8Array(32),
      ssz.gloas.ExecutionRequests.defaultValue(),
      lists,
      claims
    );
  }

  beforeEach(() => {
    fetchWithRetries.mockReset();
    fetchWithRetries.mockResolvedValue({status: "VALID", latestValidHash: blockHash, validationError: null});
  });

  it("sends the lists and claims of each call even when the payload block hash is the same", async () => {
    await Promise.all([
      newPayload(listsWith(2, 0xaa), claimsWith(0x11, 1n)),
      newPayload(listsWith(9, 0xbb), claimsWith(0x22, 2n ** 64n - 1n)),
    ]);

    const [first, second] = fetchWithRetries.mock.calls.map(([request]) => request.params);
    expect(first[4]).toHaveLength(INCLUSION_LIST_COMMITTEE_SIZE);
    expect(first[4][2]).toEqual(["0xaa"]);
    expect(first[4][9]).toEqual([]);
    expect(first[5]).toEqual([{transactionHash: `0x${"11".repeat(32)}`, evaluationIndex: "0x1"}]);
    expect(second[4][9]).toEqual(["0xbb"]);
    expect(second[4][2]).toEqual([]);
    expect(second[5]).toEqual([{transactionHash: `0x${"22".repeat(32)}`, evaluationIndex: "0xffffffffffffffff"}]);
  });

  it("does not mutate the lists it is given", async () => {
    const lists = listsWith(2, 0xaa);
    await newPayload(lists, []);
    await newPayload(lists, []);

    expect(lists[0]).toEqual([]);
    expect(lists[2]).toEqual([Uint8Array.of(0xaa)]);
  });

  it("rejects a Heze payload without inclusion lists or omission claims", async () => {
    await expect(newPayload(undefined, [])).rejects.toThrow("inclusionListsByPosition required");
    await expect(newPayload(emptyInclusionLists(), undefined)).rejects.toThrow("omissionClaims required");
    expect(fetchWithRetries).not.toHaveBeenCalled();
  });
});
