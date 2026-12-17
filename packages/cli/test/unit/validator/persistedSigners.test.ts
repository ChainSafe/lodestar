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

describe("getSignersFromArgs / persisted signers", () => {
  const network = "sepolia";
  const localKey = interopSecretKey(0);
  const localPubkey = localKey.toPublicKey().toHex();
  const url = "https://user:password@signer:9000";
  const opts = {logger: getMockedLogger(), signal: new AbortController().signal};
  let args: IValidatorCliArgs & GlobalArgs;
  let backend: PersistedKeysBackend;
  let keystorePath: string;

  beforeEach(async () => {
    const dir = tmp.dirSync({unsafeCleanup: true});
    onTestFinished(() => dir.removeCallback());
    args = {network, dataDir: dir.name, disableKeystoresThreadPool: true} as IValidatorCliArgs & GlobalArgs;
    backend = new PersistedKeysBackend(getAccountPaths(args, network));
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
        `Validator ${localPubkey} has both a local keystore and a remote signer. Keep only one definition for this public key.`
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
});
