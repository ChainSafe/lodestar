import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";
import {routes} from "@lodestar/api";
import {parseProposerConfig} from "../../../src/util/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const testValue = {
  proposerConfig: {
    "0xa99a76ed7796f7be22d5b7e85deeb7c5677e88e511e0b337618f8c4eb61349b4bf2d153f649f7b53359fe8b94a38e44c": {
      graffiti: "graffiti",
      strictFeeRecipientCheck: true,
      feeRecipient: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      builder: {
        gasLimit: 60000000,
        selection: undefined,
        boostFactor: undefined,
      },
    },
    "0xa4855c83d868f772a579133d9f23818008417b743e8447e235d8eb78b1d8f8a9f63f98c551beb7de254400f89592314d": {
      graffiti: undefined,
      strictFeeRecipientCheck: undefined,
      feeRecipient: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      builder: {
        gasLimit: 35000000,
        selection: routes.validator.BuilderSelection.BuilderAlways,
        boostFactor: 18446744073709551615n,
        builders: [
          {url: "https://builder-a.example.com", minBid: 1000n},
          {url: "https://builder-a.example.com", authData: "0x0123", builderBoostFactor: 200n},
        ],
      },
    },
  },
  defaultConfig: {
    graffiti: "default graffiti",
    strictFeeRecipientCheck: true,
    feeRecipient: "0xcccccccccccccccccccccccccccccccccccccccc",
    builder: {
      gasLimit: 60000000,
      selection: routes.validator.BuilderSelection.MaxProfit,
      boostFactor: BigInt(50),
    },
  },
};

describe("validator / valid Proposer", () => {
  it("parse Valid proposer", () => {
    expect(parseProposerConfig(path.join(__dirname, "./proposerConfigs/validData.yaml"))).toEqual(testValue);
  });
});

describe("validator / invalid Proposer", () => {
  it("should throw error", () => {
    expect(() => parseProposerConfig(path.join(__dirname, "./proposerConfigs/invalidData.yaml"))).toThrow();
  });

  it("should throw on duplicate builder entries", () => {
    expect(() => parseProposerConfig(path.join(__dirname, "./proposerConfigs/duplicateBuilders.yaml"))).toThrow(
      /Duplicate builder entry/
    );
  });

  describe("invalid gas_limit", () => {
    let tmpDir: string | undefined;

    afterEach(() => {
      if (tmpDir !== undefined) {
        fs.rmSync(tmpDir, {recursive: true, force: true});
        tmpDir = undefined;
      }
    });

    it.each([
      ["empty", `""`],
      ["zero", `"0"`],
      ["negative", `"-1"`],
      ["fractional", `"1.5"`],
      ["fractional rounding to int (quoted)", `"30000000.000000001"`],
      ["fractional rounding to int (unquoted)", "30000000.000000001"],
      ["trailing .0", `"30000000.0"`],
      ["scientific notation", `"1e7"`],
      ["hex", `"0x10"`],
      ["above max safe integer", `"9007199254740992"`],
      ["fractional rounding to max safe integer", `"9007199254740991.4"`],
    ])("should reject %s gas_limit", (_label, rawGasLimit) => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "proposer-config-"));
      const configPath = path.join(tmpDir, "proposer.yaml");
      fs.writeFileSync(configPath, `default_config:\n  builder:\n    gas_limit: ${rawGasLimit}\n`);

      expect(() => parseProposerConfig(configPath)).toThrow("gas_limit must be a positive integer");
    });
  });
});
