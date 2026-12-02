import os from "node:os";
import {describe, expect, it} from "vitest";
import {ArchiveMode, IBeaconNodeOptions, defaultOptions} from "@lodestar/beacon-node";
import {RecursivePartial} from "@lodestar/utils";
import {BeaconNodeArgs, parseBeaconNodeArgs} from "../../../src/options/beaconNodeOptions/index.js";
import {
  NetworkArgs,
  hasGlobalIPv6Address,
  parseListenArgs,
  parseArgs as parseNetworkArgs,
} from "../../../src/options/beaconNodeOptions/network.js";

describe("options / beaconNodeOptions", () => {
  it.each([
    [0, 1],
    [1, 2],
    [2, 3],
    [9, 10],
    [10, 11],
    [25, 27],
    [100, 110],
  ])("defaults maxPeers above targetPeers=%s to %s", (targetPeers, maxPeers) => {
    expect(parseNetworkArgs({targetPeers, listenAddress: "127.0.0.1"})).toMatchObject({targetPeers, maxPeers});
  });

  it("preserves the network defaults when targetPeers is omitted", () => {
    expect(parseNetworkArgs({listenAddress: "127.0.0.1"})).toMatchObject({
      targetPeers: defaultOptions.network.targetPeers,
      maxPeers: defaultOptions.network.maxPeers,
    });
  });

  it.each([1, 5])("preserves an explicit maxPeers=%s", (maxPeers) => {
    expect(parseNetworkArgs({targetPeers: 1, "network.maxPeers": maxPeers, listenAddress: "127.0.0.1"})).toMatchObject({
      targetPeers: 1,
      maxPeers,
    });
  });

  it.each([
    [-1, undefined],
    [-0.5, undefined],
    [-100, undefined],
    [-1, 2],
  ])("rejects targetPeers=%s with maxPeers=%s", (targetPeers, maxPeers) => {
    expect(() => parseNetworkArgs({targetPeers, "network.maxPeers": maxPeers, listenAddress: "127.0.0.1"})).toThrow(
      "targetPeers must be greater than or equal to 0"
    );
  });

  it("still rejects an explicit maxPeers below targetPeers", () => {
    expect(() => parseNetworkArgs({targetPeers: 2, "network.maxPeers": 1, listenAddress: "127.0.0.1"})).toThrow(
      "network.maxPeers must be greater than or equal to targetPeers"
    );
  });

  it("Should parse BeaconNodeArgs", () => {
    // Cast to match the expected fully defined type
    const beaconNodeArgsPartial = {
      "api.maxGindicesInProof": 1000,
      "api.disableBidValidation": true,
      "rest.namespace": [],
      "rest.cors": "*",
      rest: true,
      "rest.address": "127.0.0.1",
      "rest.port": 7654,
      "rest.headerLimit": 16384,
      "rest.bodyLimit": 30e6,
      "rest.stacktraces": true,

      "chain.blsVerifyAllMultiThread": true,
      "chain.blsVerifyAllMainThread": true,
      "chain.disableBlsBatchVerify": true,
      "chain.persistProducedBlocks": true,
      "chain.persistProducedPayloadEnvelopes": true,
      "chain.persistInvalidSszObjects": true,
      "chain.proposerBoost": false,
      "chain.proposerBoostReorg": false,
      "chain.dedupePayloads": false,
      "chain.disableImportExecutionFcU": false,
      "chain.preaggregateSlotDistance": 1,
      "chain.singleAttestationIgnoreProposalDuty": true,
      "chain.attDataCacheSlotDistance": 2,
      "chain.computeUnrealized": true,
      suggestedFeeRecipient: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "chain.maxSkipSlots": 100,
      "chain.disableProposerSlashings": true,
      "chain.archiveStateEpochFrequency": 1024,
      "chain.minSameMessageSignatureSetsToBatch": 32,
      "chain.maxShufflingCacheEpochs": 100,
      "chain.archiveDataEpochs": 10000,
      "chain.nHistoricalStatesFileDataStore": true,
      "chain.maxBlockStates": 100,
      "chain.maxCPStateEpochsInMemory": 100,
      "chain.maxCPStateEpochsOnDisk": 1000,
      "chain.archiveMode": ArchiveMode.Frequency,
      emitPayloadAttributes: false,
      graffitiAppend: false,

      "execution.urls": ["http://localhost:8551"],
      "execution.timeout": 12000,
      "execution.retryDelay": 2000,
      "execution.retries": 1,

      builder: false,
      "builder.url": "http://localhost:8661",
      "builder.timeout": 12000,
      "builder.bidDeadline": 500,
      "builder.faultInspectionWindow": 32,
      "builder.allowedFaults": 8,

      metrics: true,
      "metrics.port": 8765,
      "metrics.address": "0.0.0.0",

      "monitoring.endpoint": "https://beaconcha.in/api/v1/client/metrics?apikey=secretKey&machine=machine1",
      "monitoring.interval": 60000,
      "monitoring.initialDelay": 30000,
      "monitoring.requestTimeout": 10000,
      "monitoring.collectSystemStats": true,

      discv5: true,
      listenAddress: "127.0.0.1",
      port: 9001,
      discoveryPort: 9002,
      quicPort: 9003,
      bootnodes: [
        "enr:-KG4QOtcP9X1FbIMOe17QNMKqDxCpm14jcX5tiOE4_TyMrFqbmhPZHK_ZPG2Gxb1GE2xdtodOfx9-cgvNtxnRyHEmC0ghGV0aDKQ9aX9QgAAAAD__________4JpZIJ2NIJpcIQDE8KdiXNlY3AyNTZrMaEDhpehBDbZjM_L9ek699Y7vhUJ-eAdMyQW_Fil522Y0fODdGNwgiMog3VkcIIjKA",
      ],
      targetPeers: 25,
      subscribeAllSubnets: true,
      slotsToSubscribeBeforeAggregatorDuty: 1,
      slotsToSubscribeBeforeProposalDuty: 4,
      disablePeerScoring: true,
      mdns: false,
      "network.maxPeers": 30,
      "network.connectToDiscv5Bootnodes": true,
      "network.discv5FirstQueryDelayMs": 1000,
      "network.dontSendGossipAttestationsToForkchoice": true,
      "network.allowPublishToZeroPeers": true,
      "network.gossipsubD": 4,
      "network.gossipsubDLow": 2,
      "network.gossipsubDHigh": 6,
      "network.gossipsubAwaitHandler": true,
      "network.rateLimitMultiplier": 1,
      "network.maxGossipTopicConcurrency": 64,
      "network.useWorker": true,
      "network.maxYoungGenerationSizeMb": 152,
      "network.targetGroupPeers": 12,
      directPeers: ["/ip4/192.168.1.1/tcp/9000/p2p/16Uiu2HAkuWPWqF4W3aw9oo5Yw79v5muzBaaGTGKMmuqjPfEyfkwu"],

      "sync.isSingleNode": true,
      "sync.disableProcessAsChainSegment": true,
      "sync.disableRangeSync": false,
    } as BeaconNodeArgs;

    const expectedOptions: RecursivePartial<IBeaconNodeOptions> = {
      api: {
        maxGindicesInProof: 1000,
        disableBidValidation: true,
        rest: {
          api: [],
          cors: "*",
          enabled: true,
          address: "127.0.0.1",
          port: 7654,
          headerLimit: 16384,
          bodyLimit: 30e6,
          stacktraces: true,
        },
      },
      chain: {
        blsVerifyAllMultiThread: true,
        blsVerifyAllMainThread: true,
        disableBlsBatchVerify: true,
        persistProducedBlocks: true,
        persistProducedPayloadEnvelopes: true,
        persistInvalidSszObjects: true,
        proposerBoost: false,
        proposerBoostReorg: false,
        dedupePayloads: false,
        disableImportExecutionFcU: false,
        preaggregateSlotDistance: 1,
        singleAttestationIgnoreProposalDuty: true,
        attDataCacheSlotDistance: 2,
        computeUnrealized: true,
        suggestedFeeRecipient: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        maxSkipSlots: 100,
        disableProposerSlashings: true,
        archiveStateEpochFrequency: 1024,
        emitPayloadAttributes: false,
        minSameMessageSignatureSetsToBatch: 32,
        maxShufflingCacheEpochs: 100,
        archiveDataEpochs: 10000,
        archiveMode: ArchiveMode.Frequency,
        graffitiAppend: false,
        nHistoricalStatesFileDataStore: true,
        nativeStateTransition: true,
        maxBlockStates: 100,
        maxCPStateEpochsInMemory: 100,
        maxCPStateEpochsOnDisk: 1000,
        faultInspectionWindow: 32,
        allowedFaults: 8,
        pruneHistory: true,
      },
      executionEngine: {
        urls: ["http://localhost:8551"],
        retries: 1,
        retryDelay: 2000,
        timeout: 12000,
      },
      executionBuilder: {
        enabled: false,
        url: "http://localhost:8661",
        timeout: 12000,
        bidDeadline: 500,
        faultInspectionWindow: 32,
        allowedFaults: 8,
      },
      metrics: {
        enabled: true,
        port: 8765,
        address: "0.0.0.0",
      },
      monitoring: {
        endpoint: "https://beaconcha.in/api/v1/client/metrics?apikey=secretKey&machine=machine1",
        interval: 60000,
        initialDelay: 30000,
        requestTimeout: 10000,
        collectSystemStats: true,
      },
      network: {
        backend: "libp2p",
        discv5: {
          config: {},
          bindAddrs: {
            ip4: "/ip4/127.0.0.1/udp/9002",
          },
          bootEnrs: [
            "enr:-KG4QOtcP9X1FbIMOe17QNMKqDxCpm14jcX5tiOE4_TyMrFqbmhPZHK_ZPG2Gxb1GE2xdtodOfx9-cgvNtxnRyHEmC0ghGV0aDKQ9aX9QgAAAAD__________4JpZIJ2NIJpcIQDE8KdiXNlY3AyNTZrMaEDhpehBDbZjM_L9ek699Y7vhUJ-eAdMyQW_Fil522Y0fODdGNwgiMog3VkcIIjKA",
          ],
        },
        maxPeers: 30,
        targetPeers: 25,
        localMultiaddrs: ["/ip4/127.0.0.1/udp/9003/quic-v1", "/ip4/127.0.0.1/tcp/9001"],
        subscribeAllSubnets: true,
        slotsToSubscribeBeforeAggregatorDuty: 1,
        slotsToSubscribeBeforeProposalDuty: 4,
        disablePeerScoring: true,
        connectToDiscv5Bootnodes: true,
        discv5FirstQueryDelayMs: 1000,
        dontSendGossipAttestationsToForkchoice: true,
        allowPublishToZeroPeers: true,
        gossipsubD: 4,
        gossipsubDLow: 2,
        gossipsubDHigh: 6,
        gossipsubAwaitHandler: true,
        mdns: false,
        quic: true,
        rateLimitMultiplier: 1,
        maxGossipTopicConcurrency: 64,
        useWorker: true,
        maxYoungGenerationSizeMb: 152,
        targetGroupPeers: 12,
        tcp: true,
        directPeers: ["/ip4/192.168.1.1/tcp/9000/p2p/16Uiu2HAkuWPWqF4W3aw9oo5Yw79v5muzBaaGTGKMmuqjPfEyfkwu"],
      },
      sync: {
        isSingleNode: true,
        slotImportTolerance: 32,
        disableProcessAsChainSegment: true,
        disableRangeSync: false,
      },
    };

    const options = parseBeaconNodeArgs(beaconNodeArgsPartial);
    expect(options).toEqual(expectedOptions);
  });

  it("should prune history by default unless serving historical state", () => {
    expect(parseBeaconNodeArgs({} as BeaconNodeArgs).chain?.pruneHistory).toBe(true);
    expect(parseBeaconNodeArgs({serveHistoricalState: true} as BeaconNodeArgs).chain?.pruneHistory).toBe(false);
    expect(
      parseBeaconNodeArgs({serveHistoricalState: true, "chain.pruneHistory": true} as BeaconNodeArgs).chain
        ?.pruneHistory
    ).toBe(true);
    expect(parseBeaconNodeArgs({"chain.pruneHistory": false} as BeaconNodeArgs).chain?.pruneHistory).toBe(false);
  });
});

describe("options / network / tcp and quic flags", () => {
  it.each([
    [{"network.gossipsubD": 9}, "gossipsubD=8"],
    [{"network.gossipsubDLow": 7}, "gossipsubDLow=6"],
    [{"network.gossipsubDHigh": 13}, "gossipsubDHigh=12"],
    [{"network.rateLimitMultiplier": 2}, "rateLimitMultiplier=1"],
    [{disablePeerScoring: true}, "disablePeerScoring=false"],
    [{mdns: true}, "mdns=false"],
    [{"network.connectToDiscv5Bootnodes": true}, "connectToDiscv5Bootnodes=false"],
    [{"network.gossipsubAwaitHandler": true}, "gossipsubAwaitHandler=false"],
    [{"network.discv5FirstQueryDelayMs": 0}, "omit discv5FirstQueryDelayMs"],
    [{"network.maxPeers": 257}, "maxPeers=257"],
    [{"network.maxPeers": 200, targetPeers: 200}, "targetPeers=200"],
  ] satisfies [NetworkArgs, string][])("names unsupported native settings %j", (args, message) => {
    expect(() => parseNetworkArgs({"network.backend": "native", tcp: false, ...args})).toThrow(message);
    expect(() => parseNetworkArgs(args)).not.toThrow();
  });

  it.each([true, false])("accepts native networking independently of useWorker=%s", (useWorker) => {
    expect(parseNetworkArgs({"network.backend": "native", tcp: false, "network.useWorker": useWorker})).toMatchObject({
      backend: "native",
      useWorker,
    });
  });

  it("keeps stock default and selects native explicitly", () => {
    expect(parseNetworkArgs({}).backend).toBe("libp2p");
    expect(parseNetworkArgs({"network.backend": "native", tcp: false, listenAddress: "127.0.0.1"})).toMatchObject({
      backend: "native",
      localMultiaddrs: ["/ip4/127.0.0.1/udp/9001/quic-v1"],
    });
  });
  it.each([
    {"network.backend": "native", listenAddress: "127.0.0.1"},
    {"network.backend": "native", tcp: false, quic: false},
  ] satisfies NetworkArgs[])("rejects unsupported native listeners %o", (args) => {
    expect(() => parseNetworkArgs(args)).toThrow("native backend requires");
  });
  it("accepts native dual-stack listeners with independent ports", () => {
    const result = parseNetworkArgs({
      "network.backend": "native",
      tcp: false,
      listenAddress: "0.0.0.0",
      listenAddress6: "::",
      discoveryPort: 9000,
      quicPort: 9001,
      discoveryPort6: 19000,
      quicPort6: 19001,
    });
    expect(result.localMultiaddrs).toEqual(["/ip4/0.0.0.0/udp/9001/quic-v1", "/ip6/::/udp/19001/quic-v1"]);
    expect(result.discv5).toMatchObject({bindAddrs: {ip4: "/ip4/0.0.0.0/udp/9000", ip6: "/ip6/::/udp/19000"}});
    expect(() => parseNetworkArgs({"network.backend": "native", tcp: false})).not.toThrow();
  });
  it("should include both tcp and quic multiaddrs by default", () => {
    const result = parseNetworkArgs({listenAddress: "0.0.0.0", port: 9000} as NetworkArgs);
    expect(result.localMultiaddrs).toContain("/ip4/0.0.0.0/tcp/9000");
    expect(result.localMultiaddrs).toContain("/ip4/0.0.0.0/udp/9001/quic-v1");
  });

  it("should include both tcp and quic multiaddrs when quic is explicitly true", () => {
    const result = parseNetworkArgs({listenAddress: "0.0.0.0", port: 9000, quic: true} as NetworkArgs);
    expect(result.localMultiaddrs).toContain("/ip4/0.0.0.0/tcp/9000");
    expect(result.localMultiaddrs).toContain("/ip4/0.0.0.0/udp/9001/quic-v1");
  });

  it("should exclude tcp multiaddrs when tcp is false", () => {
    const result = parseNetworkArgs({listenAddress: "0.0.0.0", port: 9000, tcp: false, quic: true} as NetworkArgs);
    const tcpAddrs = result.localMultiaddrs.filter((mu) => mu.includes("/tcp/"));
    expect(tcpAddrs).toHaveLength(0);
    expect(result.localMultiaddrs).toContain("/ip4/0.0.0.0/udp/9001/quic-v1");
    expect(result.tcp).toBe(false);
  });

  it("should exclude quic multiaddrs when quic is false", () => {
    const result = parseNetworkArgs({listenAddress: "0.0.0.0", port: 9000, quic: false} as NetworkArgs);
    const quicAddrs = result.localMultiaddrs.filter((mu) => mu.includes("/quic"));
    expect(quicAddrs).toHaveLength(0);
    expect(result.localMultiaddrs).toContain("/ip4/0.0.0.0/tcp/9000");
    expect(result.quic).toBe(false);
  });

  it("should not validate derived quicPort when quic is false", () => {
    const result = parseNetworkArgs({listenAddress: "0.0.0.0", port: 65535, quic: false} as NetworkArgs);
    expect(result.localMultiaddrs).toContain("/ip4/0.0.0.0/tcp/65535");
    expect(result.localMultiaddrs).not.toContain("/ip4/0.0.0.0/udp/65536/quic-v1");
  });

  it("should not validate explicit quicPort when quic is false", () => {
    const result = parseNetworkArgs({
      listenAddress: "0.0.0.0",
      port: 9000,
      quic: false,
      quicPort: 65536,
    } as NetworkArgs);
    expect(result.quic).toBe(false);
  });

  it("should exclude ipv6 tcp multiaddrs when tcp is false", () => {
    const result = parseNetworkArgs({
      listenAddress: "0.0.0.0",
      listenAddress6: "::",
      port: 9000,
      tcp: false,
      quic: true,
    } as NetworkArgs);
    const tcpAddrs = result.localMultiaddrs.filter((mu) => mu.includes("/tcp/"));
    expect(tcpAddrs).toHaveLength(0);
    // quic for both ipv4 and ipv6 should still be present
    const quicAddrs = result.localMultiaddrs.filter((mu) => mu.includes("/quic"));
    expect(quicAddrs).toHaveLength(2);
  });

  it("should pass tcp through to network options", () => {
    const result = parseNetworkArgs({listenAddress: "0.0.0.0", port: 9000, tcp: false, quic: true} as NetworkArgs);
    expect(result.tcp).toBe(false);
  });

  it("should throw when both TCP and QUIC are disabled", () => {
    expect(() =>
      parseNetworkArgs({listenAddress: "0.0.0.0", port: 9000, tcp: false, quic: false} as NetworkArgs)
    ).toThrow("Cannot disable both TCP and QUIC transports");
  });

  it("should throw when discoveryPort and quicPort collide", () => {
    expect(() =>
      parseNetworkArgs({
        listenAddress: "0.0.0.0",
        port: 9000,
        discoveryPort: 9001,
        quicPort: 9001,
        quic: true,
      } as NetworkArgs)
    ).toThrow(/discoveryPort and quicPort must not collide/);
  });

  it("should not throw on port collision when quic is false", () => {
    const result = parseNetworkArgs({
      listenAddress: "0.0.0.0",
      port: 9000,
      discoveryPort: 9001,
      quicPort: 9001,
      quic: false,
    } as NetworkArgs);
    expect(result.quic).toBe(false);
  });

  it("should throw when discoveryPort6 and quicPort6 collide", () => {
    expect(() =>
      parseNetworkArgs({
        listenAddress6: "::",
        port6: 9000,
        discoveryPort6: 9001,
        quicPort6: 9001,
        quic: true,
      } as NetworkArgs)
    ).toThrow(/discoveryPort6 and quicPort6 must not collide/);
  });
});

describe("options / network / listen address defaults", () => {
  it("should bind IPv4 and IPv6 by default when the host has a global IPv6 address", () => {
    const result = parseListenArgs({} as NetworkArgs, true);
    expect(result.listenAddress).toBe("0.0.0.0");
    expect(result.listenAddress6).toBe("::");
    expect(result.port6).toBe(9000);
  });

  it("should bind IPv4 only by default when the host has no global IPv6 address", () => {
    const result = parseListenArgs({} as NetworkArgs, false);
    expect(result.listenAddress).toBe("0.0.0.0");
    expect(result.listenAddress6).toBeUndefined();
    expect(result.port6).toBeUndefined();
    expect(result.discoveryPort6).toBeUndefined();
  });

  it("should bind IPv6 when listenAddress6 is set explicitly without a global IPv6 address", () => {
    const result = parseListenArgs({listenAddress6: "::"} as NetworkArgs, false);
    expect(result.listenAddress6).toBe("::");
    expect(result.listenAddress).toBeUndefined();
  });

  it("should not bind IPv6 when listenAddress is set explicitly", () => {
    const result = parseListenArgs({listenAddress: "0.0.0.0"} as NetworkArgs, true);
    expect(result.listenAddress6).toBeUndefined();
  });
});

describe("options / network / hasGlobalIPv6Address", () => {
  const iface = (address: string, family: "IPv4" | "IPv6", internal = false): os.NetworkInterfaceInfo =>
    ({address, family, internal, netmask: "", mac: "", cidr: null, scopeid: 0}) as os.NetworkInterfaceInfo;

  it("should be false with only loopback, link-local and unique local IPv6 addresses", () => {
    const interfaces = {
      lo: [iface("127.0.0.1", "IPv4", true), iface("::1", "IPv6", true)],
      eth0: [iface("172.18.0.3", "IPv4"), iface("fe80::42:acff:fe12:3", "IPv6"), iface("fd00::3", "IPv6")],
    };
    expect(hasGlobalIPv6Address(interfaces)).toBe(false);
  });

  it("should be false with no IPv6 address", () => {
    expect(hasGlobalIPv6Address({eth0: [iface("172.18.0.3", "IPv4")]})).toBe(false);
  });

  it("should be false with only special-purpose addresses", () => {
    const interfaces = {
      eth0: [
        iface("2001:db8::1", "IPv6"),
        iface("3fff::1", "IPv6"),
        iface("2001:2::1", "IPv6"),
        iface("2001::1", "IPv6"),
        iface("2001:0:1234::1", "IPv6"),
        iface("2002:c000:201::1", "IPv6"),
        iface("fec0::1", "IPv6"),
        iface("::ffff:10.0.0.1", "IPv6"),
        iface("100::1", "IPv6"),
        iface("64:ff9b::a00:1", "IPv6"),
      ],
    };
    expect(hasGlobalIPv6Address(interfaces)).toBe(false);
  });

  it("should be true with a global unicast IPv6 address", () => {
    const interfaces = {
      eth0: [iface("172.18.0.3", "IPv4"), iface("fe80::1", "IPv6"), iface("2a01:4ff:f4:3c4a::1", "IPv6")],
    };
    expect(hasGlobalIPv6Address(interfaces)).toBe(true);
    expect(hasGlobalIPv6Address({eth0: [iface("2003::1", "IPv6")]})).toBe(true);
  });
});

it("passes Xray options through the CLI", () => {
  expect(parseNetworkArgs({"network.xrayAddress": "/tmp/xray.sock", "network.xrayWaitForAttach": true})).toMatchObject({
    xrayAddress: "/tmp/xray.sock",
    xrayWaitForAttach: true,
  });
});

it("keeps SEACAST off unless the uplink is given", () => {
  expect(parseNetworkArgs({}).native?.seacast).toBeUndefined();
  expect(parseNetworkArgs({"network.native.seacastUplinkBps": 50e6}).native?.seacast).toEqual({uplinkBps: 50e6});
  expect(
    parseNetworkArgs({
      "network.native.seacastUplinkBps": 50e6,
      "network.native.seacastDevnetFirstSeenDomain": true,
    }).native?.seacast
  ).toEqual({uplinkBps: 50e6, devnetFirstSeenDomain: true});
  expect(() => parseNetworkArgs({"network.native.seacastDevnetFirstSeenDomain": true})).toThrow(
    "requires network.native.seacastUplinkBps"
  );
});

it("passes native transport knobs through the CLI", () => {
  expect(
    parseNetworkArgs({
      "network.native.traceGossip": true,
      "network.native.receiveBudgetBytes": 1024 ** 3,
      "network.native.initialCongestionWindowPackets": 32,
      "network.native.receiveDatagramsPerTurn": 128,
    }).native
  ).toEqual({
    traceGossip: true,
    receiveBudgetBytes: 1024 ** 3,
    initialCongestionWindowPackets: 32,
    receiveDatagramsPerTurn: 128,
  });
});
