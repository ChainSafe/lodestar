import {beforeEach, describe, expect, it} from "vitest";
import {createBeaconConfig, createChainForkConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {pubkeyCache} from "@lodestar/native/pubkeys";
import {
  BLS_WITHDRAWAL_PREFIX,
  ETH1_ADDRESS_WITHDRAWAL_PREFIX,
  FAR_FUTURE_EPOCH,
  ForkName,
  MAX_EFFECTIVE_BALANCE,
} from "@lodestar/params";
import {electra, ssz} from "@lodestar/types";
import {createCachedBeaconState} from "../../../src/cache/stateCache.js";
import {processPendingDeposits} from "../../../src/epoch/processPendingDeposits.js";
import {CachedBeaconStateElectra, EpochTransitionCache} from "../../../src/types.js";
import {computeDepositPubkey} from "../../../src/util/pq.js";

// The pubkey cache is shared by all tests, and each test puts its own key at index 0
beforeEach(() => pubkeyCache.reset());

describe("pq processPendingDeposits with BLS withdrawal credentials", () => {
  const genesisValidatorsRoot = new Uint8Array(32).fill(1);
  const config = createBeaconConfig(createChainForkConfig(getConfig(ForkName.pq)), genesisValidatorsRoot);
  const xmssPubkey = new Uint8Array(32).fill(9);
  const amount = 1_000_000_000;

  function withdrawalCredentials(prefix: number): Uint8Array {
    const credentials = new Uint8Array(32).fill(0x11);
    credentials[0] = prefix;
    return credentials;
  }

  // With a validator, it holds `xmssPubkey` and is active
  function getState(withValidator: boolean): CachedBeaconStateElectra {
    const state = ssz.pq.BeaconState.defaultValue();
    state.genesisValidatorsRoot = genesisValidatorsRoot;
    state.fork = {previousVersion: config.GLOAS_FORK_VERSION, currentVersion: config.PQ_FORK_VERSION, epoch: 0};
    if (withValidator) {
      state.validators.push({
        ...ssz.pq.Validator.defaultValue(),
        pubkey: xmssPubkey,
        withdrawalCredentials: withdrawalCredentials(ETH1_ADDRESS_WITHDRAWAL_PREFIX),
        effectiveBalance: MAX_EFFECTIVE_BALANCE,
        exitEpoch: FAR_FUTURE_EPOCH,
        withdrawableEpoch: FAR_FUTURE_EPOCH,
      });
      state.balances.push(MAX_EFFECTIVE_BALANCE);
      state.inactivityScores.push(0);
      state.previousEpochParticipation.push(0);
      state.currentEpochParticipation.push(0);
      pubkeyCache.ensureCapacity(1);
    }
    return createCachedBeaconState(
      ssz.pq.BeaconState.toViewDU(state),
      {config, pubkeyCache},
      {skipSyncPubkeys: false}
    ) as unknown as CachedBeaconStateElectra;
  }

  // A deposit for `xmssPubkey`, or a legacy one for a BLS public key
  function deposit(legacy: boolean, prefix: number): electra.PendingDeposit {
    const pubkey = legacy ? new Uint8Array(48).fill(0xaa) : new Uint8Array(48);
    if (!legacy) pubkey.set(xmssPubkey, 16);
    return {
      pubkey,
      withdrawalCredentials: withdrawalCredentials(prefix),
      amount,
      signature: new Uint8Array(96),
      slot: 0,
    };
  }

  function process(state: CachedBeaconStateElectra, pendingDeposit: electra.PendingDeposit): void {
    state.pendingDeposits.push(ssz.electra.PendingDeposit.toViewDU(pendingDeposit));
    state.depositBalanceToConsume = BigInt(amount);
    const cache = {isCompoundingValidatorArr: [], balances: undefined} as unknown as EpochTransitionCache;
    processPendingDeposits(state, cache);
  }

  it("does not create a validator with BLS withdrawal credentials", () => {
    const state = getState(false);
    process(state, deposit(false, BLS_WITHDRAWAL_PREFIX));

    expect(state.validators.length).toBe(0);
    expect(state.pendingDeposits.length).toBe(0);
  });

  it("does not create a validator with BLS withdrawal credentials for a legacy deposit", () => {
    const state = getState(false);
    process(state, deposit(true, BLS_WITHDRAWAL_PREFIX));

    expect(state.validators.length).toBe(0);
    expect(state.pendingDeposits.length).toBe(0);
  });

  it("creates a validator with execution withdrawal credentials", () => {
    const state = getState(false);
    process(state, deposit(false, ETH1_ADDRESS_WITHDRAWAL_PREFIX));

    expect(state.validators.length).toBe(1);
    expect(state.balances.get(0)).toBe(amount);
  });

  it("tops up an existing validator with BLS withdrawal credentials", () => {
    const state = getState(true);
    process(state, deposit(false, BLS_WITHDRAWAL_PREFIX));

    expect(state.validators.length).toBe(1);
    expect(state.balances.get(0)).toBe(MAX_EFFECTIVE_BALANCE + amount);
    expect(state.pendingDeposits.length).toBe(0);
  });
});

describe("pq processPendingDeposits with legacy deposits", () => {
  const genesisValidatorsRoot = new Uint8Array(32).fill(1);
  const config = createBeaconConfig(createChainForkConfig(getConfig(ForkName.pq)), genesisValidatorsRoot);
  // A BLS public key: its first 16 bytes are not zero, so a deposit for it is a legacy one
  const blsPubkey = new Uint8Array(48).fill(0xaa);
  const validatorIndex = 0;

  function withdrawalCredentials(address: number): Uint8Array {
    const credentials = new Uint8Array(32);
    credentials[0] = ETH1_ADDRESS_WITHDRAWAL_PREFIX;
    credentials.fill(address, 12);
    return credentials;
  }

  // With credentials, one active validator holds the key derived from `blsPubkey`
  function getState(credentials?: Uint8Array): CachedBeaconStateElectra {
    const state = ssz.pq.BeaconState.defaultValue();
    state.genesisValidatorsRoot = genesisValidatorsRoot;
    state.fork = {previousVersion: config.GLOAS_FORK_VERSION, currentVersion: config.PQ_FORK_VERSION, epoch: 0};
    if (credentials === undefined) {
      return createCachedBeaconState(
        ssz.pq.BeaconState.toViewDU(state),
        {config, pubkeyCache},
        {
          skipSyncPubkeys: false,
        }
      ) as unknown as CachedBeaconStateElectra;
    }
    state.validators.push({
      ...ssz.pq.Validator.defaultValue(),
      pubkey: computeDepositPubkey(blsPubkey),
      withdrawalCredentials: credentials,
      effectiveBalance: MAX_EFFECTIVE_BALANCE,
      exitEpoch: FAR_FUTURE_EPOCH,
      withdrawableEpoch: FAR_FUTURE_EPOCH,
    });
    state.balances.push(MAX_EFFECTIVE_BALANCE);
    state.inactivityScores.push(0);
    state.previousEpochParticipation.push(0);
    state.currentEpochParticipation.push(0);
    pubkeyCache.ensureCapacity(1);
    return createCachedBeaconState(
      ssz.pq.BeaconState.toViewDU(state),
      {config, pubkeyCache},
      {skipSyncPubkeys: false}
    ) as unknown as CachedBeaconStateElectra;
  }

  function legacyDeposit(credentials: Uint8Array, amount: number): electra.PendingDeposit {
    return {pubkey: blsPubkey, withdrawalCredentials: credentials, amount, signature: new Uint8Array(96), slot: 0};
  }

  function process(state: CachedBeaconStateElectra): void {
    const cache = {isCompoundingValidatorArr: [], balances: undefined} as unknown as EpochTransitionCache;
    processPendingDeposits(state, cache);
  }

  it("does not top up a validator with other withdrawal credentials", () => {
    const state = getState(withdrawalCredentials(0x77));
    const amount = 1_000_000_000;
    state.pendingDeposits.push(ssz.electra.PendingDeposit.toViewDU(legacyDeposit(withdrawalCredentials(0x11), amount)));
    state.depositBalanceToConsume = BigInt(amount);

    process(state);

    expect(state.validators.length).toBe(1);
    expect(state.balances.get(validatorIndex)).toBe(MAX_EFFECTIVE_BALANCE);
    expect(state.pendingDeposits.length).toBe(0);
  });

  it("tops up a validator with the same withdrawal credentials", () => {
    const credentials = withdrawalCredentials(0x11);
    const state = getState(credentials);
    const amount = 1_000_000_000;
    state.pendingDeposits.push(ssz.electra.PendingDeposit.toViewDU(legacyDeposit(credentials, amount)));
    state.depositBalanceToConsume = BigInt(amount);

    process(state);

    expect(state.balances.get(validatorIndex)).toBe(MAX_EFFECTIVE_BALANCE + amount);
    expect(state.pendingDeposits.length).toBe(0);
  });

  it("consumes churn like any other deposit", () => {
    const credentials = withdrawalCredentials(0x11);
    const state = getState(credentials);
    // Far above the churn limit of one epoch
    const amount = 10_000 * 1_000_000_000;
    state.pendingDeposits.push(ssz.electra.PendingDeposit.toViewDU(legacyDeposit(credentials, amount)));

    process(state);

    expect(state.balances.get(validatorIndex)).toBe(MAX_EFFECTIVE_BALANCE);
    expect(state.pendingDeposits.length).toBe(1);
    expect(state.depositBalanceToConsume).toBeGreaterThan(0n);
  });

  it("postpones a deposit after a legacy one that adds its validator", () => {
    const state = getState();
    const amount = 1_000_000_000;
    const credentials = withdrawalCredentials(0x11);
    state.pendingDeposits.push(ssz.electra.PendingDeposit.toViewDU(legacyDeposit(credentials, amount)));
    state.pendingDeposits.push(ssz.electra.PendingDeposit.toViewDU(legacyDeposit(credentials, amount)));
    state.depositBalanceToConsume = BigInt(2 * amount);

    process(state);

    // The first deposit adds a validator that exits at once, so the second one waits for it to be withdrawable
    expect(state.validators.length).toBe(1);
    expect(state.balances.get(0)).toBe(amount);
    expect(state.pendingDeposits.length).toBe(1);
  });
});
