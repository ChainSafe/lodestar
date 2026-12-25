import fs from "node:fs";
import path from "node:path";
import tmp from "tmp";
import {beforeEach, describe, expect, it, onTestFinished} from "vitest";
import {interopSecretKey} from "@lodestar/state-transition";
import {getKeystoresStr} from "@lodestar/test-utils";
import {SignerType} from "@lodestar/validator";
import {PersistedKeysBackend} from "../../../src/cmds/validator/keymanager/persistedKeys.js";
import type {IValidatorCliArgs} from "../../../src/cmds/validator/options.js";
import {getAccountPaths} from "../../../src/cmds/validator/paths.js";
import {getSignerPubkeyHex, getSignersFromArgs} from "../../../src/cmds/validator/signers/index.js";
import type {GlobalArgs} from "../../../src/options/index.js";
import {YargsError} from "../../../src/util/errors.js";
import {unlockFilepath} from "../../../src/util/lockfile.js";
import {getMockedLogger} from "../../utils/loggerMock.js";

describe("getSignersFromArgs / validator key sources", () => {
  const network = "sepolia";
  const localKey = interopSecretKey(0);
  const localPubkey = localKey.toPublicKey().toHex();
  const url = "https://user:password@signer:9000";
  const opts = {logger: getMockedLogger(), signal: new AbortController().signal};
  let args: IValidatorCliArgs & GlobalArgs;
  let backend: PersistedKeysBackend;
  let keystorePath: string;
  let passwordPath: string;

  beforeEach(async () => {
    opts.logger.warn.mockClear();
    const dir = tmp.dirSync({unsafeCleanup: true});
    onTestFinished(() => dir.removeCallback());
    args = {network, dataDir: dir.name, disableKeystoresThreadPool: true} as IValidatorCliArgs & GlobalArgs;
    const paths = getAccountPaths(args, network);
    backend = new PersistedKeysBackend(paths);
    passwordPath = path.join(paths.secretsDir, localPubkey);
    const password = "test-password";
    const [keystoreStr] = await getKeystoresStr(password, [localKey.toHex()]);
    backend.writeKeystore({keystoreStr, password, lockBeforeWrite: false, persistIfDuplicate: false});
    keystorePath = backend.readAllKeystores()[0].keystorePath;
    onTestFinished(() => unlockFilepath(keystorePath));
  });

  it.each([localPubkey, `0x${localPubkey.slice(2).toUpperCase()}`])(
    "rejects a remote definition for local key %s and loads it after the conflict is resolved",
    async (pubkey) => {
      backend.writeRemoteKey({pubkey, url, persistIfDuplicate: false});

      const result = getSignersFromArgs(args, network, opts);
      await expect(result).rejects.toThrow(YargsError);
      await expect(result).rejects.toThrow(
        `Validator ${localPubkey} appears in both persisted keystores and persisted remote keys. ` +
          `Conflicting files: ${keystorePath}, ${path.join(getAccountPaths(args, network).remoteKeysDir, pubkey)}. ` +
          "Keep only one definition for this public key."
      );

      // The CLI releases locks on exit, but this test retries in the same process.
      unlockFilepath(keystorePath);
      backend.deleteRemoteKey(pubkey);
      const signers = await getSignersFromArgs(args, network, opts);
      expect(signers.map(getSignerPubkeyHex)).toEqual([localPubkey]);
    }
  );

  it("loads distinct local and remote keys together", async () => {
    const pubkey = interopSecretKey(1).toPublicKey().toHex();
    backend.writeRemoteKey({pubkey, url, persistIfDuplicate: false});

    const signers = await getSignersFromArgs(args, network, opts);
    expect(signers.map(getSignerPubkeyHex)).toEqual([localPubkey, pubkey]);
    expect(signers[0].type).toBe(SignerType.Local);
    expect(signers[1]).toEqual({type: SignerType.Remote, pubkey, url});
  });

  it("keeps a persisted remote pubkey as written and deletes it by either case", async () => {
    const key = interopSecretKey(1).toPublicKey().toHex();
    const pubkey = `0x${key.slice(2).toUpperCase()}`;
    backend.writeRemoteKey({pubkey, url, persistIfDuplicate: false});

    const signers = await getSignersFromArgs(args, network, opts);
    expect(signers[1]).toEqual({type: SignerType.Remote, pubkey, url});
    expect(signers.map(getSignerPubkeyHex)).toEqual([localPubkey, key]);

    expect(backend.deleteRemoteKey(key)).toBe(true);
    expect(backend.readAllRemoteKeys()).toEqual([]);
    expect(backend.deleteRemoteKey(key)).toBe(false);
  });

  it("combines imported keystores, mnemonic and explicit remote keys, without interop keys", async () => {
    const remote = interopSecretKey(2).toPublicKey().toHex();
    args.importKeystores = [keystorePath];
    args.importKeystoresPassword = passwordPath;
    args.fromMnemonic = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    args.mnemonicIndexes = [0, 0];
    args.interopIndexes = [1, 1];
    args["externalSigner.urls"] = [url];
    args["externalSigner.pubkeys"] = [remote, remote];

    const signers = await getSignersFromArgs(args, network, opts);
    expect(signers).toHaveLength(3);
    expect(signers.map(getSignerPubkeyHex)).toEqual(expect.arrayContaining([localPubkey, remote]));
    expect(signers.map(getSignerPubkeyHex)).not.toContain(interopSecretKey(1).toPublicKey().toHex());
    expect(new Set(signers.map(getSignerPubkeyHex)).size).toBe(3);
    expect(opts.logger.warn).toHaveBeenCalledTimes(2);
    expect(opts.logger.warn.mock.calls.map(([, context]) => context)).toEqual([
      expect.objectContaining({source: "--fromMnemonic"}),
      {source: "--externalSigner.pubkeys", pubkey: remote, url: "https://signer:9000"},
    ]);
  });

  it("warns and loads a key only once when two imported files contain it", async () => {
    const copy = path.join(path.dirname(keystorePath), "copy.json");
    fs.copyFileSync(keystorePath, copy);
    onTestFinished(() => unlockFilepath(copy));
    args.importKeystores = [keystorePath, copy];
    args.importKeystoresPassword = passwordPath;

    const signers = await getSignersFromArgs(args, network, opts);
    expect(signers.map(getSignerPubkeyHex)).toEqual([localPubkey]);
    expect(opts.logger.warn).toHaveBeenCalledExactlyOnceWith("Ignoring duplicate validator key", {
      source: "--importKeystores",
      pubkey: localPubkey,
    });
  });

  it("checks imported keystores against explicitly configured remote keys", async () => {
    args.importKeystores = [keystorePath];
    args.importKeystoresPassword = passwordPath;
    args["externalSigner.urls"] = [url];
    args["externalSigner.pubkeys"] = [`0x${localPubkey.slice(2).toUpperCase()}`];

    await expect(getSignersFromArgs(args, network, opts)).rejects.toThrow(localPubkey);
  });

  it("checks for the same validator in two local sources", async () => {
    args.importKeystores = [keystorePath];
    args.importKeystoresPassword = passwordPath;
    args.interopIndexes = [0];

    await expect(getSignersFromArgs(args, network, opts)).rejects.toThrow(localPubkey);
  });

  it("does not activate persisted keys when an explicit source is empty", async () => {
    args.importKeystores = [path.dirname(passwordPath)];
    args.importKeystoresPassword = passwordPath;
    expect(await getSignersFromArgs(args, network, opts)).toEqual([]);
  });
});
