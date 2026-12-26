import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {PersistedKeysBackend} from "../../../../../src/cmds/validator/keymanager/persistedKeys.js";

describe("PersistedKeysBackend", () => {
  let tmpDir: string;
  let backend: PersistedKeysBackend;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lodestar-persisted-keys-"));
    const dir = (name: string): string => {
      const dirpath = path.join(tmpDir, name);
      fs.mkdirSync(dirpath);
      return dirpath;
    };
    backend = new PersistedKeysBackend({
      keystoresDir: dir("keystores"),
      secretsDir: dir("secrets"),
      remoteKeysDir: dir("remoteKeys"),
      proposerDir: dir("proposer"),
    });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  it("deletes a keystore persisted under a mixed-case pubkey", () => {
    const mixedCasePubkey = `0x${"Ab".repeat(48)}`;
    const keystoreDir = path.join(tmpDir, "keystores", mixedCasePubkey);
    fs.mkdirSync(keystoreDir);
    fs.writeFileSync(path.join(keystoreDir, "voting-keystore.json"), "{}");
    fs.writeFileSync(path.join(tmpDir, "secrets", mixedCasePubkey), "password");

    expect(backend.deleteKeystore(mixedCasePubkey.toLowerCase())).toBe(true);
    expect(fs.existsSync(keystoreDir)).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "secrets", mixedCasePubkey))).toBe(false);
  });
});
