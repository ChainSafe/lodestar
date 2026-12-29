import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createBeaconConfig, createChainForkConfig} from "@lodestar/config";
import {config} from "@lodestar/config/test-utils";
import {testLogger} from "@lodestar/logger/test-utils";
import {ZERO_HASH} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {toHex} from "@lodestar/utils";
import {ENRKey, MetadataController, getENRForkID} from "../../../src/network/metadata.js";
import {NetworkConfig} from "../../../src/network/networkConfig.js";
import {computeNodeId} from "../../../src/network/subnets/index.js";
import {CustodyConfig} from "../../../src/util/dataColumns.js";
import {serializeCgc} from "../../../src/util/metadata.js";
import {getValidPeerId} from "../../utils/peer.js";

describe("network / metadata", () => {
  describe("getENRForkID", () => {
    // At 0, next fork is altair
    const currentEpoch = 0;
    const enrForkID = getENRForkID(config, currentEpoch);

    it("enrForkID.nextForkVersion", () => {
      expect(toHex(enrForkID.nextForkVersion)).toBe(toHex(config.ALTAIR_FORK_VERSION));
    });

    it("enrForkID.nextForkEpoch", () => {
      expect(enrForkID.nextForkEpoch).toBe(config.ALTAIR_FORK_EPOCH);
    });

    it("it's possible to serialize enr fork id", () => {
      ssz.phase0.ENRForkID.hashTreeRoot(enrForkID);
    });
  });

  describe("MetadataController", () => {
    const logger = testLogger();

    it("should upstream CGC on all forks", () => {
      const onSetValue = vi.fn();
      const config = createBeaconConfig(
        createChainForkConfig({
          ALTAIR_FORK_EPOCH: 1,
          BELLATRIX_FORK_EPOCH: 2,
          CAPELLA_FORK_EPOCH: 3,
          DENEB_FORK_EPOCH: 4,
          ELECTRA_FORK_EPOCH: 5,
          FULU_FORK_EPOCH: 6,
        }),
        ZERO_HASH
      );
      const nodeId = computeNodeId(getValidPeerId());
      const networkConfig: NetworkConfig = {
        nodeId,
        config,
        custodyConfig: new CustodyConfig({
          nodeId,
          config,
        }),
      };
      const metadata = new MetadataController({}, {onSetValue, networkConfig, logger});

      metadata.upstreamValues(0);

      expect(onSetValue).toHaveBeenCalledWith(ENRKey.cgc, expect.anything());
    });

    it("should remove syncnets from the ENR from izar", () => {
      const forkEpochs = {
        ALTAIR_FORK_EPOCH: 0,
        BELLATRIX_FORK_EPOCH: 0,
        CAPELLA_FORK_EPOCH: 0,
        DENEB_FORK_EPOCH: 0,
        ELECTRA_FORK_EPOCH: 0,
        FULU_FORK_EPOCH: 0,
        GLOAS_FORK_EPOCH: 0,
        HEZE_FORK_EPOCH: 0,
      };
      for (const [izarForkEpoch, expected] of [
        [Infinity, expect.any(Uint8Array)],
        [0, null],
      ] as const) {
        const onSetValue = vi.fn();
        const config = createBeaconConfig(
          createChainForkConfig({...forkEpochs, IZAR_FORK_EPOCH: izarForkEpoch}),
          ZERO_HASH
        );
        const nodeId = computeNodeId(getValidPeerId());
        const networkConfig: NetworkConfig = {nodeId, config, custodyConfig: new CustodyConfig({nodeId, config})};
        new MetadataController({}, {onSetValue, networkConfig, logger}).upstreamValues(0);

        expect(onSetValue).toHaveBeenCalledWith(ENRKey.syncnets, expected);
      }
    });

    it("should call onSetValue with the correct cgc", () => {
      const onSetValue = vi.fn();
      const nodeId = computeNodeId(getValidPeerId());
      const networkConfig: NetworkConfig = {
        nodeId,
        config,
        custodyConfig: new CustodyConfig({
          nodeId,
          config,
        }),
      };
      const metadata = new MetadataController({}, {onSetValue, networkConfig, logger});
      metadata.custodyGroupCount = 128;
      expect(onSetValue).toHaveBeenCalledWith(ENRKey.cgc, serializeCgc(128));
    });

    it("should increment seqNumber when cgc is updated", () => {
      const onSetValue = vi.fn();
      const nodeId = computeNodeId(getValidPeerId());
      const networkConfig: NetworkConfig = {
        nodeId,
        config,
        custodyConfig: new CustodyConfig({
          nodeId,
          config,
        }),
      };
      const metadata = new MetadataController({}, {onSetValue, networkConfig, logger});
      const initialSeqNumber = metadata.seqNumber;
      metadata.custodyGroupCount = 128;
      expect(metadata.seqNumber).toBe(initialSeqNumber + 1n);
    });

    it("should not increment seqNumber when cgc is set to the same value", () => {
      const onSetValue = vi.fn();
      const nodeId = computeNodeId(getValidPeerId());
      const networkConfig: NetworkConfig = {
        nodeId,
        config,
        custodyConfig: new CustodyConfig({
          nodeId,
          config,
        }),
      };
      const metadata = new MetadataController({}, {onSetValue, networkConfig, logger});
      metadata.custodyGroupCount = 128;
      const initialSeqNumber = metadata.seqNumber;
      metadata.custodyGroupCount = 128;
      expect(metadata.seqNumber).toBe(initialSeqNumber);
    });

    describe("persisted seqNumber", () => {
      let metadataFile: string;

      function getMetadataController(nodeId: Uint8Array): MetadataController {
        const networkConfig: NetworkConfig = {nodeId, config, custodyConfig: new CustodyConfig({nodeId, config})};
        return new MetadataController({metadataFile}, {onSetValue: vi.fn(), networkConfig, logger});
      }

      beforeEach(() => {
        metadataFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lodestar-metadata-")), "metadata.json");
      });

      afterEach(() => {
        fs.rmSync(path.dirname(metadataFile), {recursive: true});
      });

      it("should start above the seqNumber persisted for the same node id", () => {
        const nodeId = computeNodeId(getValidPeerId());
        const metadata = getMetadataController(nodeId);
        expect(metadata.seqNumber).toBe(0n);
        metadata.attnets = ssz.phase0.AttestationSubnets.defaultValue();
        metadata.syncnets = ssz.altair.SyncSubnets.defaultValue();
        metadata.custodyGroupCount = 128;
        expect(metadata.seqNumber).toBe(3n);

        expect(getMetadataController(nodeId).seqNumber).toBe(4n);
        expect(getMetadataController(nodeId).seqNumber).toBe(5n);
      });

      it("should start at 0 if the seqNumber was persisted for another node id", () => {
        const nodeId = computeNodeId(getValidPeerId());
        getMetadataController(nodeId).custodyGroupCount = 128;

        const otherNodeId = nodeId.slice();
        otherNodeId[0] ^= 1;
        expect(getMetadataController(otherNodeId).seqNumber).toBe(0n);
      });

      it("should start at 0 if the persisted file is not readable", () => {
        fs.writeFileSync(metadataFile, "not json");
        const nodeId = computeNodeId(getValidPeerId());
        expect(getMetadataController(nodeId).seqNumber).toBe(0n);
        expect(getMetadataController(nodeId).seqNumber).toBe(1n);
      });
    });
  });
});
