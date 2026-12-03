import {generateKeyPair} from "@libp2p/crypto/keys";
import {multiaddr} from "@multiformats/multiaddr";
import {describe, expect, it} from "vitest";
import {type ENR, SignableENR} from "@chainsafe/enr";
import {config} from "@lodestar/config/test-utils";
import {ssz} from "@lodestar/types";
import {
  AddressScope,
  ENRRelevance,
  enrRelevance,
  getAddressScope,
  getENRMultiaddr,
} from "../../../../src/network/discv5/utils.js";
import {ENRKey, getENRForkID} from "../../../../src/network/metadata.js";
import {ClockStatic} from "../../../utils/clock.js";

describe("network / discv5 / enrRelevance", () => {
  const clock = new ClockStatic(0);

  async function createEnr(opts: {tcp?: boolean; quic?: boolean; eth2?: boolean}): Promise<SignableENR> {
    const privateKey = await generateKeyPair("secp256k1");
    const enr = SignableENR.createFromPrivateKey(privateKey);

    if (opts.tcp) {
      enr.setLocationMultiaddr(multiaddr("/ip4/192.168.1.1/tcp/9000"));
    }
    if (opts.quic) {
      enr.setLocationMultiaddr(multiaddr("/ip4/192.168.1.1/udp/9001/quic-v1"));
    }
    if (opts.eth2) {
      const enrForkID = getENRForkID(config, 0);
      enr.set(ENRKey.eth2, ssz.phase0.ENRForkID.serialize(enrForkID));
    }

    return enr;
  }

  it("should return no_transport for ENR without tcp or quic", async () => {
    const enr = await createEnr({eth2: true});
    expect(enrRelevance(enr as unknown as ENR, config, clock)).toBe(ENRRelevance.no_transport);
  });

  it("should return relevant for ENR with tcp only", async () => {
    const enr = await createEnr({tcp: true, eth2: true});
    expect(enrRelevance(enr as unknown as ENR, config, clock)).toBe(ENRRelevance.relevant);
  });

  it("classifies a loopback referral according to the responder's scope", async () => {
    const enr = await createEnr({tcp: true, eth2: true});
    enr.ip = "127.0.0.2";
    const record = enr.toENR();

    expect(enrRelevance(record, config, clock, AddressScope.Public)).toBe(ENRRelevance.no_transport);
    expect(enrRelevance(record, config, clock, AddressScope.Private)).toBe(ENRRelevance.no_transport);
    expect(enrRelevance(record, config, clock, AddressScope.Loopback)).toBe(ENRRelevance.relevant);
  });

  it("should return relevant for ENR with quic only", async () => {
    const enr = await createEnr({quic: true, eth2: true});
    expect(enrRelevance(enr as unknown as ENR, config, clock)).toBe(ENRRelevance.relevant);
  });

  it("should return relevant for ENR with both tcp and quic", async () => {
    const enr = await createEnr({tcp: true, quic: true, eth2: true});
    expect(enrRelevance(enr as unknown as ENR, config, clock)).toBe(ENRRelevance.relevant);
  });

  it("should return no_eth2 for ENR without eth2 field", async () => {
    const enr = await createEnr({tcp: true});
    expect(enrRelevance(enr as unknown as ENR, config, clock)).toBe(ENRRelevance.no_eth2);
  });

  it("should return unknown_forkDigest for ENR with unrecognized fork digest", async () => {
    const enr = await createEnr({tcp: true});
    // Set a fake eth2 field with an unknown fork digest
    const fakeEth2 = new Uint8Array(16);
    fakeEth2.set([0xff, 0xff, 0xff, 0xff], 0);
    enr.set(ENRKey.eth2, fakeEth2);
    expect(enrRelevance(enr as unknown as ENR, config, clock)).toBe(ENRRelevance.unknown_forkDigest);
  });

  it("should return no_transport for ENR with malformed ip instead of throw", async () => {
    const enr = await createEnr({eth2: true});
    enr.set("ip", new Uint8Array([1, 2, 3])); // invalid IP, 3 bytes instead of 4 for IPv4
    enr.set("tcp", new Uint8Array([0x23, 0x28])); // port 9000
    expect(() => enrRelevance(enr as unknown as ENR, config, clock)).not.toThrow();
    expect(enrRelevance(enr as unknown as ENR, config, clock)).toBe(ENRRelevance.no_transport);
  });
});

describe("network / discv5 / referral endpoints", () => {
  it.each([
    ["8.8.8.8", AddressScope.Public],
    ["2606:4700::1", AddressScope.Public],
    ["10.1.2.3", AddressScope.Private],
    ["169.254.1.2", AddressScope.Private],
    ["100.64.0.1", AddressScope.Private],
    ["fd00::1", AddressScope.Private],
    ["fe80::1", AddressScope.Private],
    ["::ffff:10.1.2.3", AddressScope.Private],
    ["127.0.0.2", AddressScope.Loopback],
    ["::1", AddressScope.Loopback],
    ["::ffff:7f00:1", AddressScope.Loopback],
    ["0.0.0.0", undefined],
    ["::", undefined],
    ["224.0.0.1", undefined],
    ["ff02::1", undefined],
  ] as const)("classifies %s", (ip, scope) => {
    expect(getAddressScope(ip)).toBe(scope);
  });

  it("selects eligible families separately for TCP and QUIC", async () => {
    const enr = SignableENR.createFromPrivateKey(await generateKeyPair("secp256k1"));
    const tcp4 = multiaddr("/ip4/10.1.2.3/tcp/9000");
    const tcp6 = multiaddr("/ip6/2606:4700::1/tcp/9000");
    const quic4 = multiaddr("/ip4/10.1.2.3/udp/9001/quic-v1");
    enr.setLocationMultiaddr(tcp4);
    enr.setLocationMultiaddr(tcp6);
    enr.setLocationMultiaddr(quic4);
    const record = enr.toENR();

    expect(getENRMultiaddr(record, "tcp", AddressScope.Public)?.equals(tcp6)).toBe(true);
    expect(getENRMultiaddr(record, "quic", AddressScope.Public)).toBeUndefined();
    expect(getENRMultiaddr(record, "tcp", AddressScope.Private)?.equals(tcp4)).toBe(true);
    expect(getENRMultiaddr(record, "quic", AddressScope.Private)?.equals(quic4)).toBe(true);
  });

  it("accepts loopback endpoints only from loopback responders or configured bootnodes", async () => {
    const enr = SignableENR.createFromPrivateKey(await generateKeyPair("secp256k1"));
    const tcp = multiaddr("/ip6/::1/tcp/9000");
    enr.setLocationMultiaddr(tcp);
    const record = enr.toENR();

    expect(getENRMultiaddr(record, "tcp", AddressScope.Public)).toBeUndefined();
    expect(getENRMultiaddr(record, "tcp", AddressScope.Private)).toBeUndefined();
    expect(getENRMultiaddr(record, "tcp", AddressScope.Loopback)?.equals(tcp)).toBe(true);
    expect(getENRMultiaddr(record, "tcp")?.equals(tcp)).toBe(true);
  });
});
