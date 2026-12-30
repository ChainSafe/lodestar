import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {DeleteRemoteKeyStatus} from "@lodestar/api/keymanager";
import {SignerType, Validator} from "@lodestar/validator";
import {KeymanagerApi} from "../../../../../src/cmds/validator/keymanager/impl.js";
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

  it("deletes a mixed-case remote signer, its duties and its persisted definition", async () => {
    const pubkey = `0x${"Ab".repeat(48)}`;
    const key = pubkey.toLowerCase();
    const url = "http://localhost:9000";
    backend.writeRemoteKey({pubkey, url, persistIfDuplicate: false});
    const signers = new Map([[key, {type: SignerType.Remote, pubkey, url}]]);
    const validator = {
      validatorStore: {
        getSigner: (pubkey: string) => signers.get(pubkey),
        removeSigner: (pubkey: string) => signers.delete(pubkey),
      },
      removeDutiesForKey: vi.fn(),
    } as unknown as Validator;
    const api = new KeymanagerApi(validator, backend, new AbortController().signal);

    const result = await api.deleteRemoteKeys({pubkeys: [`0x${"aB".repeat(48)}`]});

    expect(result.data).toEqual([{status: DeleteRemoteKeyStatus.deleted}]);
    expect(signers.has(key)).toBe(false);
    expect(validator.removeDutiesForKey).toHaveBeenCalledWith(key);
    expect(backend.readAllRemoteKeys()).toEqual([]);
  });
});
