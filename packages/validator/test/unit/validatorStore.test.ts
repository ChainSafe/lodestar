import {toBufferBE} from "@vekexasia/bigint-buffer2";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {fromHexString, toHexString} from "@chainsafe/ssz";
import {routes} from "@lodestar/api";
import {createBeaconConfig} from "@lodestar/config";
import {chainConfig} from "@lodestar/config/default";
import {getConfig} from "@lodestar/config/test-utils";
import {SecretKey} from "@lodestar/native/blst";
import {
  DOMAIN_BEACON_PROPOSER,
  DOMAIN_BUILDER_REQUEST_AUTH,
  DOMAIN_VOLUNTARY_EXIT,
  ForkName,
  SLOTS_PER_EPOCH,
} from "@lodestar/params";
import {
  ZERO_HASH,
  computeDomain,
  computeEpochAtSlot,
  computeSigningRoot,
  computeStartSlotAtEpoch,
} from "@lodestar/state-transition";
import {bellatrix, ssz} from "@lodestar/types";
import {DoppelgangerService} from "../../src/services/doppelgangerService.js";
import {IndicesService} from "../../src/services/indices.js";
import {
  SignerType,
  ValidatorProposerConfig,
  ValidatorStore,
  defaultOptions,
} from "../../src/services/validatorStore.js";
import {InvalidAttestationErrorCode, InvalidBlockErrorCode} from "../../src/slashingProtection/index.js";
import {getApiClientStub, mockApiResponse} from "../utils/apiStub.js";
import {ClockMock} from "../utils/clock.js";
import {getMockedLogger} from "../utils/logger.js";
import {SlashingProtectionMock} from "../utils/slashingProtectionMock.js";
import {initValidatorStore} from "../utils/validatorStore.js";

describe("ValidatorStore", () => {
  const api = getApiClientStub();

  let validatorStore: ValidatorStore;

  let valProposerConfig: ValidatorProposerConfig;

  beforeEach(async () => {
    valProposerConfig = {
      proposerConfig: {
        [toHexString(pubkeys[0])]: {
          graffiti: "graffiti",
          strictFeeRecipientCheck: true,
          feeRecipient: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          builder: {
            gasLimit: 45000000,
            selection: routes.validator.BuilderSelection.ExecutionOnly,
          },
        },
      },
      defaultConfig: {
        graffiti: "default graffiti",
        strictFeeRecipientCheck: false,
        feeRecipient: "0xcccccccccccccccccccccccccccccccccccccccc",
        builder: {
          gasLimit: 35000000,
        },
      },
    };

    validatorStore = await initValidatorStore(secretKeys, api, chainConfig, valProposerConfig);
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it("keeps the first registration when a local and remote signer race for one key", async () => {
    const store = await initValidatorStore([], api);
    const pubkey = toHexString(pubkeys[0]);
    const added = await Promise.all([
      store.addSigner({type: SignerType.Local, secretKey: secretKeys[0]}),
      store.addSigner({
        type: SignerType.Remote,
        pubkey: `0x${pubkey.slice(2).toUpperCase()}`,
        url: "http://signer:9000",
      }),
    ]);
    expect(added).toEqual([true, false]);
    expect(store.votingPubkeys()).toEqual([pubkey]);
    expect(store.getSigner(pubkey)?.type).toBe(SignerType.Local);
  });

  it("indexes a remote signer by lowercase pubkey and keeps the pubkey it was given", async () => {
    const store = await initValidatorStore([], api);
    const key = toHexString(pubkeys[0]);
    const pubkey = `0x${key.slice(2).toUpperCase()}`;
    const signer = {type: SignerType.Remote, pubkey, url: "http://signer:9000"} as const;
    await store.addSigner(signer);

    expect(store.votingPubkeys()).toEqual([key]);
    expect(store.getSigner(key)).toEqual(signer);
    expect(store.getRemoteSignerPubkeys(signer.url)).toEqual([key]);
  });

  it("applies a proposer config keyed by an uppercase pubkey", async () => {
    const key = toHexString(pubkeys[0]);
    const feeRecipient = `0x${"aa".repeat(20)}`;
    const store = await initValidatorStore([secretKeys[0]], api, chainConfig, {
      defaultConfig: {},
      proposerConfig: {[`0x${key.slice(2).toUpperCase()}`]: {feeRecipient}},
    });

    expect(store.getFeeRecipient(key)).toBe(feeRecipient);
  });

  it("releases a pending key if doppelganger registration fails", async () => {
    const logger = getMockedLogger();
    const indicesService = new IndicesService(logger, api, null);
    const slashingProtection = new SlashingProtectionMock();
    const doppelgangerService = new DoppelgangerService(
      logger,
      new ClockMock(),
      api,
      indicesService,
      slashingProtection,
      vi.fn(),
      null
    );
    const store = await ValidatorStore.init(
      {
        config: createBeaconConfig(chainConfig, ZERO_HASH),
        indicesService,
        slashingProtection,
        doppelgangerService,
        metrics: null,
      },
      []
    );
    const pubkey = toHexString(pubkeys[0]);
    const signer = {type: SignerType.Local, secretKey: secretKeys[0]} as const;
    vi.spyOn(doppelgangerService, "registerValidator").mockRejectedValueOnce(new Error("registration failed"));
    const registration = store.addSigner(signer);
    expect(store.hasSignerOrPending(pubkey)).toBe(true);
    expect(store.hasVotingPubkey(pubkey)).toBe(false);
    // A concurrent registration waits for the first one and takes the key when it fails
    const concurrent = store.addSigner(signer);
    await expect(registration).rejects.toThrow("registration failed");
    await expect(concurrent).resolves.toBe(true);
    expect(store.hasSignerOrPending(pubkey)).toBe(true);
    expect(store.hasVotingPubkey(pubkey)).toBe(true);
    await expect(store.addSigner(signer)).resolves.toBe(false);
  });

  describe.each([false, true])("signBlock blinded=%s", (blinded) => {
    beforeEach(async () => {
      validatorStore = await initValidatorStore(secretKeys, api, {
        ...chainConfig,
        ALTAIR_FORK_EPOCH: 0,
        BELLATRIX_FORK_EPOCH: 0,
        CAPELLA_FORK_EPOCH: 0,
        DENEB_FORK_EPOCH: 0,
        ELECTRA_FORK_EPOCH: 0,
        FULU_FORK_EPOCH: 0,
      });
    });

    for (const blockSlot of [31, 33]) {
      it(`rejects block slot ${blockSlot} for duty slot 32`, async () => {
        const block = blinded ? ssz.fulu.BlindedBeaconBlock.defaultValue() : ssz.fulu.BeaconBlock.defaultValue();
        block.slot = blockSlot;

        await expect(validatorStore.signBlock(pubkeys[0], block, 32)).rejects.toMatchObject({
          type: {code: InvalidBlockErrorCode.SLOT_MISMATCH, slot: blockSlot, dutySlot: 32},
        });
      });
    }

    it("signs a block matching the duty slot", async () => {
      const block = blinded ? ssz.fulu.BlindedBeaconBlock.defaultValue() : ssz.fulu.BeaconBlock.defaultValue();
      block.slot = 32;

      const signedBlock = await validatorStore.signBlock(pubkeys[0], block, 32);
      expect(signedBlock.message).toEqual(block);
      expect(signedBlock.signature).toHaveLength(96);
    });
  });

  it("Should validate graffiti,feeRecipient etc. from valProposerConfig and ValidatorStore", async () => {
    //pubkeys[0] values
    expect(validatorStore.getGraffiti(toHexString(pubkeys[0]))).toBe(
      valProposerConfig.proposerConfig[toHexString(pubkeys[0])].graffiti
    );
    expect(validatorStore.getFeeRecipient(toHexString(pubkeys[0]))).toBe(
      valProposerConfig.proposerConfig[toHexString(pubkeys[0])].feeRecipient
    );
    expect(validatorStore.strictFeeRecipientCheck(toHexString(pubkeys[0]))).toBe(
      valProposerConfig.proposerConfig[toHexString(pubkeys[0])].strictFeeRecipientCheck
    );
    expect(validatorStore.getGasLimit(toHexString(pubkeys[0]), 0)).toBe(
      valProposerConfig.proposerConfig[toHexString(pubkeys[0])].builder?.gasLimit
    );

    // default values
    expect(validatorStore.getGraffiti(toHexString(pubkeys[1]))).toBe(valProposerConfig.defaultConfig.graffiti);
    expect(validatorStore.getFeeRecipient(toHexString(pubkeys[1]))).toBe(valProposerConfig.defaultConfig.feeRecipient);
    expect(validatorStore.strictFeeRecipientCheck(toHexString(pubkeys[1]))).toBe(
      valProposerConfig.defaultConfig.strictFeeRecipientCheck
    );
    expect(validatorStore.getGasLimit(toHexString(pubkeys[1]), 0)).toBe(
      valProposerConfig.defaultConfig.builder?.gasLimit
    );
  });

  it.each([
    {strict: false, set: false, check: false},
    {strict: false, set: true, check: true},
    {strict: true, set: false, check: true},
    {strict: true, set: true, check: true},
  ])("shouldCheckFeeRecipient strict=$strict set=$set check=$check", async ({strict, set, check}) => {
    const store = await initValidatorStore(secretKeys, api, chainConfig, {
      proposerConfig: {},
      defaultConfig: {strictFeeRecipientCheck: strict, feeRecipient: set ? `0x${"cc".repeat(20)}` : undefined},
    });

    expect(store.shouldCheckFeeRecipient(toHexString(pubkeys[0]))).toBe(check);
  });

  it("checks a fee recipient set per key until it is deleted", async () => {
    const configured = toHexString(pubkeys[0]);
    const fallback = toHexString(pubkeys[1]);
    const store = await initValidatorStore(secretKeys, api, chainConfig, {
      proposerConfig: {[configured]: {feeRecipient: `0x${"aa".repeat(20)}`}},
      defaultConfig: {},
    });

    expect(store.shouldCheckFeeRecipient(configured)).toBe(true);
    expect(store.shouldCheckFeeRecipient(fallback)).toBe(false);
    expect(store.getFeeRecipient(fallback)).toBe(defaultOptions.suggestedFeeRecipient);
    expect(store.getFeeRecipientByIndex(0)).toBe(defaultOptions.suggestedFeeRecipient);

    store.setFeeRecipient(fallback, `0x${"bb".repeat(20)}`);
    expect(store.shouldCheckFeeRecipient(fallback)).toBe(true);

    store.deleteFeeRecipient(fallback);
    expect(store.shouldCheckFeeRecipient(fallback)).toBe(false);
    expect(store.getFeeRecipient(fallback)).toBe(defaultOptions.suggestedFeeRecipient);
  });

  it("checks the configured default fee recipient after a per key one is deleted", () => {
    const pubkey = toHexString(pubkeys[1]);
    validatorStore.setFeeRecipient(pubkey, `0x${"bb".repeat(20)}`);
    validatorStore.deleteFeeRecipient(pubkey);

    expect(validatorStore.getFeeRecipient(pubkey)).toBe(valProposerConfig.defaultConfig.feeRecipient);
    expect(validatorStore.shouldCheckFeeRecipient(pubkey)).toBe(true);
  });

  it("getBuilderSelectionParams resolves fork-aware defaults and aliases", async () => {
    const preGloasSlot = 0;
    // pubkeys[0] explicitly configured executiononly, honored pre-gloas
    expect(validatorStore.getBuilderSelectionParams(toHexString(pubkeys[0]), preGloasSlot)).toEqual({
      selection: routes.validator.BuilderSelection.ExecutionOnly,
      boostFactor: BigInt(0),
    });
    // pubkeys[1] has no selection configured, pre-gloas default is executiononly
    expect(validatorStore.getBuilderSelectionParams(toHexString(pubkeys[1]), preGloasSlot)).toEqual({
      selection: routes.validator.BuilderSelection.ExecutionOnly,
      boostFactor: BigInt(0),
    });

    // Post-gloas the unconfigured default becomes `default` (as if `--builder` was set)
    const gloasStore = await initValidatorStore(
      secretKeys,
      api,
      {
        ...chainConfig,
        ALTAIR_FORK_EPOCH: 0,
        BELLATRIX_FORK_EPOCH: 0,
        CAPELLA_FORK_EPOCH: 0,
        DENEB_FORK_EPOCH: 0,
        ELECTRA_FORK_EPOCH: 0,
        FULU_FORK_EPOCH: 0,
        GLOAS_FORK_EPOCH: 0,
      },
      valProposerConfig
    );
    const gloasSlot = 0;
    expect(gloasStore.getBuilderSelectionParams(toHexString(pubkeys[1]), gloasSlot)).toEqual({
      selection: routes.validator.BuilderSelection.Default,
      boostFactor: BigInt(90),
    });
    // Post-gloas executiononly is honored to never use builder bids
    expect(gloasStore.getBuilderSelectionParams(toHexString(pubkeys[0]), gloasSlot)).toEqual({
      selection: routes.validator.BuilderSelection.ExecutionOnly,
      boostFactor: BigInt(0),
    });

    // A standard per-key builder config directly sets the Gloas boost, regardless of legacy selection aliases
    gloasStore.setBuilderConfig(toHexString(pubkeys[0]), {builderBoostFactor: 120n});
    expect(gloasStore.getBuilderSelectionParams(toHexString(pubkeys[0]), gloasSlot)).toEqual({
      selection: routes.validator.BuilderSelection.MaxProfit,
      boostFactor: 120n,
    });
    expect(gloasStore.getBuilderConfig(toHexString(pubkeys[0])).builderBoostFactor).toBe(120n);

    // GET resolves an unconfigured key to the effective post-Gloas default
    expect(gloasStore.getBuilderConfig(toHexString(pubkeys[1])).builderBoostFactor).toBe(90n);
  });

  it("Should create/update builder data and return from cache next time", async () => {
    let slot = 0;
    const testCases: [bellatrix.SignedValidatorRegistrationV1, string, number][] = [
      [valRegF00G100, "0x00", 100],
      [valRegF10G100, "0x10", 100],
      [valRegF10G200, "0x10", 200],
    ];
    for (const [valReg, feeRecipient, gasLimit] of testCases) {
      vi.clearAllMocks();
      vi.spyOn(validatorStore, "signValidatorRegistration").mockResolvedValue(valReg);

      const val1 = await validatorStore.getValidatorRegistration(pubkeys[0], {feeRecipient, gasLimit}, slot++);
      expect(JSON.stringify(val1)).toEqual(JSON.stringify(valReg));
      expect(validatorStore.signValidatorRegistration).toHaveBeenCalledOnce();
      const val2 = await validatorStore.getValidatorRegistration(pubkeys[0], {feeRecipient, gasLimit}, slot++);
      expect(JSON.stringify(val2)).toEqual(JSON.stringify(valReg));
      expect(validatorStore.signValidatorRegistration).toHaveBeenCalledOnce();
    }
  });

  it("resolves an unconfigured gas limit from the schedule per duty", async () => {
    const scheduleStore = await initValidatorStore(
      secretKeys,
      api,
      {
        ...chainConfig,
        ALTAIR_FORK_EPOCH: 0,
        BELLATRIX_FORK_EPOCH: 0,
        CAPELLA_FORK_EPOCH: 0,
        DENEB_FORK_EPOCH: 0,
        ELECTRA_FORK_EPOCH: 0,
        FULU_FORK_EPOCH: 0,
        GLOAS_FORK_EPOCH: 2,
        GAS_LIMIT_SCHEDULE: [
          {EPOCH: 2, GAS_LIMIT: 75_000_000},
          {EPOCH: 3, GAS_LIMIT: 90_000_000},
        ],
      },
      {defaultConfig: {builder: {}}, proposerConfig: {}}
    );
    const pubkey = toHexString(pubkeys[0]);

    expect(scheduleStore.getGasLimit(pubkey, 2 * SLOTS_PER_EPOCH - 1)).toBe(60_000_000);
    expect(scheduleStore.getGasLimit(pubkey, 2 * SLOTS_PER_EPOCH)).toBe(75_000_000);
    expect(scheduleStore.getGasLimit(pubkey, 3 * SLOTS_PER_EPOCH)).toBe(90_000_000);
  });

  it("honors and warns about a configured gas limit above the scheduled recommendation", async () => {
    const configuredGasLimit = 90_000_000;
    const recommendedGasLimit = 75_000_000;
    const scheduleStore = await initValidatorStore(
      secretKeys,
      api,
      {
        ...chainConfig,
        ALTAIR_FORK_EPOCH: 0,
        BELLATRIX_FORK_EPOCH: 0,
        CAPELLA_FORK_EPOCH: 0,
        DENEB_FORK_EPOCH: 0,
        ELECTRA_FORK_EPOCH: 0,
        FULU_FORK_EPOCH: 0,
        GLOAS_FORK_EPOCH: 0,
        GAS_LIMIT_SCHEDULE: [{EPOCH: 0, GAS_LIMIT: recommendedGasLimit}],
      },
      {defaultConfig: {builder: {gasLimit: configuredGasLimit}}, proposerConfig: {}}
    );
    const pubkey = toHexString(pubkeys[0]);
    const logger = {...getMockedLogger(), isSyncing: vi.fn()};

    expect(scheduleStore.getGasLimit(pubkey, 0, logger)).toBe(configuredGasLimit);
    expect(logger.warn).toHaveBeenCalledWith("Configured gas limit exceeds recommended maximum", {
      pubkey,
      slot: 0,
      configuredGasLimit,
      recommendedGasLimit,
    });
  });

  it("Should sign builder request auth with fork-independent domain", async () => {
    const data = Buffer.from("https://builder.example.com", "utf8");
    const proposalSlot = 10;

    const signedRequestAuth = await validatorStore.signBuilderRequestAuth(pubkeys[0], data, proposalSlot);

    expect(toHexString(signedRequestAuth.message.data)).toBe(toHexString(data));
    expect(signedRequestAuth.message.slot).toBe(proposalSlot);

    const domain = computeDomain(DOMAIN_BUILDER_REQUEST_AUTH, chainConfig.GENESIS_FORK_VERSION, ZERO_HASH);
    const signingRoot = computeSigningRoot(ssz.gloas.BuilderRequestAuth, signedRequestAuth.message, domain);
    expect(toHexString(signedRequestAuth.signature)).toBe(toHexString(secretKeys[0].sign(signingRoot).toBytes()));

    // Signing root must bind both the auth data and the proposal slot
    const otherData = computeSigningRoot(
      ssz.gloas.BuilderRequestAuth,
      {data: Buffer.from("other"), slot: proposalSlot},
      domain
    );
    const otherSlot = computeSigningRoot(ssz.gloas.BuilderRequestAuth, {data, slot: proposalSlot + 1}, domain);
    expect(toHexString(otherData)).not.toBe(toHexString(signingRoot));
    expect(toHexString(otherSlot)).not.toBe(toHexString(signingRoot));
  });

  it("Should sign a voluntary exit for an epoch before Capella with the Capella domain on a Deneb chain", async () => {
    const forkConfig = {
      ...chainConfig,
      ALTAIR_FORK_EPOCH: 1,
      BELLATRIX_FORK_EPOCH: 2,
      CAPELLA_FORK_EPOCH: 3,
      DENEB_FORK_EPOCH: 4,
    };
    validatorStore = await initValidatorStore(secretKeys, api, forkConfig);
    const exitEpoch = 1;
    const currentSlot = computeStartSlotAtEpoch(5);

    const signedExit = await validatorStore.signVoluntaryExit(pubkeys[0], 7, exitEpoch, currentSlot);

    // EIP-7044: from Deneb on, exits are verified with the Capella fork version whatever their epoch
    const domain = computeDomain(DOMAIN_VOLUNTARY_EXIT, forkConfig.CAPELLA_FORK_VERSION, Buffer.alloc(32, 0xdd));
    const signingRoot = computeSigningRoot(ssz.phase0.VoluntaryExit, {epoch: exitEpoch, validatorIndex: 7}, domain);
    expect(toHexString(signedExit.signature)).toBe(toHexString(secretKeys[0].sign(signingRoot).toBytes()));
  });

  it.each([-1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER])(
    "rejects source epoch %s before recording or signing an attestation",
    async (sourceEpoch) => {
      const duty = {
        pubkey: pubkeys[0],
        validatorIndex: 0,
        committeeIndex: 0,
        committeeLength: 1,
        committeesAtSlot: 1,
        validatorCommitteeIndex: 0,
        slot: 0,
      };
      const data = ssz.phase0.AttestationData.defaultValue();
      data.source.epoch = sourceEpoch;
      const record = vi.spyOn(SlashingProtectionMock.prototype, "checkAndInsertAttestation");
      const sign = vi.spyOn(secretKeys[0], "sign").mockImplementation(() => {
        throw Error("Unexpected signature request");
      });

      await expect(validatorStore.signAttestation(duty, data, 0)).rejects.toMatchObject({
        type: {code: InvalidAttestationErrorCode.INVALID_CHECKPOINT_EPOCHS},
      });
      expect(record).not.toHaveBeenCalled();
      expect(sign).not.toHaveBeenCalled();
    }
  );

  it("Should only sign an attestation with a target epoch matching the attestation slot", async () => {
    const slot = 2 * SLOTS_PER_EPOCH + 1;
    const epoch = computeEpochAtSlot(slot);
    const duty: routes.validator.AttesterDuty = {
      pubkey: pubkeys[0],
      validatorIndex: 0,
      committeeIndex: 0,
      committeeLength: 1,
      committeesAtSlot: 1,
      validatorCommitteeIndex: 0,
      slot,
    };
    const data = {...ssz.phase0.AttestationData.defaultValue(), slot};

    await expect(
      validatorStore.signAttestation(duty, {...data, target: {epoch: epoch - 1, root: ZERO_HASH}}, epoch)
    ).rejects.toThrow("Inconsistent attestation data during signing");
    await expect(
      validatorStore.signAttestation(duty, {...data, target: {epoch, root: ZERO_HASH}}, epoch)
    ).resolves.toBeDefined();
    await expect(
      validatorStore.signAttestation({...duty, slot: 0}, ssz.phase0.AttestationData.defaultValue(), 0)
    ).resolves.toBeDefined();
  });

  it("Should not sign an aggregate for a validator that is not doppelganger safe", async () => {
    const slot = 2 * SLOTS_PER_EPOCH + 1;
    const duty: routes.validator.AttesterDuty = {
      pubkey: pubkeys[0],
      validatorIndex: 0,
      committeeIndex: 0,
      committeeLength: 1,
      committeesAtSlot: 1,
      validatorCommitteeIndex: 0,
      slot,
    };
    const aggregate = ssz.phase0.Attestation.defaultValue();
    aggregate.data = {
      ...ssz.phase0.AttestationData.defaultValue(),
      slot,
      target: {epoch: computeEpochAtSlot(slot), root: ZERO_HASH},
    };
    const selectionProof = new Uint8Array(96);

    await expect(validatorStore.signAggregateAndProof(duty, selectionProof, aggregate)).resolves.toBeDefined();
    vi.spyOn(validatorStore, "isDoppelgangerSafe").mockReturnValue(false);
    await expect(validatorStore.signAggregateAndProof(duty, selectionProof, aggregate)).rejects.toThrow(
      "Doppelganger state"
    );
  });

  it("Should reject builder request auth data with invalid length", async () => {
    await expect(validatorStore.signBuilderRequestAuth(pubkeys[0], new Uint8Array(0), 10)).rejects.toThrow();
    await expect(validatorStore.signBuilderRequestAuth(pubkeys[0], new Uint8Array(4097), 10)).rejects.toThrow();
  });

  it("Should resolve builder entries against key and validator client defaults", () => {
    const pubkey = toHexString(pubkeys[0]);
    const builderUrl = "https://builder.example.com";

    // No per-key config resolves to the validator client's builders (none configured)
    expect(validatorStore.getResolvedBuilderEntries(pubkey)).toEqual([]);

    validatorStore.setBuilderConfig(pubkey, {
      minBid: 10n,
      builders: [
        {url: builderUrl, maxExecutionPayment: 5n},
        {url: builderUrl, authData: "0x1234", minBid: 20n, builderBoostFactor: 120n},
      ],
    });

    const entries = validatorStore.getResolvedBuilderEntries(pubkey);
    expect(entries).toHaveLength(2);
    // Omitted auth data derives from the entry url, omitted min bid takes the key default
    expect(Buffer.from(entries[0].authData).toString("utf8")).toBe("builder.example.com");
    expect(entries[0].minBid).toBe(10n);
    expect(entries[0].maxExecutionPayment).toBe(5n);
    // Per-entry values win over the key defaults
    expect(toHexString(entries[1].authData)).toBe("0x1234");
    expect(entries[1].minBid).toBe(20n);
    expect(entries[1].builderBoostFactor).toBe(120n);

    // GET returns the configuration fully resolved
    const config = validatorStore.getBuilderConfig(pubkey);
    expect(config.minBid).toBe(10n);
    expect(config.builders?.[0].authData).toBeDefined();
    expect(config.builders?.[0].builderPubkeys).toEqual([]);

    // Duplicate (url, auth data) entries are rejected, an omitted auth data compares as derived
    expect(() =>
      validatorStore.setBuilderConfig(pubkey, {
        builders: [{url: builderUrl}, {url: builderUrl}],
      })
    ).toThrow();

    // Delete reverts the key to the validator client's own configuration
    validatorStore.deleteBuilderConfig(pubkey);
    expect(validatorStore.getResolvedBuilderEntries(pubkey)).toEqual([]);
    expect(validatorStore.getBuilderMinBid(pubkey)).toBe(0n);
  });

  it("Should derive an omitted auth data from the url hostname", () => {
    const pubkey = toHexString(pubkeys[0]);
    validatorStore.setBuilderConfig(pubkey, {
      builders: [{url: "https://Builder.Example.com:443/bids/?x=1"}, {url: "https://builder.example.com"}],
    });

    const entries = validatorStore.getResolvedBuilderEntries(pubkey);
    expect(Buffer.from(entries[0].authData).toString("utf8")).toBe("builder.example.com");
    expect(entries[0].authData).toEqual(entries[1].authData);
  });

  it("Should resolve the validator client's default builder entries with key defaults applied", async () => {
    const pubkey = toHexString(pubkeys[0]);
    const builderUrl = "https://builder.example.com";
    const store = await initValidatorStore(secretKeys, api, chainConfig, {
      proposerConfig: {
        [pubkey]: {
          builder: {minBid: 30n},
        },
      },
      defaultConfig: {
        builder: {
          builders: [
            {url: builderUrl, builderBoostFactor: 150n},
            {url: builderUrl, authData: "0x0123"},
          ],
        },
      },
    });

    // A key without its own builders follows the default entries, its key defaults still apply
    const entries = store.getResolvedBuilderEntries(pubkey);
    expect(entries).toHaveLength(2);
    expect(Buffer.from(entries[0].authData).toString("utf8")).toBe("builder.example.com");
    expect(entries[0].minBid).toBe(30n);
    expect(entries[0].builderBoostFactor).toBe(150n);
    // Explicit auth data (e.g. from a --builder.urls fragment) is used as is
    expect(toHexString(entries[1].authData)).toBe("0x0123");
    expect(entries[1].minBid).toBe(30n);

    // Per-key builders replace the default entries
    store.setBuilderConfig(pubkey, {builders: []});
    expect(store.getResolvedBuilderEntries(pubkey)).toEqual([]);
  });

  it("Should remove a signer whose validator index is known", async () => {
    const pubkeyHex = toHexString(pubkeys[0]);
    api.beacon.postStateValidators.mockResolvedValue(
      mockApiResponse({
        data: [
          {
            index: 0,
            balance: 32e9,
            status: "active_ongoing",
            validator: {...ssz.phase0.Validator.defaultValue(), pubkey: pubkeys[0]},
          },
        ],
        meta: {executionOptimistic: false, finalized: false},
      })
    );
    await validatorStore.pollValidatorIndices();
    expect(validatorStore.getPubkeyOfIndex(0)).toBe(pubkeyHex);

    expect(validatorStore.removeSigner(pubkeyHex)).toBe(true);
    expect(validatorStore.hasVotingPubkey(pubkeyHex)).toBe(false);
    expect(validatorStore.getPubkeyOfIndex(0)).toBeUndefined();
  });

  it("signs a Heze block over the fork-specific block root", async () => {
    const hezeChainConfig = getConfig(ForkName.heze);
    const config = createBeaconConfig(hezeChainConfig, Buffer.alloc(32, 0xdd));
    const store = await initValidatorStore(secretKeys, api, hezeChainConfig);
    const block = ssz.heze.BeaconBlock.defaultValue();
    block.slot = 32;
    block.body.graffiti.fill(1);
    const signedBlock = await store.signBlock(pubkeys[0], block, block.slot);
    const domain = config.getDomain(block.slot, DOMAIN_BEACON_PROPOSER);
    const signingRoot = computeSigningRoot(ssz.heze.BeaconBlock, block, domain);
    expect(signedBlock.signature).toEqual(secretKeys[0].sign(signingRoot).toBytes());
    expect(signedBlock.message).toEqual(block);
  });
});

const secretKeys = Array.from({length: 3}, (_, i) => SecretKey.fromBytes(toBufferBE(BigInt(i + 1), 32)));
const pubkeys = secretKeys.map((sk) => sk.toPublicKey().toBytes());

const valRegF00G100 = {
  message: {
    feeRecipient: fromHexString("0x00"),
    gasLimit: 100,
    timestamp: Date.now(),
    pubkey: pubkeys[0],
  },
  signature: Buffer.alloc(96, 0),
};

const valRegF10G100 = {
  message: {
    feeRecipient: fromHexString("0x10"),
    gasLimit: 100,
    timestamp: Date.now(),
    pubkey: pubkeys[0],
  },
  signature: Buffer.alloc(96, 0),
};

const valRegF10G200 = {
  message: {
    feeRecipient: fromHexString("0x10"),
    gasLimit: 200,
    timestamp: Date.now(),
    pubkey: pubkeys[0],
  },
  signature: Buffer.alloc(96, 0),
};
