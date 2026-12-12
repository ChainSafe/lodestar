import {beforeEach, describe, expect, it} from "vitest";
import {when} from "vitest-when";
import {routes} from "@lodestar/api";
import {ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {getBeaconBlockApi} from "../../../../../../src/api/impl/beacon/blocks/index.js";
import {defaultApiOptions} from "../../../../../../src/api/options.js";
import {ApiTestModules, getApiTestModules} from "../../../../../utils/api.js";
import {generateProtoBlock, generateSignedBlockAtSlot} from "../../../../../utils/typeGenerator.js";

describe("api - beacon - getBlockHeader", () => {
  const slot = 1;
  const block = generateSignedBlockAtSlot(slot);
  const blockRoot = toRootHex(ssz.phase0.BeaconBlock.hashTreeRoot(block.message));
  let modules: ApiTestModules;
  let api: ReturnType<typeof getBeaconBlockApi>;

  async function getHeaderByRoot(): Promise<routes.beacon.BlockHeaderResponse> {
    const {data} = (await api.getBlockHeader({blockId: blockRoot})) as {data: routes.beacon.BlockHeaderResponse};
    return data;
  }

  beforeEach(() => {
    modules = getApiTestModules();
    api = getBeaconBlockApi(defaultApiOptions, modules);
    when(modules.chain.getBlockByRoot)
      .calledWith(blockRoot)
      .thenResolve({block, executionOptimistic: false, finalized: false});
  });

  it("block on the canonical chain", async () => {
    modules.forkChoice.hasBlockHex.mockReturnValue(true);
    when(modules.forkChoice.getCanonicalBlockAtSlot).calledWith(slot).thenReturn(generateProtoBlock({slot, blockRoot}));

    expect((await getHeaderByRoot()).canonical).toBe(true);
  });

  it("orphaned block with another block canonical at its slot", async () => {
    modules.forkChoice.hasBlockHex.mockReturnValue(true);
    when(modules.forkChoice.getCanonicalBlockAtSlot)
      .calledWith(slot)
      .thenReturn(generateProtoBlock({slot, blockRoot: toRootHex(Buffer.alloc(32, 2))}));

    const header = await getHeaderByRoot();
    expect(header.canonical).toBe(false);
    expect(toRootHex(header.root)).toBe(blockRoot);
  });

  it("archived block that is no longer in fork choice", async () => {
    modules.forkChoice.hasBlockHex.mockReturnValue(false);
    when(modules.chain.getBlockByRoot)
      .calledWith(blockRoot)
      .thenResolve({block, executionOptimistic: false, finalized: true});

    expect((await getHeaderByRoot()).canonical).toBe(true);
    expect(modules.forkChoice.getCanonicalBlockAtSlot).not.toHaveBeenCalled();
  });
});
