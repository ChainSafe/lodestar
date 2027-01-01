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
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  it("deletes a proposer config persisted under a mixed-case pubkey", () => {
    const pubkey = `0x${"Ab".repeat(48)}`;
    fs.writeFileSync(path.join(tmpDir, "proposer", pubkey), "{}");

    backend.deleteProposerConfig(pubkey.toLowerCase());

    expect(backend.readProposerConfigs()).toEqual({});
  });

  it("replaces a mixed-case proposer config with only the lowercase file", () => {
    const pubkey = `0x${"Ab".repeat(48)}`;
    const key = pubkey.toLowerCase();
    fs.writeFileSync(path.join(tmpDir, "proposer", pubkey), "{}");

    backend.writeProposerConfig(key, {graffiti: "updated"});

    expect(backend.readProposerConfigs()).toEqual({[key]: {graffiti: "updated"}});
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

  it("deletes all remote key spellings with one directory scan across deletes and writes", () => {
    const remoteKeysDir = path.join(tmpDir, "remoteKeys");
    const mixedCase = `0x${"Ab".repeat(48)}`;
    const other = `0x${"Cd".repeat(48)}`;
    const added = `0x${"Ef".repeat(48)}`;
    const url = "http://localhost:9000";
    for (const pubkey of [mixedCase, mixedCase.toLowerCase(), other]) {
      fs.writeFileSync(path.join(remoteKeysDir, pubkey), JSON.stringify({pubkey, url}));
    }
    const readdir = vi.spyOn(fs, "readdirSync");

    expect(backend.deleteRemoteKey(mixedCase.toLowerCase()), "key with two spellings").toBe(true);
    expect(backend.deleteRemoteKey(other.toLowerCase()), "second legacy key").toBe(true);
    backend.writeRemoteKey({pubkey: added, url, persistIfDuplicate: false});
    expect(backend.deleteRemoteKey(added.toLowerCase()), "key added after the scan").toBe(true);

    expect(readdir).toHaveBeenCalledOnce();
    expect(fs.readdirSync(remoteKeysDir)).toEqual([]);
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
