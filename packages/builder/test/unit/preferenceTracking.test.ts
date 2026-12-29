import {describe, expect, it, vi} from "vitest";
import {routes} from "@lodestar/api";
import {createBeaconConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {SecretKey} from "@lodestar/native/blst";
import {ForkName} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {Builder, BuilderOptions} from "../../src/builder.js";
import {BlockObserver} from "../../src/services/blockObserver.js";
import {BuilderSigner} from "../../src/services/builderSigner.js";
import {BuilderStatusTracker} from "../../src/services/builderStatusTracker.js";
import {HeadTracker} from "../../src/services/headTracker.js";
import {PayloadStore} from "../../src/services/payloadStore.js";
import {ProposerDutiesTracker} from "../../src/services/proposerDutiesTracker.js";
import {ProposerPreferencesTracker} from "../../src/services/proposerPreferencesTracker.js";
import {getApiClientStub, mockApiResponse} from "./utils/apiStub.js";
import {biddingOptions, createBiddingModules, getPayloadSourceStub} from "./utils/bidding.js";
import {ClockMock} from "./utils/clock.js";
import {getMockedLogger} from "./utils/logger.js";

describe("Builder preference tracking", () => {
  it("subscribes, retains preferences, prunes on slot ticks and aborts on close", async () => {
    const config = getConfig(ForkName.gloas);
    const logger = getMockedLogger();
    const api = getApiClientStub();
    api.events.eventstream.mockResolvedValue(mockApiResponse({data: undefined, meta: undefined}));
    const controller = new AbortController();
    const clock = new ClockMock();
    const secretKey = SecretKey.fromBytes(Buffer.alloc(32, 1));
    const keypair = {secretKey, publicKey: secretKey.toPublicKey()};
    const builderSigner = new BuilderSigner(createBeaconConfig(config, Buffer.alloc(32)), keypair);
    const builderStatusTracker = new BuilderStatusTracker(api, logger, 1, null);
    const blockObserver = new BlockObserver(config, logger, api);
    const proposerPreferencesTracker = new ProposerPreferencesTracker();
    const headTracker = new HeadTracker(config);
    const payloadStore = new PayloadStore();
    const payloadSource = getPayloadSourceStub();
    const opts: BuilderOptions = {
      logger,
      config,
      keypair,
      abortController: controller,
      api,
      executionFeeRecipient: Buffer.alloc(20),
      metrics: null,
      payloadSource,
      bidding: biddingOptions,
      reveal: {},
    };
    const clockStart = vi.spyOn(clock, "start");
    const builder = new Builder({
      opts,
      builderSigner,
      blockObserver,
      builderStatusTracker,
      proposerPreferencesTracker,
      headTracker,
      proposerDutiesTracker: new ProposerDutiesTracker(config, api, clock, logger),
      clock,
      index: 1,
      payloadStore,
      builderApi: null,
      ...createBiddingModules({
        api,
        config,
        logger,
        clock,
        builderSigner,
        proposerPreferencesTracker,
        headTracker,
        payloadStore,
        payloadSource,
        signal: controller.signal,
      }),
    });

    expect(clockStart).toHaveBeenCalledWith(controller.signal);
    expect(api.events.eventstream).toHaveBeenCalledOnce();
    const [{onEvent, signal, topics}] = api.events.eventstream.mock.calls[0];
    expect(topics).toEqual([
      routes.events.EventType.headV2,
      routes.events.EventType.block,
      routes.events.EventType.proposerPreferences,
      routes.events.EventType.payloadAttributes,
    ]);
    expect(signal).toBe(controller.signal);
    const signed = ssz.gloas.SignedProposerPreferences.defaultValue();
    signed.message.proposalSlot = 4;
    const root = toRootHex(signed.message.dependentRoot);
    onEvent({type: routes.events.EventType.proposerPreferences, message: {version: ForkName.gloas, data: signed}});
    expect(builder.proposerPreferencesTracker.get(4, root)).toEqual(signed);

    await clock.tickSlotFns(4, controller.signal);
    expect(builder.proposerPreferencesTracker.get(4, root)).toEqual(signed);
    await clock.tickSlotFns(5, controller.signal);
    expect(builder.proposerPreferencesTracker.get(4, root)).toBeNull();

    await builder.close();
    expect(signal.aborted).toBe(true);
    onEvent({type: routes.events.EventType.proposerPreferences, message: {version: ForkName.gloas, data: signed}});
    expect(builder.proposerPreferencesTracker.get(4, root)).toBeNull();
  });
});
