import {generateKeyPair} from "@libp2p/crypto/keys";
import {PeerId} from "@libp2p/interface";
import {peerIdFromPrivateKey} from "@libp2p/peer-id";
import {beforeAll, bench, describe} from "@chainsafe/benchmark";
import {config} from "@lodestar/config/default";
import {ATTESTATION_SUBNET_COUNT, SLOTS_PER_EPOCH, SYNC_COMMITTEE_SUBNET_COUNT} from "@lodestar/params";
import {altair, phase0, ssz} from "@lodestar/types";
import {defaultNetworkOptions} from "../../../../../src/network/options.js";
import {RequestedSubnetWithSubscribers, prioritizePeers} from "../../../../../src/network/peers/utils/index.js";
import {getAttnets, getSyncnets} from "../../../../utils/network.js";

describe("prioritizePeers", () => {
  const seedPeers: {id: PeerId; attnets: phase0.AttestationSubnets; syncnets: altair.SyncSubnets; score: number}[] = [];

  beforeAll(async () => {
    for (let i = 0; i < defaultNetworkOptions.maxPeers; i++) {
      const pk = await generateKeyPair("secp256k1");
      const peer = peerIdFromPrivateKey(pk);
      peer.toString = () => `peer-${i}`;
      seedPeers.push({
        id: peer,
        attnets: getAttnets([]),
        syncnets: getSyncnets([]),
        // to be populated later
        score: 0,
      });
    }
  });

  const testCases: {
    lowestScore: number;
    highestScore: number;
    requestedAttnets: {start: number; count: number};
    requestedSyncNets: {start: number; count: number};
    attnetPercentage: number;
    syncnetPercentage: number;
  }[] = [
    {
      lowestScore: -10,
      highestScore: 0,
      requestedAttnets: {start: 0, count: 32},
      requestedSyncNets: {start: 0, count: 2},
      attnetPercentage: 0.1,
      syncnetPercentage: 0,
    },
    {
      lowestScore: 0,
      highestScore: 0,
      requestedAttnets: {start: 0, count: 32},
      requestedSyncNets: {start: 0, count: 2},
      attnetPercentage: 0.25,
      syncnetPercentage: 0.25,
    },
    {
      lowestScore: 0,
      highestScore: 0,
      requestedAttnets: {start: 32, count: 32},
      requestedSyncNets: {start: 0, count: 2},
      attnetPercentage: 0.5,
      syncnetPercentage: 0.5,
    },
    {
      lowestScore: 0,
      highestScore: 0,
      requestedAttnets: {start: 0, count: 64},
      requestedSyncNets: {start: 0, count: 4},
      attnetPercentage: 0.75,
      syncnetPercentage: 0.75,
    },
    {
      lowestScore: 0,
      highestScore: 0,
      requestedAttnets: {start: 0, count: 64},
      requestedSyncNets: {start: 0, count: 4},
      attnetPercentage: 1,
      syncnetPercentage: 1,
    },
  ];

  for (const {
    lowestScore,
    highestScore,
    requestedAttnets,
    requestedSyncNets,
    attnetPercentage,
    syncnetPercentage,
  } of testCases) {
    bench({
      id: `prioritizePeers score ${lowestScore}:${highestScore} att ${requestedAttnets.count}-${attnetPercentage} sync ${requestedSyncNets.count}-${syncnetPercentage}`,
      beforeEach: () => {
        /**
         * Percentage of active attnet per peer starting from 0.
         * The worse prune scenario is when we have too many subnet peers that's too grouped in some subnets
         * No peer with no long-lived subnets
         * No peer with bad score
         **/
        const connectedPeers: Parameters<typeof prioritizePeers>[0] = seedPeers.map((peer, i) => ({
          ...peer,
          direction: null,
          attnets: getAttnets(
            Array.from({length: Math.floor(attnetPercentage * ATTESTATION_SUBNET_COUNT)}, (_, i) => i)
          ),
          syncnets: getSyncnets(
            Array.from({length: Math.floor(syncnetPercentage * SYNC_COMMITTEE_SUBNET_COUNT)}, (_, i) => i)
          ),
          score: lowestScore + ((highestScore - lowestScore) * i) / defaultNetworkOptions.maxPeers,
          samplingGroups: [],
          status: ssz.phase0.Status.defaultValue(),
        }));

        const attnets: RequestedSubnetWithSubscribers[] = [];
        for (let i = 0; i < requestedAttnets.count; i++) {
          const subnet = requestedAttnets.start + i;
          attnets.push({
            subnet,
            toSlot: 1_000_000,
            subscribers: new Set(
              connectedPeers.filter((peer) => peer.attnets?.get(subnet)).map(({id}) => id.toString())
            ),
          });
        }

        const syncnets: RequestedSubnetWithSubscribers[] = [];
        for (let i = 0; i < requestedSyncNets.count; i++) {
          const subnet = requestedSyncNets.start + i;
          syncnets.push({
            subnet,
            toSlot: 1_000_000,
            subscribers: new Set(
              connectedPeers.filter((peer) => peer.syncnets?.get(subnet)).map(({id}) => id.toString())
            ),
          });
        }
        return {connectedPeers, attnets, syncnets, samplingGroups: []};
      },
      fn: ({connectedPeers, attnets, syncnets, samplingGroups}) => {
        prioritizePeers(
          connectedPeers,
          attnets,
          syncnets,
          samplingGroups,
          {
            ...defaultNetworkOptions,
            status: ssz.phase0.Status.defaultValue(),
            starved: false,
            starvationPruneRatio: 0.05,
            starvationThresholdSlots: SLOTS_PER_EPOCH * 2,
          },
          config,
          null
        );
      },
    });
  }
});
