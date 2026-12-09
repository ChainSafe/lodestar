import {createChainForkConfig} from "@lodestar/config";
import {mainnetChainConfig} from "@lodestar/config/configs";
import {networksChainConfig} from "@lodestar/config/networks";
import {describe, expect, it} from "vitest";
import {beaconChain} from "../src/beacon-chain.js";
import {configureNativeChain} from "../src/test-utils.js";

describe("beaconChain.configure", () => {
  describe.each([
    {field: "FULU_FORK_EPOCH", override: (value: number) => ({FULU_FORK_EPOCH: value})},
    {field: "HEZE_FORK_EPOCH", override: (value: number) => ({HEZE_FORK_EPOCH: value})},
    {
      field: "BLOB_SCHEDULE.EPOCH",
      override: (value: number) => ({BLOB_SCHEDULE: [{EPOCH: value, MAX_BLOBS_PER_BLOCK: 9}]}),
    },
    {
      field: "BLOB_SCHEDULE.MAX_BLOBS_PER_BLOCK",
      override: (value: number) => ({BLOB_SCHEDULE: [{EPOCH: 0, MAX_BLOBS_PER_BLOCK: value}]}),
    },
  ])("$field", ({override}) => {
    it.each([0, 2 ** 32, Number.MAX_SAFE_INTEGER, Infinity])("accepts %s", (value) => {
      const config = {...mainnetChainConfig, ...override(value)};
      expect(() => configureNativeChain(config, new Uint8Array(32))).not.toThrow();
    });

    it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, 2 ** 64, -Infinity, NaN])("rejects %s", (value) => {
      const config = {...mainnetChainConfig, ...override(value)};
      expect(() => configureNativeChain(config, new Uint8Array(32))).toThrow("InvalidChainConfigFieldValue");
    });
  });

  it("accepts a four-byte Heze fork version", () => {
    const config = {...mainnetChainConfig, HEZE_FORK_VERSION: new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd])};
    expect(() => configureNativeChain(config, new Uint8Array(32))).not.toThrow();
  });

  it.each([0, 3, 5])("rejects a Heze fork version of length %s", (length) => {
    const config = {...mainnetChainConfig, HEZE_FORK_VERSION: new Uint8Array(length)};
    expect(() => configureNativeChain(config, new Uint8Array(32))).toThrow("InvalidVersionLength");
  });

  describe("SLOT_DURATION_MS", () => {
    it.each([1000, 5000, 10000, 24000])("accepts %s ms", (value) => {
      const config = {...mainnetChainConfig, SLOT_DURATION_MS: value};
      expect(() => configureNativeChain(config, new Uint8Array(32))).not.toThrow();
    });

    it.each([0, 1, 1500, Infinity])("rejects %s ms", (value) => {
      const config = {...mainnetChainConfig, SLOT_DURATION_MS: value};
      expect(() => configureNativeChain(config, new Uint8Array(32))).toThrow("InvalidSlotDuration");
    });

    it.each([-1000, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN])("rejects invalid integer %s", (value) => {
      const config = {...mainnetChainConfig, SLOT_DURATION_MS: value};
      expect(() => configureNativeChain(config, new Uint8Array(32))).toThrow("InvalidChainConfigFieldValue");
    });
  });

  it.each([0, 31, 33])("rejects a genesis validators root of length %s", (length) => {
    expect(() => configureNativeChain(mainnetChainConfig, new Uint8Array(length))).toThrow(
      "InvalidGenesisValidatorsRootLength"
    );
  });

  it("accepts an identical config again and rejects a different one", () => {
    configureNativeChain(mainnetChainConfig);
    expect(() => beaconChain.configure({...mainnetChainConfig}, new Uint8Array(32))).not.toThrow();
    expect(() => beaconChain.configure(mainnetChainConfig, new Uint8Array(32).fill(1))).toThrow(
      "BeaconChainConfigMismatch"
    );
    expect(() => beaconChain.configure({...mainnetChainConfig, FULU_FORK_EPOCH: 1}, new Uint8Array(32))).toThrow(
      "BeaconChainConfigMismatch"
    );
  });

  it("compares the normalized slot duration when checking a repeat configure", () => {
    const {SLOT_DURATION_MS: _, ...withoutSlotDuration} = mainnetChainConfig;
    configureNativeChain(withoutSlotDuration);
    expect(() => beaconChain.configure(mainnetChainConfig, new Uint8Array(32))).not.toThrow();
    expect(() =>
      beaconChain.configure({...mainnetChainConfig, SECONDS_PER_SLOT: 6, SLOT_DURATION_MS: 6000}, new Uint8Array(32))
    ).toThrow("BeaconChainConfigMismatch");
  });

  it("keeps the stored config when a repeat configure fails to parse", () => {
    configureNativeChain(mainnetChainConfig);
    expect(() => beaconChain.configure({...mainnetChainConfig, FULU_FORK_EPOCH: -1}, new Uint8Array(32))).toThrow(
      "InvalidChainConfigFieldValue"
    );
    expect(() => beaconChain.configure(mainnetChainConfig, new Uint8Array(32))).not.toThrow();
    expect(() => beaconChain.configure(mainnetChainConfig, new Uint8Array(32).fill(1))).toThrow(
      "BeaconChainConfigMismatch"
    );
  });

  it("accepts a different config after resetConfig", () => {
    configureNativeChain(mainnetChainConfig);
    beaconChain.resetConfig();
    expect(() => beaconChain.configure(mainnetChainConfig, new Uint8Array(32).fill(1))).not.toThrow();
  });

  describe("CONFIG_NAME length", () => {
    const maxName = "n".repeat(64);

    it("accepts a 64-byte name and treats a different 64-byte name as a mismatch", () => {
      configureNativeChain({...mainnetChainConfig, CONFIG_NAME: maxName});
      expect(() =>
        beaconChain.configure({...mainnetChainConfig, CONFIG_NAME: maxName}, new Uint8Array(32))
      ).not.toThrow();
      expect(() =>
        beaconChain.configure({...mainnetChainConfig, CONFIG_NAME: `${maxName.slice(0, 63)}x`}, new Uint8Array(32))
      ).toThrow("BeaconChainConfigMismatch");
    });

    it("rejects a 65-byte name instead of truncating it", () => {
      beaconChain.resetConfig();
      expect(() =>
        beaconChain.configure({...mainnetChainConfig, CONFIG_NAME: `${maxName}x`}, new Uint8Array(32))
      ).toThrow();
      configureNativeChain(mainnetChainConfig);
    });
  });

  describe("BLOB_SCHEDULE length", () => {
    const schedule = (length: number) => Array.from({length}, (_, i) => ({EPOCH: i, MAX_BLOBS_PER_BLOCK: i + 1}));

    it("accepts 16 entries and treats a shorter schedule as a mismatch", () => {
      configureNativeChain({...mainnetChainConfig, BLOB_SCHEDULE: schedule(16)});
      expect(() =>
        beaconChain.configure({...mainnetChainConfig, BLOB_SCHEDULE: schedule(16)}, new Uint8Array(32))
      ).not.toThrow();
      expect(() =>
        beaconChain.configure({...mainnetChainConfig, BLOB_SCHEDULE: schedule(15)}, new Uint8Array(32))
      ).toThrow("BeaconChainConfigMismatch");
    });

    it("rejects 17 entries", () => {
      beaconChain.resetConfig();
      expect(() =>
        beaconChain.configure({...mainnetChainConfig, BLOB_SCHEDULE: schedule(17)}, new Uint8Array(32))
      ).toThrow("BlobScheduleTooLong");
      configureNativeChain(mainnetChainConfig);
    });
  });

  for (const [name, chainConfig] of Object.entries(networksChainConfig)) {
    if (chainConfig.PRESET_BASE !== mainnetChainConfig.PRESET_BASE) continue;

    it(`parses ${name}`, () => {
      const config = createChainForkConfig(
        name === "ephemery"
          ? {...chainConfig, DEPOSIT_CHAIN_ID: 39438000, DEPOSIT_NETWORK_ID: 39438000, MIN_GENESIS_TIME: 1638471600}
          : chainConfig
      );
      expect(() => configureNativeChain(config, new Uint8Array(32))).not.toThrow();
    });
  }
});
