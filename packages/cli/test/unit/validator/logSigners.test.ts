import {describe, expect, it} from "vitest";
import {interopSecretKey} from "@lodestar/state-transition";
import {Signer, SignerType} from "@lodestar/validator";
import {getSignerPubkeyHex} from "../../../src/cmds/validator/signers/index.js";
import {logActiveSigners} from "../../../src/cmds/validator/signers/logSigners.js";
import {getMockedLogger} from "../../utils/loggerMock.js";

describe("logActiveSigners", () => {
  it("logs the active counts and sanitized remote URLs once", () => {
    const logger = getMockedLogger();
    const url = "https://user:password@signer:9000/private?token=secret";
    const signers: Signer[] = [
      {type: SignerType.Local, secretKey: interopSecretKey(0)},
      {type: SignerType.Remote, pubkey: "0x01", url},
      {type: SignerType.Remote, pubkey: "0x02", url},
      {type: SignerType.Remote, pubkey: "0x03", url: "http://other:9000"},
    ];
    const store = new Map(signers.map((signer) => [getSignerPubkeyHex(signer), signer]));

    logActiveSigners(logger, {votingPubkeys: () => [...store.keys()], getSigner: (key) => store.get(key)});

    expect(logger.info).toHaveBeenCalledExactlyOnceWith("Active validator signers", {
      local: 1,
      remote: 3,
      remoteUrls: "https://signer:9000,http://other:9000",
    });
  });

  it("includes polling URLs even before an external signer has keys", () => {
    const logger = getMockedLogger();
    logActiveSigners(logger, {votingPubkeys: () => [], getSigner: () => undefined}, ["http://signer:9000"]);
    expect(logger.info).toHaveBeenCalledExactlyOnceWith("Active validator signers", {
      local: 0,
      remote: 0,
      remoteUrls: "http://signer:9000",
    });
  });
});
