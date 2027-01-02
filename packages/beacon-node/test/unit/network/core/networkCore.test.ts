import {generateKeyPair} from "@libp2p/crypto/keys";
import {afterEach, describe, expect, it, vi} from "vitest";
import {SignableENR} from "@chainsafe/enr";
import {createBeaconConfig} from "@lodestar/config";
import {config as defaultConfig} from "@lodestar/config/default";
import {testLogger} from "@lodestar/logger/test-utils";
import {ssz} from "@lodestar/types";
import {NetworkCore} from "../../../../src/network/core/networkCore.js";
import {Discv5Worker} from "../../../../src/network/discv5/index.js";
import {NetworkEventBus} from "../../../../src/network/events.js";
import {Eth2Gossipsub} from "../../../../src/network/gossip/gossipsub.js";
import * as libp2pModule from "../../../../src/network/libp2p/index.js";
import {defaultNetworkOptions} from "../../../../src/network/options.js";
import {ClockStopped} from "../../../mocks/clock.js";

vi.mock("../../../../src/network/libp2p/index.js", async (importActual) => {
  const mod = await importActual<typeof libp2pModule>();
  return {...mod, createNodeJsLibp2p: vi.fn(mod.createNodeJsLibp2p)};
});

describe("NetworkCore.init", () => {
  let core: NetworkCore | undefined;

  afterEach(async () => {
    await core?.close();
    core = undefined;
    vi.restoreAllMocks();
  });

  it("starts to listen once discv5 is up and all protocols are registered", async () => {
    const calls: string[] = [];
    let protocols: string[] = [];
    const {createNodeJsLibp2p} = await vi.importActual<typeof libp2pModule>("../../../../src/network/libp2p/index.js");
    vi.mocked(libp2pModule.createNodeJsLibp2p).mockImplementation(async (...args) => {
      const libp2p = await createNodeJsLibp2p(...args);
      libp2p.addEventListener("start", () => {
        calls.push("libp2p");
        protocols = libp2p.getProtocols();
      });
      return libp2p;
    });
    vi.spyOn(Discv5Worker, "init").mockImplementation(async () => {
      calls.push("discv5");
      return {on: vi.fn(), off: vi.fn(), close: vi.fn(), setEnrValue: vi.fn(async () => {})} as unknown as Discv5Worker;
    });
    const startGossip = Eth2Gossipsub.prototype.start;
    vi.spyOn(Eth2Gossipsub.prototype, "start").mockImplementation(function (this: Eth2Gossipsub) {
      calls.push("gossipsub");
      return startGossip.call(this);
    });
    const privateKey = await generateKeyPair("secp256k1");

    core = await NetworkCore.init({
      opts: {
        ...defaultNetworkOptions,
        localMultiaddrs: ["/ip4/127.0.0.1/tcp/0"],
        discv5: {
          enr: SignableENR.createFromPrivateKey(privateKey).encodeTxt(),
          bindAddrs: {ip4: "/ip4/127.0.0.1/udp/0"},
          bootEnrs: [],
        },
      },
      config: createBeaconConfig(defaultConfig, new Uint8Array(32)),
      privateKey,
      peerStoreDir: undefined,
      metadataFile: undefined,
      logger: testLogger(),
      metricsRegistry: null,
      clock: new ClockStopped(0),
      events: new NetworkEventBus(),
      getReqRespHandler: () => async function* () {},
      activeValidatorCount: 1000,
      initialStatus: ssz.phase0.Status.defaultValue(),
      initialCustodyGroupCount: 4,
    });

    expect(calls).toEqual(["discv5", "gossipsub", "libp2p"]);
    expect(protocols).toEqual(expect.arrayContaining(["/eth2/beacon_chain/req/status/1/ssz_snappy", "/meshsub/1.1.0"]));
  });
});
