import {describe, expect, it} from "vitest";
import {reqRespMethodsFromProtocolIds} from "../../../../src/network/reqresp/utils/peerProtocols.js";

describe("reqRespMethodsFromProtocolIds", () => {
  it("extracts reqresp methods and ignores other libp2p protocols", () => {
    expect(
      reqRespMethodsFromProtocolIds([
        "/ipfs/id/1.0.0",
        "/meshsub/1.1.0",
        "/eth2/beacon_chain/req/status/1/ssz_snappy",
        "/eth2/beacon_chain/req/beacon_blocks_by_root/2/ssz_snappy",
        "/eth2/beacon_chain/req/execution_payload_envelopes_by_root/1/ssz_snappy",
      ])
    ).toEqual(["status", "beacon_blocks_by_root", "execution_payload_envelopes_by_root"]);
  });

  it("returns an empty list when identify advertises no reqresp methods", () => {
    expect(reqRespMethodsFromProtocolIds(["/ipfs/id/1.0.0"])).toEqual([]);
  });
});
