import {mkdtempSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {beforeEach, describe, expect, it, vi} from "vitest";
import {ForkName, INCLUSION_LIST_COMMITTEE_SIZE} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {IJsonRpcHttpClient, JsonRpcHttpClientEventEmitter} from "../../../src/execution/engine/jsonRpcHttpClient.js";
import {JsonRpcEngineTransport} from "../../../src/execution/engine/jsonRpcTransport.js";
import {emptyInclusionLists, recordInclusionLists} from "../../../src/execution/engine/omissionClaimSideband.js";

describe("ExecutionEngine / JsonRpcEngineTransport newPayload", () => {
  const payload = {...ssz.gloas.ExecutionPayload.defaultValue(), blockHash: new Uint8Array(32).fill(0x77)};
  const blockHash = toRootHex(payload.blockHash);
  const recordedLists = emptyInclusionLists();
  recordedLists[2] = [Uint8Array.of(0xaa)];

  const fetchWithRetries = vi.fn();
  const transport = new JsonRpcEngineTransport({
    fetchWithRetries,
    emitter: new JsonRpcHttpClientEventEmitter(),
  } as unknown as IJsonRpcHttpClient);

  async function newPayloadParams(): Promise<unknown[]> {
    await transport.newPayload(
      ForkName.heze,
      payload,
      [],
      new Uint8Array(32),
      ssz.electra.ExecutionRequests.defaultValue(),
      payload.transactions
    );
    return fetchWithRetries.mock.calls.at(-1)?.[0].params;
  }

  beforeEach(() => {
    fetchWithRetries.mockReset();
    fetchWithRetries.mockResolvedValue({status: "VALID", latestValidHash: blockHash, validationError: null});
    delete process.env.FOCIL_DEV_EXTRA_IL_TXS;
  });

  it("sends the recorded inclusion lists unchanged on every call", async () => {
    recordInclusionLists(blockHash, recordedLists);
    process.env.FOCIL_DEV_EXTRA_IL_TXS = "/nonexistent/extra-il.txt";

    const first = await newPayloadParams();
    const second = await newPayloadParams();

    expect(first[4]).toHaveLength(INCLUSION_LIST_COMMITTEE_SIZE);
    expect((first[4] as string[][])[2]).toEqual(["0xaa"]);
    expect((first[4] as string[][])[0]).toEqual([]);
    expect(second[4]).toEqual(first[4]);
    expect(recordedLists[0]).toEqual([]);
  });

  it("does not add the committee position 0 transactions from the dev environment variable", async () => {
    recordInclusionLists(blockHash, recordedLists);
    const baseline = (await newPayloadParams())[4];

    const file = join(mkdtempSync(join(tmpdir(), "extra-il-")), "extra.txt");
    writeFileSync(file, "0x02f8aa\n");
    process.env.FOCIL_DEV_EXTRA_IL_TXS = file;

    expect((await newPayloadParams())[4]).toEqual(baseline);
  });

  it("rejects a payload without recorded inclusion lists instead of sending a flat list", async () => {
    const unknown = {...payload, blockHash: new Uint8Array(32).fill(0x78)};

    await expect(
      transport.newPayload(
        ForkName.heze,
        unknown,
        [],
        new Uint8Array(32),
        ssz.electra.ExecutionRequests.defaultValue(),
        unknown.transactions
      )
    ).rejects.toThrow("Inclusion lists not recorded");
    expect(fetchWithRetries).not.toHaveBeenCalled();
  });
});
