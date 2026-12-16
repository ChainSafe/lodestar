import path from "node:path";
import tmp from "tmp";
import {beforeEach, describe, expect, it, onTestFinished, vi} from "vitest";
import {interopSecretKey} from "@lodestar/state-transition";
import {getKeystoresStr} from "@lodestar/test-utils";
import * as validator from "@lodestar/validator";
import {SignerType} from "@lodestar/validator";
import {PersistedKeysBackend} from "../../../src/cmds/validator/keymanager/persistedKeys.js";
import type {IValidatorCliArgs} from "../../../src/cmds/validator/options.js";
import {getAccountPaths} from "../../../src/cmds/validator/paths.js";
import {getSignerPubkeyHex, getSignersFromArgs} from "../../../src/cmds/validator/signers/index.js";
import type {GlobalArgs} from "../../../src/options/index.js";
import {unlockFilepath} from "../../../src/util/lockfile.js";
import {getMockedLogger} from "../../utils/loggerMock.js";

vi.mock("@lodestar/validator", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@lodestar/validator")>();
  return {
    ...actual,
    externalSignerGetKeys: vi.fn(),
  };
});

const externalSignerGetKeysMock = vi.mocked(validator.externalSignerGetKeys);

function pubkeyHex(index: number): string {
  return interopSecretKey(index).toPublicKey().toHex();
}

describe("getSignersFromArgs / source selection", () => {
  const network = "sepolia";
  const signal = new AbortController().signal;
  const logger = getMockedLogger();
  const url = "http://signer:9000";
  const baseArgs = {network} as IValidatorCliArgs & GlobalArgs;
  const sources = {
    importKeystores: {importKeystores: ["unused"], importKeystoresPassword: "unused"},
    fromMnemonic: {fromMnemonic: "unused"},
    interopIndexes: {interopIndexes: [0]},
    "externalSigner.pubkeys": {"externalSigner.pubkeys": [pubkeyHex(1)]},
    "externalSigner.fetch": {"externalSigner.fetch": true},
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ["importKeystores", "fromMnemonic"],
    ["importKeystores", "interopIndexes"],
    ["fromMnemonic", "interopIndexes"],
    ["importKeystores", "externalSigner.pubkeys"],
    ["importKeystores", "externalSigner.fetch"],
    ["fromMnemonic", "externalSigner.pubkeys"],
    ["fromMnemonic", "externalSigner.fetch"],
    ["externalSigner.pubkeys", "externalSigner.fetch"],
  ] as const)("rejects --%s with --%s before loading keys", async (first, second) => {
    const args = {...baseArgs, ...sources[first], ...sources[second], "externalSigner.urls": [url]};
    await expect(getSignersFromArgs(args, network, {logger, signal})).rejects.toThrow(
      `Cannot combine --${first} and --${second}`
    );
    expect(externalSignerGetKeysMock).not.toHaveBeenCalled();
  });

  it.each([false, true])("uses explicit remote pubkeys with interop enabled=%s", async (interop) => {
    const args = {
      ...baseArgs,
      "externalSigner.urls": [url],
      "externalSigner.pubkeys": [pubkeyHex(1)],
      interopIndexes: interop ? [0] : undefined,
    };
    const signers = await getSignersFromArgs(args, network, {logger, signal});
    expect(signers).toEqual([{type: SignerType.Remote, url, pubkey: pubkeyHex(1)}]);
    expect(logger.warn).toHaveBeenCalledTimes(interop ? 1 : 0);
  });

  it("uses fetched keys instead of deriving interop keys", async () => {
    externalSignerGetKeysMock.mockResolvedValueOnce([pubkeyHex(1)]);
    const args = {...baseArgs, interopIndexes: [0], "externalSigner.urls": [url], "externalSigner.fetch": true};
    const signers = await getSignersFromArgs(args, network, {logger, signal});
    expect(signers).toEqual([{type: SignerType.Remote, url, pubkey: pubkeyHex(1)}]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("--interopIndexes"));
  });

  it("warns and keeps local interop keys when only a signer URL is supplied", async () => {
    const args = {...baseArgs, interopIndexes: [0], "externalSigner.urls": [url], "externalSigner.fetch": false};
    const signers = await getSignersFromArgs(args, network, {logger, signal});
    expect(signers.map(getSignerPubkeyHex)).toEqual([pubkeyHex(0)]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("--externalSigner.urls"));
    expect(externalSignerGetKeysMock).not.toHaveBeenCalled();
  });

  it("derives local keys from a testnet mnemonic", async () => {
    const args = {
      ...baseArgs,
      fromMnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      mnemonicIndexes: [0],
    };
    const signers = await getSignersFromArgs(args, network, {logger, signal});
    expect(signers.map((signer) => signer.type)).toEqual([SignerType.Local]);
  });

  async function setupPersistedKeys() {
    const dir = tmp.dirSync({unsafeCleanup: true});
    onTestFinished(() => dir.removeCallback());
    const args = {...baseArgs, dataDir: dir.name, disableKeystoresThreadPool: true};
    const paths = getAccountPaths(args, network);
    const backend = new PersistedKeysBackend(paths);
    const password = "test-password";
    const [keystoreStr] = await getKeystoresStr(password, [interopSecretKey(0).toHex()]);
    backend.writeKeystore({keystoreStr, password, lockBeforeWrite: false, persistIfDuplicate: false});
    const [{keystorePath}] = backend.readAllKeystores();
    onTestFinished(() => unlockFilepath(keystorePath));

    backend.writeRemoteKey({pubkey: pubkeyHex(1), url, persistIfDuplicate: false});
    return {args, keystorePath, passwordPath: path.join(paths.secretsDir, pubkeyHex(0))};
  }

  it("loads only the requested local keystore with --importKeystores", async () => {
    const {args, keystorePath, passwordPath} = await setupPersistedKeys();
    args.importKeystores = [keystorePath];
    args.importKeystoresPassword = passwordPath;
    const signers = await getSignersFromArgs(args, network, {logger, signal});
    expect(signers.map(getSignerPubkeyHex)).toEqual([pubkeyHex(0)]);
    expect(signers[0].type).toBe(SignerType.Local);
  });

  it("loads persisted local and remote keys together by default", async () => {
    const {args} = await setupPersistedKeys();
    const signers = await getSignersFromArgs(args, network, {logger, signal});
    expect(signers.map(getSignerPubkeyHex)).toEqual([pubkeyHex(0), pubkeyHex(1)]);
    expect(signers[0].type).toBe(SignerType.Local);
    expect(signers[1]).toEqual({type: SignerType.Remote, url, pubkey: pubkeyHex(1)});
  });
});

describe("getSignersFromArgs / external signer fetch", () => {
  const network = "sepolia";
  const signal = new AbortController().signal;
  const logger = getMockedLogger();

  const baseArgs = {
    network,
    "externalSigner.urls": ["http://signer1:9000", "http://signer2:9000"],
    "externalSigner.fetch": true,
  } as IValidatorCliArgs & GlobalArgs;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns signers from all URLs when each returns pubkeys", async () => {
    const pk1 = pubkeyHex(0);
    const pk2 = pubkeyHex(1);
    externalSignerGetKeysMock.mockResolvedValueOnce([pk1]).mockResolvedValueOnce([pk2]);

    const signers = await getSignersFromArgs(baseArgs, network, {logger, signal});

    expect(signers).toHaveLength(2);
    expect(signers[0]).toEqual({type: SignerType.Remote, url: "http://signer1:9000", pubkey: pk1});
    expect(signers[1]).toEqual({type: SignerType.Remote, url: "http://signer2:9000", pubkey: pk2});
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("continues with available signers when one returns empty array", async () => {
    const pk1 = pubkeyHex(0);
    externalSignerGetKeysMock.mockResolvedValueOnce([]).mockResolvedValueOnce([pk1]);

    const signers = await getSignersFromArgs(baseArgs, network, {logger, signal});

    expect(signers).toHaveLength(1);
    expect(signers[0]).toEqual({type: SignerType.Remote, url: "http://signer2:9000", pubkey: pk1});
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("warns and uses first occurrence when same pubkey appears on multiple signers", async () => {
    const pk = pubkeyHex(0);
    externalSignerGetKeysMock.mockResolvedValueOnce([pk]).mockResolvedValueOnce([pk]);

    const signers = await getSignersFromArgs(baseArgs, network, {logger, signal});

    expect(signers).toHaveLength(1);
    expect(signers[0]).toEqual({type: SignerType.Remote, url: "http://signer1:9000", pubkey: pk});
    expect(logger.warn).toHaveBeenCalledWith(
      "Duplicate pubkey found on multiple signers, using first occurrence only",
      {
        pubkey: pk,
        firstUrl: "http://signer1:9000",
        duplicateUrl: "http://signer2:9000",
      }
    );
  });
});
