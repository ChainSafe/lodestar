import fs from "node:fs";
import path from "node:path";
import {generateKeyPair} from "@libp2p/crypto/keys";
import {peerIdFromPrivateKey} from "@libp2p/peer-id";
import {multiaddr} from "@multiformats/multiaddr";
import {beforeEach, describe, expect, it, vi} from "vitest";
import {ENR, SignableENR} from "@chainsafe/enr";
import {chainConfigToJson} from "@lodestar/config";
import {chainConfig} from "@lodestar/config/default";
import {LogLevel} from "@lodestar/utils";
import {beaconHandlerInit} from "../../../src/cmds/beacon/handler.js";
import {initPrivateKeyAndEnr, isLocalMultiAddr} from "../../../src/cmds/beacon/initPeerIdAndEnr.js";
import {BeaconArgs} from "../../../src/cmds/beacon/options.js";
import {createFromJSON, exportToJSON} from "../../../src/config/peerId.js";
import {GlobalArgs} from "../../../src/options/globalOptions.js";
import {testFilesDir, testLogger} from "../../utils.js";

describe("cmds / beacon / args handler", () => {
  // Make tests faster skipping a network call
  process.env.SKIP_FETCH_NETWORK_BOOTNODES = "true";

  beforeEach(() => {
    vi.stubEnv("OTEL_RESOURCE_ATTRIBUTES", "eth.node.id=lodestar-1");
    return () => vi.unstubAllEnvs();
  });

  it.each([
    ["mainnet", false],
    ["gnosis", true],
    [undefined, false],
    ["sepolia", true],
    ["hoodi", true],
    ["plataberget", true],
    ["chiado", true],
    ["ephemery", true],
    ["dev", true],
  ] as const)("sets Identify version disclosure for %s to %s", async (network, expected) => {
    // Keep the process-wide test preset while exercising the network-name policy.
    const paramsFile = path.join(testFilesDir, "identify_preset.yaml");
    fs.writeFileSync(paramsFile, JSON.stringify({PRESET_BASE: chainConfig.PRESET_BASE}));
    const {options, version} = await runBeaconHandlerInit({network, paramsFile, discv5: false});
    expect(options.network.advertiseVersion).toBe(expected);
    expect(options.network.version).toBe(version);
    expect(options.api.version).toBe(version);
    expect(options.executionBuilder.userAgent).toBe(`Lodestar/${version}`);
  });

  it.each(["mainnet", "hoodi", "dev"] as const)("keeps private mode on %s", async (network) => {
    const {options} = await runBeaconHandlerInit({network, discv5: false, private: true});
    expect(options.network.private).toBe(true);
    expect(options.api.private).toBe(true);
    expect(options.network.version).toBeUndefined();
    expect(options.network.advertiseVersion).not.toBe(true);
  });

  it("Merge bootnodes from file and CLI arg", async () => {
    const enr1 =
      "enr:-KG4QOtcP9X1FbIMOe17QNMKqDxCpm14jcX5tiOE4_TyMrFqbmhPZHK_ZPG2Gxb1GE2xdtodOfx9-cgvNtxnRyHEmC0ghGV0aDKQ9aX9QgAAAAD__________4JpZIJ2NIJpcIQDE8KdiXNlY3AyNTZrMaEDhpehBDbZjM_L9ek699Y7vhUJ-eAdMyQW_Fil522Y0fODdGNwgiMog3VkcIIjKA";
    const enr2 =
      "enr:-KG4QDyytgmE4f7AnvW-ZaUOIi9i79qX4JwjRAiXBZCU65wOfBu-3Nb5I7b_Rmg3KCOcZM_C3y5pg7EBU5XGrcLTduQEhGV0aDKQ9aX9QgAAAAD__________4JpZIJ2NIJpcIQ2_DUbiXNlY3AyNTZrMaEDKnz_-ps3UUOfHWVYaskI5kWYO_vtYMGYCQRAR3gHDouDdGNwgiMog3VkcIIjKA";

    const bootnodesFile = path.join(testFilesDir, "bootnodesFile.txt");
    fs.writeFileSync(bootnodesFile, enr1);

    const {options} = await runBeaconHandlerInit({
      bootnodes: [enr2],
      bootnodesFile,
    });

    const bootEnrs = options.network.discv5?.bootEnrs ?? [];
    expect(bootEnrs.includes(enr1)).toBe(true);
    expect(bootEnrs.includes(enr2)).toBe(true);
  });

  it("Over-write ENR fields", async () => {
    const enrIp = "10.20.30.40";
    const enrTcp = 4000;

    const {options} = await runBeaconHandlerInit({
      listenAddress: "0.0.0.0",
      "enr.ip": enrIp,
      "enr.tcp": enrTcp,
      nat: true,
    });

    const enr = ENR.decodeTxt(options.network.discv5?.enr as string);

    expect(enr.ip).toBe(enrIp);
    expect(enr.tcp).toBe(enrTcp);
  });

  it("Create different PeerId every run", async () => {
    const {privateKey: pk1} = await runBeaconHandlerInit({});
    const {privateKey: pk2} = await runBeaconHandlerInit({});

    expect(pk1.equals(pk2)).toBe(false);
  });

  it("Re-use existing peer", async () => {
    const prevPk = await generateKeyPair("secp256k1");

    const peerIdFile = path.join(testFilesDir, "peer-id.json");
    fs.writeFileSync(peerIdFile, JSON.stringify(exportToJSON(prevPk)));
    const enr = SignableENR.createFromPrivateKey(prevPk);
    const enrFilePath = path.join(testFilesDir, "enr");
    fs.writeFileSync(enrFilePath, enr.encodeTxt());

    const {privateKey} = await runBeaconHandlerInit({
      persistNetworkIdentity: true,
    });

    expect(privateKey.equals(prevPk)).toBe(true);
  });

  it("Apply custom network name from config file", async () => {
    const networkName = "test-network";
    const config = {...chainConfig};
    config.CONFIG_NAME = networkName;

    const paramsFile = path.join(testFilesDir, "custom_config.yaml");
    fs.writeFileSync(paramsFile, JSON.stringify(chainConfigToJson(config)));

    const {network, options} = await runBeaconHandlerInit({
      paramsFile,
    });

    // Okay to hardcode, since this value will never change
    expect(network).toBe(networkName);
    expect(options.network.advertiseVersion).toBe(true);
  });

  it.each(["orbit", "cl,orbit", "cl-attestation"])("keeps %s independent", async (telemetryEvents) => {
    const {options} = await runBeaconHandlerInit({telemetryEvents, metrics: true, discv5: false});
    expect(options.chain.telemetry?.families).toEqual(telemetryEvents.split(","));
  });

  it("enables only the requested measurement profiles and deduplicates selectors", async () => {
    const {options, version} = await runBeaconHandlerInit({
      telemetryEvents: "orbit,cl-attestation,cl,orbit",
      telemetryAttestationSlots: "4,0",
      metrics: true,
      discv5: false,
    });
    expect(options.chain.telemetry).toEqual({
      version,
      families: ["orbit", "cl-attestation", "cl"],
      attestationSlotPositions: [0, 4],
      deploymentRef: undefined,
      attestationProducer: undefined,
    });
    expect(options.network.subscribeAllSubnets).toBeFalsy();
  });

  it.each(["", "pq", "cl-ptc", "ORBIT", "orbit, cl", "orbit,", "*"])(
    "rejects invalid selectors '%s'",
    async (telemetryEvents) => {
      await expect(runBeaconHandlerInit({telemetryEvents})).rejects.toThrow("Unknown telemetry event family");
    }
  );

  it("names the deployment of every family as the operator gives it", async () => {
    const {options} = await runBeaconHandlerInit({
      telemetryEvents: "cl,orbit",
      telemetryDeploymentRef: "orb-devnet-1/nodes.json",
      metrics: true,
      discv5: false,
    });
    expect(options.chain.telemetry?.deploymentRef).toBe("orb-devnet-1/nodes.json");
  });

  it("names the configured producer of the attestations the API is handed", async () => {
    const {options} = await runBeaconHandlerInit({
      telemetryEvents: "cl-attestation",
      telemetryAttestationProducer: "orb-devnet-1/vc-3",
      telemetryDeploymentRef: "orb-devnet-1/nodes.json",
      metrics: true,
      discv5: false,
    });
    expect(options.chain.telemetry?.attestationProducer).toBe("orb-devnet-1/vc-3");
  });

  it.each<[string, Partial<BeaconArgs>, string]>([
    ["an empty deployment ref", {telemetryEvents: "cl", telemetryDeploymentRef: ""}, "1 to 256 characters"],
    ["a deployment ref too long", {telemetryEvents: "cl", telemetryDeploymentRef: "a".repeat(257)}, "1 to 256"],
    [
      "a repeated deployment ref",
      {telemetryEvents: "cl", telemetryDeploymentRef: ["a", "b"] as unknown as string},
      "takes one value",
    ],
    ["a deployment ref without events", {telemetryDeploymentRef: "a"}, "needs --telemetry-events"],
    [
      "an empty attestation producer",
      {telemetryEvents: "cl-attestation", telemetryAttestationProducer: ""},
      "1 to 256 characters",
    ],
    [
      "an attestation producer too long",
      {telemetryEvents: "cl-attestation", telemetryAttestationProducer: "a".repeat(257)},
      "1 to 256 characters",
    ],
    [
      "an attestation producer with surrounding spaces",
      {telemetryEvents: "cl-attestation", telemetryAttestationProducer: " vc-3"},
      "without surrounding spaces",
    ],
    [
      "a repeated attestation producer",
      {telemetryEvents: "cl-attestation", telemetryAttestationProducer: ["a", "b"] as unknown as string},
      "takes one value",
    ],
    [
      "an attestation producer without its family",
      {telemetryEvents: "cl", telemetryAttestationProducer: "vc-3"},
      "needs its event family",
    ],
    ["an attestation producer without events", {telemetryAttestationProducer: "vc-3"}, "needs its event family"],
    [
      "an attestation producer without the deployment that pins it",
      {telemetryEvents: "cl-attestation", telemetryAttestationProducer: "vc-3"},
      "--telemetry-attestation-producer needs --telemetry-deployment-ref",
    ],
  ])("rejects %s", async (_, args, message) => {
    await expect(runBeaconHandlerInit({...args, metrics: true})).rejects.toThrow(message);
  });

  it("rejects measurement events with an exporter configuration they cannot use, before the beacon state", async () => {
    vi.stubEnv("OTEL_RESOURCE_ATTRIBUTES", "");
    await expect(runBeaconHandlerInit({telemetryEvents: "cl", metrics: true})).rejects.toThrow(
      "Telemetry events need eth.node.id in OTEL_RESOURCE_ATTRIBUTES"
    );
    vi.stubEnv("OTEL_RESOURCE_ATTRIBUTES", "eth.node.id=lodestar-1");
    vi.stubEnv("OTEL_EXPORTER_OTLP_LOGS_PROTOCOL", "http/json");
    await expect(runBeaconHandlerInit({telemetryEvents: "cl", metrics: true})).rejects.toThrow(
      "Unsupported OTLP logs protocol"
    );
    // Without measurement events the exporter is not configured
    await expect(runBeaconHandlerInit({discv5: false})).resolves.toBeDefined();
  });

  it("rejects measurement events without the metrics that account for their loss", async () => {
    await expect(runBeaconHandlerInit({telemetryEvents: "cl"})).rejects.toThrow("--telemetry-events needs --metrics");
  });

  it("rejects repeated event flags", async () => {
    await expect(runBeaconHandlerInit({telemetryEvents: ["orbit", "cl"] as unknown as string})).rejects.toThrow(
      "--telemetry-events may be given once"
    );
  });

  it("uses the native state transition by default", async () => {
    const defaultResult = await runBeaconHandlerInit({});
    expect(defaultResult.options.chain.nativeStateTransition).toBe(true);
    const optOut = await runBeaconHandlerInit({"chain.nativeStateTransition": false});
    expect(optOut.options.chain.nativeStateTransition).toBe(false);
  });

  it("resolves the data column directory independently of the database directory", async () => {
    const customDbDir = path.join(testFilesDir, "custom-db");
    const defaultResult = await runBeaconHandlerInit({dbDir: customDbDir});
    expect(defaultResult.beaconPaths.dataColumnDir).toBe(path.join(testFilesDir, "data_columns"));

    const customDataColumnDir = path.join(testFilesDir, "custom-columns");
    const customResult = await runBeaconHandlerInit({dataColumnDir: customDataColumnDir});
    expect(customResult.beaconPaths.dataColumnDir).toBe(customDataColumnDir);
  });
});

describe("Test isLocalMultiAddr", () => {
  it("should return true for 127.0.0.1", () => {
    const multi0 = multiaddr("/ip4/127.0.0.1/udp/30303");
    expect(isLocalMultiAddr(multi0)).toBe(true);
  });

  it("should return false for 0.0.0.0", () => {
    const multi0 = multiaddr("/ip4/0.0.0.0/udp/30303");
    expect(isLocalMultiAddr(multi0)).toBe(false);
  });
});

describe("initPeerIdAndEnr", () => {
  it("should not reuse peer id, persistNetworkIdentity=false", async () => {
    const {privateKey: pk1} = await initPrivateKeyAndEnr(
      {persistNetworkIdentity: false} as BeaconArgs,
      testFilesDir,
      testLogger()
    );
    const {privateKey: pk2} = await initPrivateKeyAndEnr(
      {persistNetworkIdentity: false} as BeaconArgs,
      testFilesDir,
      testLogger()
    );

    expect(pk1.equals(pk2)).toBe(false);
  });

  it("should reuse peer id, persistNetworkIdentity=true", async () => {
    const {privateKey: pk1} = await initPrivateKeyAndEnr(
      {persistNetworkIdentity: true} as BeaconArgs,
      testFilesDir,
      testLogger()
    );
    const {privateKey: pk2} = await initPrivateKeyAndEnr(
      {persistNetworkIdentity: true} as BeaconArgs,
      testFilesDir,
      testLogger()
    );

    expect(pk1.equals(pk2)).toBe(true);
  });

  it("should overwrite invalid peer id", async () => {
    const peerIdFile = path.join(testFilesDir, "peer-id.json");
    const pk1Str = "wrong peer id file content";
    fs.writeFileSync(peerIdFile, pk1Str);
    const {privateKey: pk2} = await initPrivateKeyAndEnr(
      {persistNetworkIdentity: true} as BeaconArgs,
      testFilesDir,
      testLogger()
    );
    const filePk = createFromJSON(JSON.parse(fs.readFileSync(peerIdFile, "utf-8")));

    expect(pk1Str).not.toBe(peerIdFromPrivateKey(pk2).toString());
    expect(filePk.equals(pk2)).toBe(true);
  });

  it("should overwrite invalid enr", async () => {
    const enrFilePath = path.join(testFilesDir, "enr");
    const invalidEnr = "wrong enr file content";
    fs.writeFileSync(enrFilePath, invalidEnr);

    await initPrivateKeyAndEnr({persistNetworkIdentity: true} as BeaconArgs, testFilesDir, testLogger());

    const validEnr = fs.readFileSync(enrFilePath, "utf-8");

    expect(validEnr).not.toBe(invalidEnr);
  });

  it("should overwrite enr that doesn't match peer id", async () => {
    const otherPk = await generateKeyPair("secp256k1");
    const otherEnr = SignableENR.createFromPrivateKey(otherPk);
    const enrFilePath = path.join(testFilesDir, "enr");
    const otherEnrStr = otherEnr.encodeTxt();
    fs.writeFileSync(enrFilePath, otherEnrStr);

    const {enr} = await initPrivateKeyAndEnr({persistNetworkIdentity: true} as BeaconArgs, testFilesDir, testLogger());

    expect(enr.nodeId).not.toBe(otherEnr);
  });
});

async function runBeaconHandlerInit(args: Partial<BeaconArgs & GlobalArgs>) {
  return beaconHandlerInit({
    logLevel: LogLevel.info,
    logFileLevel: LogLevel.debug,
    dataDir: testFilesDir,
    ...args,
  } as BeaconArgs & GlobalArgs);
}
