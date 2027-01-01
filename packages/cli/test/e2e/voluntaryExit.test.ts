import fs from "node:fs";
import path from "node:path";
import {describe, expect, it, onTestFinished, vi} from "vitest";
import {getClient} from "@lodestar/api";
import {config} from "@lodestar/config/default";
import {interopSecretKey} from "@lodestar/state-transition";
import {execCliCommand, getKeystoresStr, spawnCliCommand, stopChildProcess} from "@lodestar/test-utils";
import {ssz} from "@lodestar/types";
import {retry} from "@lodestar/utils";
import {testFilesDir} from "../utils.js";

describe("voluntaryExit cmd", () => {
  vi.setConfig({testTimeout: 60_000});

  it("Perform a voluntary exit", async () => {
    const restPort = 9596;

    const devBnProc = await spawnCliCommand(
      "packages/cli/bin/lodestar.js",
      [
        // ⏎
        "dev",
        `--dataDir=${path.join(testFilesDir, "dev-voluntary-exit")}`,
        "--genesisValidators=8",
        "--startValidators=0..7",
        "--rest",
        `--rest.port=${restPort}`,
        // Speed up test to make genesis happen faster
        "--params.SLOT_DURATION_MS=2000",
        // Allow voluntary exists to be valid immediately
        "--params.SHARD_COMMITTEE_PERIOD=0",
      ],
      {pipeStdioToParent: true, logPrefix: "dev"}
    );

    onTestFinished(async () => {
      await stopChildProcess(devBnProc, "SIGINT");
    });

    const baseUrl = `http://127.0.0.1:${restPort}`;
    // To cleanup the event stream connection
    const httpClientController = new AbortController();
    const client = getClient({baseUrl, globalInit: {signal: httpClientController.signal}}, {config});

    // Wait for beacon node API to be available + genesis
    await retry(
      async () => {
        const head = (await client.beacon.getBlockHeader({blockId: "head"})).value();
        if (head.header.message.slot < 1) throw Error("pre-genesis");
      },
      {retryDelay: 1000, retries: 20}
    );

    const indexesToExit = [0, 1];
    const pubkeysToExit = indexesToExit.map((i) => interopSecretKey(i).toPublicKey().toHex());

    // Interop pubkeys
    // 0 0xa99a76ed7796f7be22d5b7e85deeb7c5677e88e511e0b337618f8c4eb61349b4bf2d153f649f7b
    // 1 0xb89bebc699769726a318c8e9971bd3171297c61aea4a6578a7a4f94b547dcba5bac16a89108b6b
    // 2 0xa3a32b0f8b4ddb83f1a0a853d81dd725dfe577d4f4c3db8ece52ce2b026eca84815c1a7e8e92a4
    // 3 0x88c141df77cd9d8d7a71a75c826c41a9c9f03c6ee1b180f3e7852f6a280099ded351b58d66e653

    await execCliCommand(
      "packages/cli/bin/lodestar.js",
      [
        "validator",
        "voluntary-exit",
        "--network=dev",
        "--yes",
        "--interopIndexes=0..3",
        `--server=${baseUrl}`,
        `--pubkeys=${pubkeysToExit.join(",")}`,
      ],
      {pipeStdioToParent: false, logPrefix: "voluntary-exit"}
    );

    for (const pubkey of pubkeysToExit) {
      await retry(
        async () => {
          const validator = (await client.beacon.getStateValidator({stateId: "head", validatorId: pubkey})).value();
          if (validator.status !== "active_exiting") {
            throw Error("Validator not exiting");
          }
          console.log(`Confirmed validator ${pubkey} = ${validator.status}`);
        },
        {retryDelay: 1000, retries: 20}
      );
    }

    // Disconnect the event stream for the client
    httpClientController.abort();
  });

  it("saves exits for all selected key sources without --pubkeys", async () => {
    const restPort = 9596;
    const saveExitsPath = path.join(testFilesDir, "saveExitsPath");

    const devBnProc = await spawnCliCommand(
      "packages/cli/bin/lodestar.js",
      [
        "dev",
        `--dataDir=${path.join(testFilesDir, "dev-voluntary-exit-file")}`,
        "--genesisValidators=8",
        "--startValidators=0..7",
        "--rest",
        `--rest.port=${restPort}`,
        "--params.SLOT_DURATION_MS=2000",
        "--params.SHARD_COMMITTEE_PERIOD=0",
      ],
      {pipeStdioToParent: true, logPrefix: "dev"}
    );
    onTestFinished(async () => {
      await stopChildProcess(devBnProc, "SIGINT");
    });

    const baseUrl = `http://127.0.0.1:${restPort}`;
    const httpClientController = new AbortController();
    const client = getClient({baseUrl, globalInit: {signal: httpClientController.signal}}, {config});

    await retry(
      async () => {
        const head = (await client.beacon.getBlockHeader({blockId: "head"})).value();
        if (head.header.message.slot < 1) throw Error("pre-genesis");
      },
      {retryDelay: 1000, retries: 20}
    );

    const indexesToExit = [0, 1];
    const pubkeysToExit = indexesToExit.map((i) => interopSecretKey(i).toPublicKey().toHex());

    const dataDir = fs.mkdtempSync(path.join(testFilesDir, "exit-keys-"));
    const keystorePath = path.join(dataDir, "keystore.json");
    const passwordPath = path.join(dataDir, "password.txt");
    const password = "test-password";
    const [keystore] = await getKeystoresStr(password, [interopSecretKey(1).toHex()]);
    fs.writeFileSync(keystorePath, keystore);
    fs.writeFileSync(passwordPath, password);

    await execCliCommand(
      "packages/cli/bin/lodestar.js",
      [
        "validator",
        "voluntary-exit",
        "--network=dev",
        `--dataDir=${dataDir}`,
        "--interopIndexes=0..0",
        `--importKeystores=${keystorePath}`,
        `--importKeystoresPassword=${passwordPath}`,
        `--server=${baseUrl}`,
        `--saveExitsPath=${saveExitsPath}`,
      ],
      {pipeStdioToParent: false, logPrefix: "voluntary-exit-file"}
    );

    // Verify file was written with valid content
    const files = fs.readdirSync(saveExitsPath).sort();
    expect(files).toHaveLength(indexesToExit.length);
    expect(files).toEqual(indexesToExit.map((index) => `validator_${index}_exit.json`));

    for (const file of files) {
      const exit = JSON.parse(fs.readFileSync(path.join(saveExitsPath, file), "utf-8"));
      expect(exit).toHaveProperty("message");
      expect(exit).toHaveProperty("signature");
      expect(exit.message).toHaveProperty("epoch");
      expect(exit.message).toHaveProperty("validator_index");

      const signedVoluntaryExit = ssz.phase0.SignedVoluntaryExit.fromJson(exit);
      (await client.beacon.submitPoolVoluntaryExit({signedVoluntaryExit})).assertOk();
    }

    // Verify validators are exiting
    for (const pubkey of pubkeysToExit) {
      await retry(
        async () => {
          const validator = (await client.beacon.getStateValidator({stateId: "head", validatorId: pubkey})).value();
          if (validator.status !== "active_exiting") {
            throw Error("Validator not exiting");
          }
        },
        {retryDelay: 1000, retries: 20}
      );
    }

    httpClientController.abort();
  });
});
