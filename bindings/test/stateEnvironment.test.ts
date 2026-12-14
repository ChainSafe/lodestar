import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {Worker} from "node:worker_threads";
import {computeDomain} from "@lodestar/state-transition";
import {ssz} from "@lodestar/types";
import {describe, expect, it} from "vitest";
import {beaconChain} from "../src/beacon-chain.js";
import {SecretKey} from "../src/blst.js";
import bindings from "../src/index.js";
import {pubkeyCache} from "../src/pubkeys.js";
import {configureNativeChain} from "../src/test-utils.js";
import type {EnvironmentScenario} from "./fixtures/stateEnvironment.js";
import {createStfState, stfConfig} from "./stfFixture.js";

function createState() {
  configureNativeChain(stfConfig);
  bindings.pubkeys.ensureCapacity(16);
  const bytes = ssz.fulu.BeaconState.serialize(createStfState());
  return {bytes, state: bindings.BeaconStateView.createFromBytes(bytes)};
}

function signedExit() {
  const seed = new Uint8Array(32);
  seed[0] = 1;
  const message = {epoch: stfConfig.FULU_FORK_EPOCH, validatorIndex: 0};
  const domain = computeDomain(new Uint8Array([4, 0, 0, 0]), stfConfig.CAPELLA_FORK_VERSION, new Uint8Array(32));
  const signingRoot = ssz.phase0.SigningData.hashTreeRoot({
    domain,
    objectRoot: ssz.phase0.VoluntaryExit.hashTreeRoot(message),
  });
  return {message, signature: SecretKey.fromKeygen(seed).sign(signingRoot).toBytes()};
}

describe("state environment ownership", () => {
  it("creates states with the configured chain config", () => {
    bindings.pubkeys.ensureCapacity(16);
    const bytes = ssz.fulu.BeaconState.serialize(createStfState());
    configureNativeChain(stfConfig, new Uint8Array(32).fill(1));
    expect(bindings.BeaconStateView.createFromBytes(bytes).getVoluntaryExitValidity(signedExit(), true)).toBe(
      "invalid_signature"
    );
    configureNativeChain(stfConfig);
    expect(bindings.BeaconStateView.createFromBytes(bytes).getVoluntaryExitValidity(signedExit(), true)).toBe("valid");
  });

  it("throws when creating a state before the chain is configured", () => {
    beaconChain.resetConfig();
    expect(() => bindings.BeaconStateView.createFromBytes(ssz.fulu.BeaconState.serialize(createStfState()))).toThrow(
      "BeaconChainNotConfigured"
    );
  });

  it("copies configuration inputs for states and their descendants", () => {
    const chainConfig = {...stfConfig, CAPELLA_FORK_VERSION: stfConfig.CAPELLA_FORK_VERSION.slice()};
    const genesisRoot = new Uint8Array(32);
    configureNativeChain(chainConfig, genesisRoot);
    bindings.pubkeys.ensureCapacity(16);
    const bytes = ssz.fulu.BeaconState.serialize(createStfState());
    const state = bindings.BeaconStateView.createFromBytes(bytes);
    const exit = signedExit();
    expect(state.getVoluntaryExitValidity(exit, true)).toBe("valid");
    chainConfig.FULU_FORK_EPOCH = Infinity;
    chainConfig.CAPELLA_FORK_VERSION.fill(255);
    genesisRoot.fill(1);

    expect(state.getVoluntaryExitValidity(exit, true)).toBe("valid");
    expect(bindings.BeaconStateView.createFromBytes(bytes).getVoluntaryExitValidity(exit, true)).toBe("valid");
    const loaded = state.loadOtherState(bytes);
    const advanced = state.processSlots(state.slot + 1);
    expect(loaded.forkSeq).toBe(6);
    expect(advanced.forkSeq).toBe(6);
    expect(loaded.getVoluntaryExitValidity(exit, true)).toBe("valid");
    expect(advanced.getVoluntaryExitValidity(exit, true)).toBe("valid");
  });

  it("copies the genesis root before configuration getters can detach it", () => {
    const genesisRoot = new Uint8Array(32);
    configureNativeChain(
      Object.defineProperty({...stfConfig}, "CONFIG_NAME", {
        get() {
          structuredClone(genesisRoot, {transfer: [genesisRoot.buffer]});
          return "detached-root";
        },
      }),
      genesisRoot
    );
    expect(genesisRoot.byteLength).toBe(0);
    bindings.pubkeys.ensureCapacity(16);
    const state = bindings.BeaconStateView.createFromBytes(ssz.fulu.BeaconState.serialize(createStfState()));
    expect(state.getVoluntaryExitValidity(signedExit(), true)).toBe("valid");
  });

  it("keeps the configured chain config when a later configure fails", () => {
    const {bytes} = createState();
    expect(() => beaconChain.configure({...stfConfig, BLOB_SCHEDULE: [{}]}, new Uint8Array(32))).toThrow(
      "NumberExpected"
    );
    const state = bindings.BeaconStateView.createFromBytes(bytes);
    expect(state.getVoluntaryExitValidity(signedExit(), true)).toBe("valid");
  });

  it("keeps the chain config when the pubkey cache is reset", () => {
    const {bytes} = createState();
    pubkeyCache.reset();
    expect(pubkeyCache.size).toBe(0);
    expect(() => beaconChain.configure({...stfConfig}, new Uint8Array(32))).not.toThrow();
    expect(() => beaconChain.configure(stfConfig, new Uint8Array(32).fill(1))).toThrow("BeaconChainConfigMismatch");
    bindings.pubkeys.ensureCapacity(16);
    const state = bindings.BeaconStateView.createFromBytes(bytes);
    expect(state.getVoluntaryExitValidity(signedExit(), true)).toBe("valid");
  });

  it("keeps the chain config across a pubkeys file save and load", () => {
    const {bytes} = createState();
    const pkixPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "beacon-chain-")), "pubkeys.pkix");
    try {
      pubkeyCache.save(pkixPath);
      const size = pubkeyCache.size;
      pubkeyCache.reset();
      pubkeyCache.load(pkixPath, 16);
      expect(pubkeyCache.size).toBe(size);
      expect(() => beaconChain.configure({...stfConfig}, new Uint8Array(32))).not.toThrow();
      expect(() => beaconChain.configure(stfConfig, new Uint8Array(32).fill(1))).toThrow("BeaconChainConfigMismatch");
      const state = bindings.BeaconStateView.createFromBytes(bytes);
      expect(state.getVoluntaryExitValidity(signedExit(), true)).toBe("valid");
    } finally {
      fs.rmSync(path.dirname(pkixPath), {force: true, recursive: true});
    }
  });

  it("rejects a runtime preset that differs from the compiled preset", () => {
    expect(() => configureNativeChain({...stfConfig, PRESET_BASE: "minimal"})).toThrow("PresetMismatch");
  });

  it.each([0, 6001])("rejects unrepresentable slot duration %s", (duration) => {
    const config = {...stfConfig, SECONDS_PER_SLOT: 12, SLOT_DURATION_MS: duration};
    expect(() => configureNativeChain(config)).toThrow("InvalidSlotDuration");
  });

  it("isolates worker configuration and metrics from the main environment", {timeout: 20_000}, async () => {
    const {state} = createState();
    bindings.metrics.init();
    bindings.metrics.registerLocalValidator(1);
    const metrics = bindings.metrics.scrapeMetrics();
    const expectedRoot = state.processSlots(state.slot + 33).hashTreeRoot();
    const beforeWorker = bindings.metrics.scrapeMetrics();
    expect(beforeWorker).toMatch(/validator_monitor_prev_epoch_on_chain_balance [1-9]\d*/);
    const root = await runWorker<Uint8Array>("isolated metrics");
    expect(root).toEqual(expectedRoot);
    // GC during the worker await can release native states in the main environment.
    const pmtMetrics = /^(?:# (?:HELP|TYPE) )?lodestar_pmt_.*\n/gm;
    expect(bindings.metrics.scrapeMetrics().replace(pmtMetrics, "")).toBe(beforeWorker.replace(pmtMetrics, ""));
    expect(state.getVoluntaryExitValidity(signedExit(), true)).toBe("valid");
    expect(state.processSlots(state.slot + 33).hashTreeRoot()).toEqual(expectedRoot);
    expect(metrics).toContain("stfn_epoch_transition");
    bindings.metrics.unregisterLocalValidator(1);
  });

  it("runs simultaneous epoch transitions in independent workers", {timeout: 20_000}, async () => {
    const {state} = createState();
    const expectedRoot = state.processSlots(state.slot + 1).hashTreeRoot();
    const roots = await Promise.all(Array.from({length: 3}, () => runWorker<Uint8Array>("epoch transitions")));
    for (const [index, root] of roots.entries()) {
      expect(root, `worker ${index}`).toEqual(expectedRoot);
    }
  });

  it("allocates an independent bounded tree pool for each worker", async () => {
    const {state} = createState();
    const previousCapacity = process.env.LODESTAR_Z_NODE_POOL_CAPACITY;
    process.env.LODESTAR_Z_NODE_POOL_CAPACITY = "0";
    try {
      const code = await runWorker<string>("pool exhaustion");
      expect(code).toBe("PoolExhausted");
      expect(state.processSlots(state.slot + 1).slot).toBe(state.slot + 1);
    } finally {
      if (previousCapacity === undefined) {
        Reflect.deleteProperty(process.env, "LODESTAR_Z_NODE_POOL_CAPACITY");
      } else {
        process.env.LODESTAR_Z_NODE_POOL_CAPACITY = previousCapacity;
      }
    }
  });

  it("uses a distinct historical metrics prefix", async () => {
    const metrics = await runWorker<string>("historical metrics");
    expect(metrics).toContain("lodestar_historical_state_stfn_epoch_transition_seconds");
    expect(metrics).not.toContain("\nlodestar_stfn_");
  });

  it("rejects a changed metrics prefix after initialization", () => {
    bindings.metrics.init();
    expect(() => bindings.metrics.init({historical: true})).toThrow("MetricsAlreadyInitialized");
  });
});

function runWorker<T>(scenario: EnvironmentScenario): Promise<T> {
  return new Promise((resolve, reject) => {
    let result: T;
    const worker = new Worker(new URL("./fixtures/stateEnvironment.ts", import.meta.url), {
      execArgv: ["--import", "tsx"],
      workerData: scenario,
    });
    worker.on("message", (message: T) => {
      result = message;
    });
    worker.on("error", reject);
    worker.on("exit", (code) => (code === 0 ? resolve(result) : reject(new Error(`Worker exited with code ${code}`))));
  });
}
