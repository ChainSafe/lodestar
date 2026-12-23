import {generateKeyPair} from "@libp2p/crypto/keys";
import {PeerId} from "@libp2p/interface";
import {peerIdFromPrivateKey} from "@libp2p/peer-id";
import {describe, expect, it} from "vitest";
import {BitArray} from "@chainsafe/ssz";
import {config} from "@lodestar/config/default";
import {ATTESTATION_SUBNET_COUNT, SLOTS_PER_EPOCH} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {
  ExcessPeerDisconnectReason,
  PrioritizePeersOpts,
  RequestedSubnetWithPeerCount,
  prioritizePeers,
  sortPeersToPrune,
} from "../../../../src/network/peers/utils/prioritizePeers.js";
import {linspace} from "../../../../src/util/numpy.js";
import {getAttnets, getSyncnets} from "../../../utils/network.js";

type Result = ReturnType<typeof prioritizePeers>;

describe("network / peers / priorization", async () => {
  const peers: PeerId[] = [];
  for (let i = 0; i < 8; i++) {
    const pk = await generateKeyPair("secp256k1");
    const peer = peerIdFromPrivateKey(pk);
    peer.toString = () => `peer-${i}`;
    peers.push(peer);
  }
  const none = BitArray.fromBitLen(ATTESTATION_SUBNET_COUNT);
  const status = ssz.phase0.Status.defaultValue();
  const defaultOpts: PrioritizePeersOpts = {
    targetPeers: 1,
    maxPeers: 1,
    targetGroupPeers: 1,
    targetSubnetPeers: 1,
    status,
    starved: false,
    starvationPruneRatio: 0.05,
    starvationThresholdSlots: SLOTS_PER_EPOCH * 2,
  };

  const testCases: {
    id: string;
    connectedPeers: Parameters<typeof prioritizePeers>[0];
    activeAttnets: number[];
    activeSyncnets: number[];
    samplingGroups?: number[];
    opts: PrioritizePeersOpts;
    expectedResult: Result;
  }[] = [
    {
      id: "Request a subnet query when no peers are connected to it",
      connectedPeers: [],
      activeAttnets: [3],
      activeSyncnets: [],
      opts: defaultOpts,
      expectedResult: {
        peersToDisconnect: new Map(),
        peersToConnect: 1,
        attnetQueries: [{subnet: 3, maxPeersToDiscover: 1, toSlot: 0}],
        syncnetQueries: [],
        custodyGroupQueries: new Map(),
      },
    },
    {
      id: "Don't request a subnet query when enough peers are connected to it",
      connectedPeers: [
        {
          id: peers[0],
          direction: null,
          syncnets: none,
          attnets: getAttnets([3]),
          samplingGroups: null,
          score: 0,
          status,
        },
      ],
      activeAttnets: [3],
      activeSyncnets: [],
      opts: defaultOpts,
      expectedResult: {
        peersToDisconnect: new Map(),
        peersToConnect: 0,
        attnetQueries: [],
        syncnetQueries: [],
        custodyGroupQueries: new Map(),
      },
    },
    {
      id: "Disconnect low score peers without duty",
      connectedPeers: [
        {
          id: peers[0],
          direction: null,
          syncnets: none,
          attnets: getAttnets([3]),
          samplingGroups: null,
          score: 0,
          status,
        },
        {
          id: peers[1],
          direction: null,
          syncnets: none,
          attnets: getAttnets([5]),
          samplingGroups: null,
          score: -5,
          status,
        },
        {
          id: peers[2],
          direction: null,
          syncnets: none,
          attnets: getAttnets([5]),
          samplingGroups: null,
          score: -10,
          status,
        },
        {
          id: peers[3],
          direction: null,
          syncnets: none,
          attnets: getAttnets([5, 6, 7]),
          samplingGroups: null,
          score: -19,
          status,
        },
      ],
      activeAttnets: [3],
      activeSyncnets: [],
      opts: defaultOpts,
      expectedResult: {
        // Peers sorted by score, excluding with future duties
        peersToDisconnect: new Map<ExcessPeerDisconnectReason, PeerId[]>([
          // peer3 should be the last since it has most subnets
          [ExcessPeerDisconnectReason.LOW_SCORE, [peers[2], peers[1], peers[3]]],
        ]),
        peersToConnect: 0,
        attnetQueries: [],
        syncnetQueries: [],
        custodyGroupQueries: new Map(),
      },
    },
    {
      id: "Disconnect no long-lived-subnet peers without duty",
      connectedPeers: [
        {
          id: peers[0],
          direction: null,
          syncnets: none,
          attnets: getAttnets([3]),
          samplingGroups: null,
          score: 0,
          status,
        },
        {id: peers[1], direction: null, syncnets: none, attnets: none, samplingGroups: null, score: -0.1, status},
        {id: peers[2], direction: null, syncnets: none, attnets: none, samplingGroups: null, score: -0.2, status},
        {id: peers[3], direction: null, syncnets: none, attnets: none, samplingGroups: null, score: -0.3, status},
      ],
      activeAttnets: [3],
      activeSyncnets: [],
      opts: defaultOpts,
      expectedResult: {
        // Peers sorted by score, excluding with future duties
        peersToDisconnect: new Map<ExcessPeerDisconnectReason, PeerId[]>([
          [ExcessPeerDisconnectReason.NO_LONG_LIVED_SUBNET, [peers[3], peers[2], peers[1]]],
        ]),
        peersToConnect: 0,
        attnetQueries: [],
        syncnetQueries: [],
        custodyGroupQueries: new Map(),
      },
    },
    {
      id: "Disconnect no-duty peers that's too grouped in a subnet",
      connectedPeers: [
        // should not drop this peer or duty peers drop below min value
        {
          id: peers[0],
          direction: null,
          syncnets: none,
          attnets: getAttnets([1, 3]),
          samplingGroups: null,
          score: 0,
          status,
        },
        // below peers are too grouped into subnet 1
        {
          id: peers[1],
          direction: null,
          syncnets: none,
          attnets: getAttnets([1, 4, 6]),
          samplingGroups: null,
          score: 0,
          status,
        },
        {
          id: peers[2],
          direction: null,
          syncnets: none,
          attnets: getAttnets([1, 4]),
          samplingGroups: null,
          score: 0,
          status,
        },
        {
          id: peers[3],
          direction: null,
          syncnets: none,
          attnets: getAttnets([1]),
          samplingGroups: null,
          score: 0,
          status,
        },
        // should not remove this peer due or syncnet peers would drop below min value
        {
          id: peers[4],
          direction: null,
          syncnets: getSyncnets([2, 3]),
          attnets: getAttnets([1]),
          samplingGroups: null,
          score: 0,
          status,
        },
      ],
      activeAttnets: [3],
      activeSyncnets: [2],
      opts: {...defaultOpts, targetPeers: 2, maxPeers: 2},
      expectedResult: {
        // Peers sorted by long lived subnets
        peersToDisconnect: new Map<ExcessPeerDisconnectReason, PeerId[]>([
          [ExcessPeerDisconnectReason.TOO_GROUPED_SUBNET, [peers[3], peers[2], peers[1]]],
        ]),
        peersToConnect: 0,
        attnetQueries: [],
        syncnetQueries: [],
        custodyGroupQueries: new Map(),
      },
    },
    {
      id: "Disconnect no-duty peers that's too grouped in a subnet - ignore maxPeersSubnet",
      connectedPeers: [
        // should not drop this peer or duty peers drop below min value
        {
          id: peers[0],
          direction: null,
          syncnets: none,
          attnets: getAttnets([1, 3]),
          samplingGroups: null,
          score: 0,
          status,
        },
        // below peers are too grouped into subnet 1
        // but cannot remove them due to syncnet requirement
        {
          id: peers[1],
          direction: null,
          syncnets: getSyncnets([2]),
          attnets: getAttnets([1, 4, 6]),
          samplingGroups: null,
          score: 0,
          status,
        },
        {
          id: peers[2],
          direction: null,
          syncnets: getSyncnets([2]),
          attnets: getAttnets([1, 4]),
          samplingGroups: null,
          score: 0,
          status,
        },
        // biggest maxPeerSubnet is 1 (3 peers) but cannot remove all of them
        // 2nd biggest maxPeerSubnet is 7, should remove peers from that subnet
        {
          id: peers[3],
          direction: null,
          syncnets: none,
          attnets: getAttnets([7]),
          samplingGroups: null,
          score: 0,
          status,
        },
        // peer 4 has more long lived subnets than peer 3, should not remove it
        {
          id: peers[4],
          direction: null,
          syncnets: none,
          attnets: getAttnets([7, 8]),
          samplingGroups: null,
          score: 0,
          status,
        },
      ],
      activeAttnets: [3],
      activeSyncnets: [2],
      opts: {...defaultOpts, targetPeers: 4, maxPeers: 4},
      expectedResult: {
        // Peers sorted by long lived subnets
        peersToDisconnect: new Map<ExcessPeerDisconnectReason, PeerId[]>([
          [ExcessPeerDisconnectReason.TOO_GROUPED_SUBNET, [peers[3]]],
        ]),
        peersToConnect: 0,
        attnetQueries: [],
        syncnetQueries: [],
        custodyGroupQueries: new Map(),
      },
    },
    {
      id: "Ensure to prune to target peers",
      connectedPeers: [
        {
          id: peers[0],
          direction: null,
          syncnets: none,
          attnets: getAttnets([1, 2, 3]),
          samplingGroups: null,
          score: 0,
          status,
        },
        {
          id: peers[1],
          direction: null,
          syncnets: none,
          attnets: getAttnets([1, 2]),
          samplingGroups: null,
          score: -1.9,
          status,
        },
        {
          id: peers[2],
          direction: null,
          syncnets: none,
          attnets: getAttnets([3, 4]),
          samplingGroups: null,
          score: -1.8,
          status,
        },
        {
          id: peers[3],
          direction: null,
          syncnets: none,
          attnets: getAttnets([4]),
          samplingGroups: null,
          score: -1,
          status,
        },
        {
          id: peers[4],
          direction: null,
          syncnets: none,
          attnets: getAttnets([5]),
          samplingGroups: null,
          score: -1.5,
          status,
        },
      ],
      activeAttnets: [1, 2, 3],
      activeSyncnets: [],
      opts: {...defaultOpts, targetSubnetPeers: 2},
      expectedResult: {
        peersToDisconnect: new Map<ExcessPeerDisconnectReason, PeerId[]>([
          // the order is based on sortPeers() logic
          [ExcessPeerDisconnectReason.FIND_BETTER_PEERS, [peers[4], peers[3], peers[2], peers[1]]],
        ]),
        peersToConnect: 0,
        attnetQueries: [],
        syncnetQueries: [],
        custodyGroupQueries: new Map(),
      },
    },
    {
      id: "Keep at least 10% of outbound peers",
      connectedPeers: [
        // Peers with a least one attnet, distributed such that 1 peer / subnet.
        // Target to disconnect 4 of them, while keeping 25% outbound = 2.
        // So should disconnect 4 peers with worse score while keeping 2 outbound with best score.
        {
          id: peers[0],
          direction: "inbound",
          syncnets: none,
          attnets: getAttnets([0]),
          samplingGroups: null,
          score: 0,
          status,
        },
        {
          id: peers[1],
          direction: "inbound",
          syncnets: none,
          attnets: getAttnets([1]),
          samplingGroups: null,
          score: -10,
          status,
        },
        {
          id: peers[2],
          direction: "inbound",
          syncnets: none,
          attnets: getAttnets([2]),
          samplingGroups: null,
          score: -20,
          status,
        },
        {
          id: peers[3],
          direction: "inbound",
          syncnets: none,
          attnets: getAttnets([3]),
          samplingGroups: null,
          score: -30,
          status,
        },
        {
          id: peers[4],
          direction: "outbound",
          syncnets: none,
          attnets: getAttnets([4]),
          samplingGroups: null,
          score: -40,
          status,
        },
        {
          id: peers[5],
          direction: "outbound",
          syncnets: none,
          attnets: getAttnets([5]),
          samplingGroups: null,
          score: -50,
          status,
        },
        {
          id: peers[6],
          direction: "outbound",
          syncnets: none,
          attnets: getAttnets([6]),
          samplingGroups: null,
          score: -60,
          status,
        },
        {
          id: peers[7],
          direction: "outbound",
          syncnets: none,
          attnets: getAttnets([7]),
          samplingGroups: null,
          score: -70,
          status,
        },
      ],
      activeAttnets: [],
      activeSyncnets: [],
      opts: {...defaultOpts, targetPeers: 4, maxPeers: 4, outboundPeersRatio: 2 / 8},
      expectedResult: {
        // Peers sorted by score, excluding with future duties
        peersToDisconnect: new Map<ExcessPeerDisconnectReason, PeerId[]>([
          // Worse outbound [7,6] + next worse peers (inbound) [3,2]
          [ExcessPeerDisconnectReason.LOW_SCORE, [peers[7], peers[6], peers[3], peers[2]]],
        ]),
        peersToConnect: 0,
        attnetQueries: [],
        syncnetQueries: [],
        custodyGroupQueries: new Map(),
      },
    },
    {
      id: "Complete example: Disconnect peers and request a subnet query",
      connectedPeers: [
        {
          id: peers[0],
          direction: null,
          syncnets: none,
          attnets: getAttnets([0, 1, 2]),
          samplingGroups: null,
          score: 0,
          status,
        },
        {
          id: peers[1],
          direction: null,
          syncnets: none,
          attnets: getAttnets([0, 1, 2]),
          samplingGroups: null,
          score: -10,
          status,
        },
        {
          id: peers[2],
          direction: null,
          syncnets: none,
          attnets: getAttnets([0, 1]),
          samplingGroups: null,
          score: 0,
          status,
        },
        {
          id: peers[3],
          direction: null,
          syncnets: none,
          attnets: getAttnets([0]),
          samplingGroups: null,
          score: -10,
          status,
        },
        {
          id: peers[4],
          direction: null,
          syncnets: none,
          attnets: getAttnets([2]),
          samplingGroups: null,
          score: 0,
          status,
        },
        {
          id: peers[5],
          direction: null,
          syncnets: none,
          attnets: getAttnets([0, 2]),
          samplingGroups: null,
          score: -20,
          status,
        },
        {
          id: peers[6],
          direction: null,
          syncnets: none,
          attnets: getAttnets([1, 2, 3]),
          samplingGroups: null,
          score: 0,
          status,
        },
        {
          id: peers[7],
          direction: null,
          syncnets: none,
          attnets: getAttnets([1, 2]),
          samplingGroups: null,
          score: -10,
          status,
        },
      ],
      activeAttnets: [1, 3],
      activeSyncnets: [],
      opts: {...defaultOpts, targetPeers: 6, maxPeers: 6, targetSubnetPeers: 2},
      expectedResult: {
        // Peers sorted by score, excluding with future duties
        peersToDisconnect: new Map<ExcessPeerDisconnectReason, PeerId[]>([
          // peer 3 has better score but fewer long lived subnets
          [ExcessPeerDisconnectReason.LOW_SCORE, [peers[3], peers[5]]],
        ]),
        peersToConnect: 0,
        attnetQueries: [{subnet: 3, maxPeersToDiscover: 1, toSlot: 0}],
        syncnetQueries: [],
        custodyGroupQueries: new Map(),
      },
    },
    {
      id: "Disconnect close to us peers before far ahead peers when starved",
      connectedPeers: [
        // CLOSE_TO_US peers
        {id: peers[0], direction: null, syncnets: none, attnets: none, samplingGroups: null, score: 0, status: null},
        {id: peers[1], direction: null, syncnets: none, attnets: none, samplingGroups: null, score: -1, status: null},
        // FAR_AHEAD peer
        {
          id: peers[2],
          direction: null,
          syncnets: none,
          attnets: none,
          samplingGroups: null,
          score: -2,
          status: {...status, headSlot: defaultOpts.starvationThresholdSlots + 1},
        },
      ],
      activeAttnets: [],
      activeSyncnets: [],
      opts: {
        ...defaultOpts,
        targetPeers: 2,
        starved: true,
        // prune one more peer due to being starved
        starvationPruneRatio: 0.5,
      },
      expectedResult: {
        peersToConnect: 0,
        attnetQueries: [],
        syncnetQueries: [],
        peersToDisconnect: new Map<ExcessPeerDisconnectReason, PeerId[]>([
          // only the two CLOSE_TO_US peers are disconnected; keep FAR_AHEAD peer
          [ExcessPeerDisconnectReason.NO_LONG_LIVED_SUBNET, [peers[1], peers[0]]],
        ]),
        custodyGroupQueries: new Map(),
      },
    },

    // TODO: Add a test case with syncnets priorization

    {
      id: "Request more peers per sampling and non-sampling groups",
      connectedPeers: [
        {
          id: peers[0],
          direction: null,
          syncnets: none,
          attnets: getAttnets([0]),
          samplingGroups: linspace(0, 127),
          score: 0,
          status: null,
        },
        {
          id: peers[1],
          direction: null,
          syncnets: none,
          attnets: getAttnets([1]),
          samplingGroups: linspace(0, 127),
          score: 0,
          status: null,
        },
        {
          id: peers[2],
          direction: null,
          syncnets: none,
          attnets: getAttnets([2]),
          samplingGroups: linspace(0, 127),
          score: 0,
          status: null,
        },
        {
          id: peers[3],
          direction: null,
          syncnets: none,
          attnets: getAttnets([3]),
          // need 1 more peer for column 127
          samplingGroups: linspace(0, 126),
          score: 0,
          status: null,
        },
      ],
      activeAttnets: [],
      activeSyncnets: [],
      samplingGroups: [0, 1, 2, 3, 4, 5, 6, 7],
      opts: {...defaultOpts, targetGroupPeers: 6, maxPeers: 4, targetPeers: 4},
      expectedResult: {
        peersToDisconnect: new Map(),
        peersToConnect: 0,
        attnetQueries: [],
        syncnetQueries: [],
        custodyGroupQueries: new Map([
          [0, 2],
          [1, 2],
          [2, 2],
          [3, 2],
          [4, 2],
          [5, 2],
          [6, 2],
          [7, 2],
          // need 1 more peer for non-sampling column 127
          [127, 1],
        ]),
      },
    },
  ];

  for (const {id, connectedPeers, activeAttnets, activeSyncnets, samplingGroups, opts, expectedResult} of testCases) {
    it(id, () => {
      const result = prioritizePeers(
        connectedPeers,
        toReqSubnet(activeAttnets, connectedPeers, "attnets"),
        toReqSubnet(activeSyncnets, connectedPeers, "syncnets"),
        samplingGroups,
        opts,
        config,
        null
      );
      expect(cleanResult(result)).toEqual(cleanResult(expectedResult));
    });
  }

  it("requests subnet peers at target when advertised peers have no usable subscriptions", () => {
    const connectedPeers = peers.slice(0, 6).map((id) => ({
      id,
      direction: "outbound" as const,
      status,
      attnets: getAttnets([3]),
      syncnets: getSyncnets([1]),
      samplingGroups: null,
      score: 0,
    }));
    const result = prioritizePeers(
      connectedPeers,
      [{subnet: 3, toSlot: 10, peerCount: 0}],
      [{subnet: 1, toSlot: 20, peerCount: 0}],
      undefined,
      {...defaultOpts, targetPeers: 6, maxPeers: 10, targetSubnetPeers: 6},
      config,
      null
    );

    expect(result.attnetQueries).toEqual([{subnet: 3, toSlot: 10, maxPeersToDiscover: 6}]);
    expect(result.syncnetQueries).toEqual([{subnet: 1, toSlot: 20, maxPeersToDiscover: 6}]);
    expect(result.peersToConnect).toBe(0);
    expect(result.peersToDisconnect.size).toBe(0);
  });

  it.each([
    {name: "without long lived subnets", attnets: none},
    {name: "grouped on one subnet", attnets: getAttnets([3])},
  ])("never prunes direct peers $name but counts them towards target peers and sampling groups", ({attnets}) => {
    const connectedPeers = peers.slice(0, 4).map((id, i) => ({
      id,
      direct: i < 2,
      direction: null,
      status,
      attnets,
      syncnets: none,
      samplingGroups: [0],
      score: 0,
    }));
    const result = prioritizePeers(
      connectedPeers,
      [],
      [],
      [0],
      {...defaultOpts, targetPeers: 1, maxPeers: 2, targetGroupPeers: 4},
      config,
      null
    );

    const disconnected = Array.from(result.peersToDisconnect.values()).flat();
    expect(disconnected).toHaveLength(2);
    expect(disconnected).toEqual(expect.arrayContaining([peers[2], peers[3]]));
    expect(result.custodyGroupQueries.has(0)).toBe(false);
  });

  it("uses supplied subscriber coverage without metadata", () => {
    const connectedPeers = peers.slice(0, 6).map((id) => ({
      id,
      direction: null,
      status,
      attnets: null,
      syncnets: null,
      samplingGroups: null,
      score: 0,
    }));
    const result = prioritizePeers(
      connectedPeers,
      [{subnet: 3, toSlot: 10, peerCount: 5}],
      [{subnet: 1, toSlot: 20, peerCount: 6}],
      undefined,
      {...defaultOpts, targetPeers: 6, maxPeers: 10, targetSubnetPeers: 6},
      config,
      null
    );

    expect(result.attnetQueries).toEqual([{subnet: 3, toSlot: 10, maxPeersToDiscover: 1}]);
    expect(result.syncnetQueries).toEqual([]);
  });

  it.each([
    {name: "dials missing outbound peers at target peers", inbound: 4, outbound: 0, maxPeers: 8, peersToConnect: 2},
    {name: "dials missing outbound peers above target peers", inbound: 5, outbound: 0, maxPeers: 8, peersToConnect: 2},
    {name: "dials outbound peers only up to maxPeers", inbound: 4, outbound: 0, maxPeers: 5, peersToConnect: 1},
    {name: "does not dial with enough outbound peers", inbound: 2, outbound: 2, maxPeers: 8, peersToConnect: 0},
    {
      name: "does not dial when at maxPeers with unprunable direct peers",
      inbound: 5,
      outbound: 0,
      direct: 5,
      maxPeers: 5,
      peersToConnect: 0,
    },
    {
      name: "dials only up to peers selected for pruning when at maxPeers",
      inbound: 5,
      outbound: 0,
      direct: 4,
      maxPeers: 5,
      peersToConnect: 1,
    },
    {
      name: "dials only up to free slots when excess direct peers cannot be pruned",
      inbound: 5,
      outbound: 0,
      direct: 5,
      maxPeers: 6,
      peersToConnect: 1,
    },
  ])("$name", ({inbound, outbound, direct = 0, maxPeers, peersToConnect}) => {
    const connectedPeers = peers.slice(0, inbound + outbound).map((id, i) => ({
      id,
      direct: i < direct,
      direction: i < inbound ? ("inbound" as const) : ("outbound" as const),
      status,
      attnets: getAttnets([i]),
      syncnets: none,
      samplingGroups: null,
      score: 0,
    }));
    const result = prioritizePeers(
      connectedPeers,
      [],
      [],
      undefined,
      {...defaultOpts, targetPeers: 4, maxPeers, outboundPeersRatio: 0.5},
      config,
      null
    );

    expect(result.peersToConnect).toBe(peersToConnect);
  });

  it.each([
    {
      name: "as too grouped on a subnet",
      attnets: [[1], [1, 2], [1, 3], [1, 4]],
      activeAttnets: [1],
      reason: ExcessPeerDisconnectReason.TOO_GROUPED_SUBNET,
    },
    {
      name: "to find better peers",
      attnets: [[0], [1], [2], [3]],
      activeAttnets: [0, 1, 2, 3],
      reason: ExcessPeerDisconnectReason.FIND_BETTER_PEERS,
    },
  ])("does not prune outbound peers below the outbound ratio $name", ({attnets, activeAttnets, reason}) => {
    const connectedPeers = attnets.map((subnets, i) => ({
      id: peers[i],
      direction: i === 0 ? ("outbound" as const) : ("inbound" as const),
      status,
      attnets: getAttnets(subnets),
      syncnets: none,
      samplingGroups: null,
      // The outbound peer is the worst peer otherwise
      score: i === 0 ? -1 : 0,
    }));
    const result = prioritizePeers(
      connectedPeers,
      activeAttnets.map((subnet) => ({subnet, toSlot: 0, peerCount: attnets.length})),
      [],
      undefined,
      {...defaultOpts, targetPeers: 3, maxPeers: 3, outboundPeersRatio: 0.25},
      config,
      null
    );

    const disconnected = result.peersToDisconnect.get(reason) ?? [];
    expect(disconnected).toHaveLength(1);
    expect(disconnected).not.toContain(peers[0]);
  });

  function cleanResult(res: Result): Omit<Result, "peersToDisconnect"> & {peersToDisconnect: string[]} {
    const toCleanResult = (peersToDisconnect: Map<string, PeerId[]>): string[] => {
      const result: string[] = [];
      for (const [reason, peers] of peersToDisconnect) {
        if (peers.length > 0) {
          result.push(reason);
        }
        result.push(...peers.map((peer) => peer.toString()));
      }
      return result;
    };
    return {
      ...res,
      peersToDisconnect: toCleanResult(res.peersToDisconnect),
    };
  }

  function toReqSubnet(
    subnets: number[],
    connectedPeers: Parameters<typeof prioritizePeers>[0],
    type: "attnets" | "syncnets"
  ): RequestedSubnetWithPeerCount[] {
    return subnets.map((subnet) => ({
      subnet,
      toSlot: 0,
      peerCount: connectedPeers.filter((peer) => peer[type]?.get(subnet)).length,
    }));
  }
});

describe("sortPeersToPrune", async () => {
  const peers: PeerId[] = [];
  for (let i = 0; i < 8; i++) {
    const pk = await generateKeyPair("secp256k1");
    const peer = peerIdFromPrivateKey(pk);
    peer.toString = () => `peer-${i}`;
    peers.push(peer);
  }
  const none = BitArray.fromBitLen(ATTESTATION_SUBNET_COUNT);

  it("should sort peers by dutied subnets then long lived subnets then score", () => {
    const connectedPeers = [
      {
        id: peers[3],
        direction: null,
        syncnets: none,
        attnets: getAttnets([0, 4]),
        score: -1,
        samplingGroups: [],
        statusScore: -1,
      },
      {
        id: peers[2],
        direction: null,
        syncnets: none,
        attnets: getAttnets([2, 3, 5]),
        score: 0,
        samplingGroups: [],
        statusScore: -1,
      },
      {
        id: peers[1],
        direction: null,
        syncnets: none,
        attnets: getAttnets([3, 5]),
        score: -1,
        samplingGroups: [],
        statusScore: -1,
      },
      {
        id: peers[0],
        direction: null,
        syncnets: none,
        attnets: getAttnets([6, 7]),
        score: -1.9,
        samplingGroups: [],
        statusScore: -1,
      },
    ].map((p) => ({
      ...p,
      direct: false,
      attnetsTrueBitIndices: p.attnets?.getTrueBitIndexes() ?? [],
      syncnetsTrueBitIndices: p.syncnets?.getTrueBitIndexes() ?? [],
    }));

    const dutiesByPeer = new Map<(typeof connectedPeers)[0], number>([
      [connectedPeers[0], 2],
      [connectedPeers[1], 0],
      [connectedPeers[2], 0],
      [connectedPeers[3], 0],
    ]);

    expect(sortPeersToPrune(connectedPeers, dutiesByPeer).map((p) => p.id.toString())).toEqual([
      // peer-0 is the worse and has the most chance to prune
      "peer-0",
      // peer-1 is better than peer-0 in terms of score
      "peer-1",
      // peer-2 has the most long lived subnets between 0/1/2
      "peer-2",
      // peer-3 has the most dutied subnets
      "peer-3",
    ]);
  });
});
