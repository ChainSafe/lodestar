import {afterAll, beforeAll, describe, expect, it, vi} from "vitest";
import {getClient, routes} from "@lodestar/api";
import {createBeaconConfig} from "@lodestar/config";
import {config} from "@lodestar/config/default";
import {genesisData} from "@lodestar/config/networks";
import {ACTIVE_PRESET, ForkPreIzar, ForkSeq, PresetName} from "@lodestar/params";
import {
  computeEpochAtSlot,
  computeStartSlotAtEpoch,
  interopSecretKey,
  interopSecretKeys,
} from "@lodestar/state-transition";
import {StartedExternalSigner, getKeystoresStr, startExternalSigner} from "@lodestar/test-utils";
import {ssz, sszTypesFor} from "@lodestar/types";
import {fromHex, toHex} from "@lodestar/utils";
import {ISlashingProtection, Interchange, Signer, SignerType, ValidatorStore} from "../../src/index.js";
import {IndicesService} from "../../src/services/indices.js";
import {testLogger} from "../utils/logger.js";

describe("web3signer signature test", () => {
  vi.setConfig({testTimeout: 60_000, hookTimeout: 60_000});

  if (ACTIVE_PRESET !== PresetName.mainnet) {
    throw Error(`ACTIVE_PRESET '${ACTIVE_PRESET}' must be mainnet`);
  }

  const altairSlot = 2375711;
  const epoch = 0;
  // Sample validator
  const validatorIndex = 4;
  const subcommitteeIndex = 0;

  const secretKey = interopSecretKey(0);
  const pubkeyBytes = secretKey.toPublicKey().toBytes();

  let validatorStoreRemote: ValidatorStore;
  let validatorStoreLocal: ValidatorStore;

  let externalSigner: StartedExternalSigner;

  const duty: routes.validator.AttesterDuty = {
    slot: altairSlot,
    committeeIndex: 0,
    committeeLength: 120,
    committeesAtSlot: 120,
    validatorCommitteeIndex: 0,
    isAggregator: false,
    aggregatorPosition: 0,
    validatorIndex,
    pubkey: pubkeyBytes,
  };

  beforeAll(async () => {
    validatorStoreLocal = await getValidatorStore({type: SignerType.Local, secretKey: secretKey});

    const password = "password";
    externalSigner = await startExternalSigner({
      keystoreStrings: await getKeystoresStr(
        password,
        interopSecretKeys(2).map((k) => k.toHex())
      ),
      password: password,
    });
    validatorStoreRemote = await getValidatorStore({
      type: SignerType.Remote,
      url: externalSigner.url,
      pubkey: secretKey.toPublicKey().toHex(),
    });
  });

  afterAll(() => {
    externalSigner.stop();
  });

  for (const fork of config.forksAscendingEpochOrder) {
    it(`signBlock ${fork.name}`, async ({skip}) => {
      // Only test till the fork the signer version supports
      if (ForkSeq[fork.name] > externalSigner.supportedForkSeq) {
        skip();
        return;
      }

      const block = ssz[fork.name].BeaconBlock.defaultValue();
      block.slot = computeStartSlotAtEpoch(fork.epoch);

      // Sanity check, in case two forks have the same epoch
      const blockSlotFork = config.getForkName(block.slot);
      if (blockSlotFork !== fork.name) {
        throw Error(`block fork is ${blockSlotFork}`);
      }

      await assertSameSignature("signBlock", pubkeyBytes, block, block.slot);
    });
  }

  it("signRandao", async () => {
    await assertSameSignature("signRandao", pubkeyBytes, epoch);
  });

  it("signAttestation", async () => {
    const attestationData = ssz.phase0.AttestationData.defaultValue();
    attestationData.slot = duty.slot;
    attestationData.index = duty.committeeIndex;
    attestationData.target.epoch = computeEpochAtSlot(duty.slot);
    await assertSameSignature("signAttestation", duty, attestationData, attestationData.target.epoch);
  });

  for (const fork of config.forksAscendingEpochOrder) {
    it(`signAggregateAndProof ${fork.name}`, async ({skip}) => {
      // Only test till the fork the signer version supports
      if (ForkSeq[fork.name] > externalSigner.supportedForkSeq) {
        skip();
        return;
      }

      // From Izar an aggregate has no selection proof, its aggregators are named by the state
      if (ForkSeq[fork.name] >= ForkSeq.izar) {
        skip();
        return;
      }
      const aggregateAndProof = sszTypesFor(fork.name as ForkPreIzar).AggregateAndProof.defaultValue();
      const slot = computeStartSlotAtEpoch(fork.epoch);
      aggregateAndProof.aggregate.data.slot = slot;
      aggregateAndProof.aggregate.data.index = duty.committeeIndex;
      aggregateAndProof.aggregate.data.target.epoch = fork.epoch;

      await assertSameSignature(
        "signAggregateAndProof",
        {...duty, slot},
        aggregateAndProof.selectionProof,
        aggregateAndProof.aggregate
      );
    });
  }

  it("signSyncCommitteeSignature", async () => {
    const beaconBlockRoot = ssz.phase0.BeaconBlockHeader.defaultValue().bodyRoot;
    await assertSameSignature("signSyncCommitteeSignature", pubkeyBytes, validatorIndex, altairSlot, beaconBlockRoot);
  });

  it("signContributionAndProof", async () => {
    const contributionAndProof = ssz.altair.ContributionAndProof.defaultValue();
    contributionAndProof.contribution.slot = duty.slot;
    contributionAndProof.contribution.subcommitteeIndex = duty.committeeIndex;

    await assertSameSignature(
      "signContributionAndProof",
      duty,
      contributionAndProof.selectionProof,
      contributionAndProof.contribution
    );
  });

  it("signAttestationSelectionProof", async () => {
    await assertSameSignature("signAttestationSelectionProof", pubkeyBytes, altairSlot);
  });

  it("signSyncCommitteeSelectionProof", async () => {
    await assertSameSignature("signSyncCommitteeSelectionProof", pubkeyBytes, altairSlot, subcommitteeIndex);
  });

  it("signVoluntaryExit", async () => {
    await assertSameSignature("signVoluntaryExit", pubkeyBytes, validatorIndex, epoch, computeStartSlotAtEpoch(epoch));
  });

  it("signVoluntaryExit for a pre-Capella epoch post-Deneb", async () => {
    const currentSlot = computeStartSlotAtEpoch(config.DENEB_FORK_EPOCH);
    await assertSameSignature("signVoluntaryExit", pubkeyBytes, validatorIndex, epoch, currentSlot);
  });

  it("signExecutionPayloadEnvelope", async ({skip}) => {
    if (ForkSeq.gloas > externalSigner.supportedForkSeq) {
      skip();
      return;
    }

    const slot = computeStartSlotAtEpoch(config.GLOAS_FORK_EPOCH);
    const envelope = ssz.gloas.ExecutionPayloadEnvelope.defaultValue();
    envelope.payload.slotNumber = slot;

    await assertSameSignature("signExecutionPayloadEnvelope", pubkeyBytes, envelope, slot);
  });

  it("signPayloadAttestation", async ({skip}) => {
    if (ForkSeq.gloas > externalSigner.supportedForkSeq) {
      skip();
      return;
    }

    const slot = computeStartSlotAtEpoch(config.GLOAS_FORK_EPOCH);
    const data = ssz.gloas.PayloadAttestationData.defaultValue();
    data.slot = slot;

    await assertSameSignature("signPayloadAttestation", {pubkey: pubkeyBytes, validatorIndex, slot}, data, slot);
  });

  it("signProposerPreferences", async ({skip}) => {
    if (ForkSeq.gloas > externalSigner.supportedForkSeq) {
      skip();
      return;
    }

    const slot = computeStartSlotAtEpoch(config.GLOAS_FORK_EPOCH) + 1;
    const dependentRoot = ssz.phase0.BeaconBlockHeader.defaultValue().bodyRoot;

    await assertSameSignature(
      "signProposerPreferences",
      {pubkey: pubkeyBytes, validatorIndex, slot},
      dependentRoot,
      "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      30_000_000,
      slot - 1
    );
  });

  it("signBuilderRequestAuth", async ({skip}) => {
    if (ForkSeq.gloas > externalSigner.supportedForkSeq) {
      skip();
      return;
    }

    const slot = computeStartSlotAtEpoch(config.GLOAS_FORK_EPOCH);

    await assertSameSignature("signBuilderRequestAuth", pubkeyBytes, Buffer.from("https://builder.example.org"), slot);
  });

  // ValidatorRegistration includes a timestamp so it's possible that web3signer instance and local instance
  // sign different messages and this test fails. Disabling unless it can be proven deterministic
  it.skip("signValidatorRegistration", async () => {
    const regAttributes = {
      feeRecipient: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      gasLimit: 1,
    };
    await assertSameSignature("signValidatorRegistration", pubkeyBytes, regAttributes, epoch);
  });

  async function assertSameSignature<T extends keyof ValidatorStore>(
    method: T,
    ...args: Parameters<ValidatorStore[T]>
  ): Promise<void> {
    type HasSignature = {signature: Buffer};
    type ReturnType = Buffer | HasSignature;
    const signatureRemote = await (validatorStoreRemote[method] as () => Promise<ReturnType>)(...(args as []));
    const signatureLocal = await (validatorStoreLocal[method] as () => Promise<ReturnType>)(...(args as []));
    if ("fill" in signatureRemote && "fill" in signatureLocal) {
      expect(toHex(signatureRemote)).equals(toHex(signatureLocal), `Wrong signature for ${method}`);
    } else {
      expect(toHex((signatureRemote as HasSignature).signature)).equals(
        toHex((signatureLocal as HasSignature).signature),
        `Wrong signature for ${method}`
      );
    }
  }

  async function getValidatorStore(signer: Signer): Promise<ValidatorStore> {
    const logger = testLogger();
    const api = getClient({baseUrl: "http://localhost:9596"}, {config});
    const genesisValidatorsRoot = fromHex(genesisData.mainnet.genesisValidatorsRoot as string);
    const metrics = null;
    const doppelgangerService = null;
    const valProposerConfig = undefined;
    const indicesService = new IndicesService(logger, api, metrics);
    const slashingProtection = new SlashingProtectionDisabled();
    return ValidatorStore.init(
      {
        config: createBeaconConfig(config, genesisValidatorsRoot),
        slashingProtection,
        indicesService,
        doppelgangerService,
        metrics,
      },
      [signer],
      valProposerConfig
    );
  }
});

class SlashingProtectionDisabled implements ISlashingProtection {
  async checkAndInsertBlockProposal(): Promise<void> {
    //
  }

  async checkAndInsertAttestation(): Promise<void> {
    //
  }

  async hasAttestedInEpoch(): Promise<boolean> {
    return false;
  }

  async importInterchange(): Promise<void> {
    //
  }

  exportInterchange(): Promise<Interchange> {
    throw Error("not implemented");
  }
}
