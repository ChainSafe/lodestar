import {beforeEach, describe, expect, it, vi} from "vitest";
import {interopSecretKey} from "@lodestar/state-transition";
import * as validator from "@lodestar/validator";
import {SignerType} from "@lodestar/validator";
import type {IValidatorCliArgs} from "../../../src/cmds/validator/options.js";
import {getSignersFromArgs} from "../../../src/cmds/validator/signers/index.js";
import {voluntaryExit} from "../../../src/cmds/validator/voluntaryExit.js";
import type {GlobalArgs} from "../../../src/options/index.js";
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

  it.each([{yes: true}, {saveExitsPath: "unused"}])(
    "requires explicit pubkeys before signing unattended exits from multiple sources %o",
    async (options) => {
      const exitArgs = {...baseArgs, ...options, beaconNodes: [], interopIndexes: [0]};
      await expect(voluntaryExit.handler?.(exitArgs)).rejects.toThrow("Specify --pubkeys");
    }
  );

  it("combines interop keys with fetched keys", async () => {
    externalSignerGetKeysMock.mockResolvedValueOnce([pubkeyHex(1)]).mockResolvedValueOnce([]);
    const signers = await getSignersFromArgs({...baseArgs, interopIndexes: [0]}, network, {logger, signal});
    expect(signers.map((signer) => signer.type)).toEqual([SignerType.Local, SignerType.Remote]);
  });

  it("rejects an interop key also returned by an external signer", async () => {
    externalSignerGetKeysMock.mockResolvedValueOnce([]).mockResolvedValueOnce([pubkeyHex(0)]);
    await expect(getSignersFromArgs({...baseArgs, interopIndexes: [0]}, network, {logger, signal})).rejects.toThrow(
      pubkeyHex(0)
    );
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

  it("rejects the same key from different external signers regardless of hex case", async () => {
    const pk = pubkeyHex(0);
    externalSignerGetKeysMock.mockResolvedValueOnce([pk]).mockResolvedValueOnce([`0x${pk.slice(2).toUpperCase()}`]);

    await expect(getSignersFromArgs(baseArgs, network, {logger, signal})).rejects.toThrow(pk);
  });

  it("warns once for a repeated key and redacts the external signer URL", async () => {
    const pk = pubkeyHex(0);
    const args = {...baseArgs, "externalSigner.urls": ["https://user:password@signer1:9000/secret"]};
    externalSignerGetKeysMock.mockResolvedValueOnce([pk, `0x${pk.slice(2).toUpperCase()}`, pk]);

    const signers = await getSignersFromArgs(args, network, {logger, signal});
    expect(signers).toEqual([{type: SignerType.Remote, url: args["externalSigner.urls"][0], pubkey: pk}]);
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith("Ignoring duplicate validator key", {
      pubkey: pk,
      source: "--externalSigner.fetch",
      url: "https://signer1:9000",
    });
  });

  it("rejects different signers even when their printable URLs match", async () => {
    const pk = pubkeyHex(0);
    const args = {...baseArgs, "externalSigner.urls": ["https://signer/one", "https://signer/two"]};
    externalSignerGetKeysMock.mockResolvedValueOnce([pk, pk]).mockResolvedValueOnce([pk]);

    await expect(getSignersFromArgs(args, network, {logger, signal})).rejects.toThrow(
      `Validator ${pk} appears on multiple external signers in --externalSigner.fetch`
    );
  });
});
