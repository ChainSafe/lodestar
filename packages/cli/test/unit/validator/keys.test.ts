import fs from "node:fs";
import path from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {importKeystoreDefinitionsFromExternalDir} from "../../../src/cmds/validator/signers/importExternalKeystores.js";
import {getMockedLogger} from "../../utils/loggerMock.js";

describe("validator / signers / importKeystoreDefinitionsFromExternalDir", () => {
  let tmpDir: string;

  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, {recursive: true});
  });

  it("should filter out deposit data files", () => {
    tmpDir = fs.mkdtempSync("cli-keystores-import-test");

    // Populate dir
    const keystoreFilenames = ["keystore-m_12381_3600_0_0_0-1642090404.json", "key_0.json", "keystore.json"];
    const keystoreNestedFilepaths = keystoreFilenames.map((filename) => path.join("dir1", "dir2", filename));
    const toReadFilepaths = [...keystoreFilenames, ...keystoreNestedFilepaths].map(inTmp);
    const toIgnoreFilepaths = ["deposit_data-1642090404.json", "password.txt"].map(inTmp);

    for (const filepath of [...toReadFilepaths, ...toIgnoreFilepaths]) {
      fs.mkdirSync(path.dirname(filepath), {recursive: true});
      fs.writeFileSync(filepath, "{}");
    }

    const password = "12345678";
    const definitions = importKeystoreDefinitionsFromExternalDir({
      keystoresPath: [tmpDir],
      password,
      logger: getMockedLogger(),
    });

    expect(definitions.map((def) => def.keystorePath).sort()).toEqual(toReadFilepaths.sort());
  });

  it("loads a keystore only once when both its directory and file are selected", () => {
    tmpDir = fs.mkdtempSync("cli-keystores-import-test");
    const keystorePath = inTmp("keystore.json");
    fs.writeFileSync(keystorePath, "{}");
    const logger = getMockedLogger();

    const definitions = importKeystoreDefinitionsFromExternalDir({
      keystoresPath: [tmpDir, keystorePath],
      password: "test",
      logger,
    });
    expect(definitions).toEqual([{keystorePath, password: "test"}]);
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith("Ignoring duplicate keystore paths", {
      source: "--importKeystores",
      duplicates: 1,
    });
  });

  function inTmp(filepath: string): string {
    return path.join(tmpDir, filepath);
  }
});
