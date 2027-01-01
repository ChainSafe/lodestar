import {describe, expect, it, vi} from "vitest";
import {routes} from "@lodestar/api";
import {
  DeleteRemoteKeyStatus,
  DeletionStatus,
  ImportRemoteKeyStatus,
  ImportStatus,
  PubkeyHex,
} from "@lodestar/api/keymanager";
import {ApiError} from "@lodestar/api/server";
import {interopSecretKey} from "@lodestar/state-transition";
import {getKeystoresStr} from "@lodestar/test-utils";
import {toPubkeyHex} from "@lodestar/utils";
import {SignerType, Validator} from "@lodestar/validator";
import {KeymanagerApi} from "../../../../../src/cmds/validator/keymanager/impl.js";
import {IPersistedKeysBackend} from "../../../../../src/cmds/validator/keymanager/interface.js";

describe("KeymanagerApi", () => {
  it("returns all proposer config fields as JSON-safe values", async () => {
    const pubkey = `0x${"11".repeat(48)}` as PubkeyHex;
    const validator = {
      validatorStore: {
        hasVotingPubkey: vi.fn().mockReturnValue(true),
        getProposerConfig: vi.fn().mockReturnValue({
          graffiti: "graffiti",
          strictFeeRecipientCheck: true,
          feeRecipient: "0x2222222222222222222222222222222222222222",
          builder: {
            gasLimit: 30_000_000,
            selection: routes.validator.BuilderSelection.MaxProfit,
            boostFactor: 0n,
            minBid: 1n,
            maxExecutionPayment: 2n,
            builders: [
              {
                url: "https://builder.example.com",
                authData: "0x1234",
                builderPubkeys: [pubkey],
                maxExecutionPayment: 3n,
                minBid: 4n,
                builderBoostFactor: 5n,
              },
            ],
          },
        }),
      },
    } as unknown as Validator;
    const api = new KeymanagerApi(validator, {} as IPersistedKeysBackend, new AbortController().signal, {
      warn: vi.fn(),
    });

    const response = await api.getProposerConfig({pubkey});

    expect(response).toEqual({
      data: {
        graffiti: "graffiti",
        strictFeeRecipientCheck: true,
        feeRecipient: "0x2222222222222222222222222222222222222222",
        builder: {
          gasLimit: 30_000_000,
          selection: routes.validator.BuilderSelection.MaxProfit,
          boostFactor: "0",
          minBid: "1",
          maxExecutionPayment: "2",
          builders: [
            {
              url: "https://builder.example.com",
              authData: "0x1234",
              builderPubkeys: [pubkey],
              maxExecutionPayment: "3",
              minBid: "4",
              builderBoostFactor: "5",
            },
          ],
        },
      },
    });
    expect(() => JSON.stringify(response)).not.toThrow();
  });

  it("logs a local signer without changing a duplicate remote import response", async () => {
    const pubkey = interopSecretKey(0).toPublicKey().toHex();
    const validator = {
      validatorStore: {waitForPendingSigner: vi.fn(), getSigner: () => ({type: SignerType.Local})},
    } as unknown as Validator;
    const logger = {warn: vi.fn()};
    const api = new KeymanagerApi(validator, {} as IPersistedKeysBackend, new AbortController().signal, logger);
    const response = await api.importRemoteKeys({remoteSigners: [{pubkey, url: "https://signer:9000"}]});

    expect(response.data).toEqual([{status: ImportRemoteKeyStatus.duplicate}]);
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith("Skipping duplicate keymanager import", {
      pubkey,
      requested: "remote",
      existing: "local",
    });
  });

  it("answers a remote import from the outcome of a registration that was pending", async () => {
    const pubkey = interopSecretKey(0).toPublicKey().toHex();
    const url = "https://signer:9000";
    let settlePending = (): void => {};
    const pending = new Promise<void>((resolve) => {
      settlePending = resolve;
    });
    const validatorStore = {
      waitForPendingSigner: vi.fn().mockReturnValue(pending),
      getSigner: vi.fn().mockReturnValue(undefined),
      addSigner: vi.fn().mockResolvedValue(true),
    };
    const persistedKeysBackend = {writeRemoteKey: vi.fn()} as unknown as IPersistedKeysBackend;
    const api = new KeymanagerApi(
      {validatorStore} as unknown as Validator,
      persistedKeysBackend,
      new AbortController().signal,
      {warn: vi.fn()}
    );

    const response = api.importRemoteKeys({remoteSigners: [{pubkey, url}]});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(validatorStore.addSigner).not.toHaveBeenCalled();

    // The pending registration failed, so the key is still unknown and this import takes it
    settlePending();
    expect((await response).data).toEqual([{status: ImportRemoteKeyStatus.imported}]);
    expect(persistedKeysBackend.writeRemoteKey).toHaveBeenCalledOnce();
  });

  it("reports duplicate without persisting when another import registers the remote key first", async () => {
    const pubkey = interopSecretKey(0).toPublicKey().toHex();
    const validatorStore = {
      waitForPendingSigner: vi.fn(),
      getSigner: vi.fn().mockReturnValue(undefined),
      addSigner: vi.fn().mockResolvedValue(false),
    };
    const persistedKeysBackend = {writeRemoteKey: vi.fn()} as unknown as IPersistedKeysBackend;
    const api = new KeymanagerApi(
      {validatorStore} as unknown as Validator,
      persistedKeysBackend,
      new AbortController().signal,
      {warn: vi.fn()}
    );

    const response = await api.importRemoteKeys({remoteSigners: [{pubkey, url: "https://signer:9000"}]});
    expect(response.data).toEqual([{status: ImportRemoteKeyStatus.duplicate}]);
    expect(persistedKeysBackend.writeRemoteKey).not.toHaveBeenCalled();
  });

  it("skips a local keystore if another source registers the key during decryption", async () => {
    const key = interopSecretKey(0);
    const password = "test-password";
    const keystores = await getKeystoresStr(password, [key.toHex()]);
    const getSigner = vi
      .fn()
      .mockReturnValueOnce(undefined)
      .mockReturnValue({type: SignerType.Remote, url: "https://user:password@signer:9000/token"});
    const validator = {
      validatorStore: {waitForPendingSigner: vi.fn(), getSigner, addSigner: vi.fn()},
    } as unknown as Validator;
    const backend = {writeKeystore: vi.fn()} as unknown as IPersistedKeysBackend;
    const logger = {warn: vi.fn()};
    const api = new KeymanagerApi(validator, backend, new AbortController().signal, logger);

    const response = await api.importKeystores({keystores, passwords: [password]});
    expect(response.data).toEqual([{status: ImportStatus.duplicate}]);
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith("Skipping duplicate keymanager import", {
      pubkey: key.toPublicKey().toHex(),
      requested: "local",
      existing: "remote",
      url: "https://signer:9000",
    });
    expect(backend.writeKeystore).not.toHaveBeenCalled();
    expect(validator.validatorStore.addSigner).not.toHaveBeenCalled();
  });

  it("imports a remote key repeated in one request once and reports the repeat as duplicate", async () => {
    const pubkeyA = `0x${"11".repeat(48)}` as PubkeyHex;
    const pubkeyB = `0x${"ab".repeat(48)}` as PubkeyHex;
    const url = "http://localhost:9000";
    const signers = new Set<string>();
    const validator = {
      validatorStore: {
        waitForPendingSigner: vi.fn(),
        getSigner: (pubkey: string) => (signers.has(pubkey) ? {type: SignerType.Remote, url} : undefined),
        addSigner: vi.fn().mockImplementation(async ({pubkey}: {pubkey: string}) => {
          await new Promise((resolve) => setTimeout(resolve, 0));
          signers.add(pubkey);
          return true;
        }),
      },
    } as unknown as Validator;
    const persistedKeysBackend = {writeRemoteKey: vi.fn()} as unknown as IPersistedKeysBackend;
    const api = new KeymanagerApi(validator, persistedKeysBackend, new AbortController().signal, {warn: vi.fn()});

    const response = await api.importRemoteKeys({
      remoteSigners: [
        {pubkey: pubkeyA, url},
        {pubkey: pubkeyB, url},
        {pubkey: `0x${pubkeyB.slice(2).toUpperCase()}`, url},
        {pubkey: pubkeyB, url},
      ],
    });

    expect(response.data).toEqual([
      {status: ImportRemoteKeyStatus.imported},
      {status: ImportRemoteKeyStatus.imported},
      {status: ImportRemoteKeyStatus.duplicate},
      {status: ImportRemoteKeyStatus.duplicate},
    ]);
    expect(persistedKeysBackend.writeRemoteKey).toHaveBeenCalledTimes(2);
  });

  it("imports and deletes a remote key in the case it was sent, compared in lowercase", async () => {
    const key = `0x${"ab".repeat(48)}` as PubkeyHex;
    const pubkey = `0x${"AB".repeat(48)}` as PubkeyHex;
    const url = "http://localhost:9000";
    const signers = new Map<string, {type: SignerType.Remote; pubkey: string; url: string}>();
    const validatorStore = {
      waitForPendingSigner: vi.fn(),
      getSigner: vi.fn().mockImplementation((pubkeyHex: string) => signers.get(pubkeyHex)),
      addSigner: vi.fn().mockImplementation(async (signer: {type: SignerType.Remote; pubkey: string; url: string}) => {
        signers.set(signer.pubkey.toLowerCase(), signer);
        return true;
      }),
      removeSigner: vi.fn().mockImplementation((pubkeyHex: string) => signers.delete(pubkeyHex)),
    };
    const validator = {validatorStore, removeDutiesForKey: vi.fn()} as unknown as Validator;
    const persistedKeysBackend = {
      writeRemoteKey: vi.fn(),
      deleteRemoteKey: vi.fn().mockReturnValue(true),
    } as unknown as IPersistedKeysBackend;
    const api = new KeymanagerApi(validator, persistedKeysBackend, new AbortController().signal, {warn: vi.fn()});

    const imported = await api.importRemoteKeys({remoteSigners: [{pubkey, url}]});
    expect(imported.data).toEqual([{status: ImportRemoteKeyStatus.imported}]);
    expect(validatorStore.addSigner).toHaveBeenCalledExactlyOnceWith({type: SignerType.Remote, pubkey, url});
    expect(persistedKeysBackend.writeRemoteKey).toHaveBeenCalledExactlyOnceWith({
      pubkey,
      url,
      persistIfDuplicate: true,
    });

    const deleted = await api.deleteRemoteKeys({pubkeys: [pubkey]});
    expect(deleted.data).toEqual([{status: DeleteRemoteKeyStatus.deleted}]);
    expect(validatorStore.removeSigner).toHaveBeenCalledExactlyOnceWith(key);
    expect(validator.removeDutiesForKey).toHaveBeenCalledExactlyOnceWith(key);
    expect(signers.size).toBe(0);
  });

  it("imports a repeated remote key again when the first import of it fails", async () => {
    const pubkey = `0x${"33".repeat(48)}` as PubkeyHex;
    const url = "http://localhost:9000";
    const signers = new Set<string>();
    let attempts = 0;
    const validator = {
      validatorStore: {
        waitForPendingSigner: vi.fn(),
        getSigner: (key: string) => (signers.has(key) ? {type: SignerType.Remote, url} : undefined),
        addSigner: vi.fn().mockImplementation(async ({pubkey: key}: {pubkey: string}) => {
          await new Promise((resolve) => setTimeout(resolve, 0));
          attempts++;
          if (attempts === 1) throw new Error("slashing protection lookup failed");
          signers.add(key);
          return true;
        }),
      },
    } as unknown as Validator;
    const persistedKeysBackend = {writeRemoteKey: vi.fn()} as unknown as IPersistedKeysBackend;
    const api = new KeymanagerApi(validator, persistedKeysBackend, new AbortController().signal, {warn: vi.fn()});

    const response = await api.importRemoteKeys({
      remoteSigners: [
        {pubkey, url},
        {pubkey, url},
        {pubkey, url},
      ],
    });

    expect(response.data).toEqual([
      {status: ImportRemoteKeyStatus.error, message: "slashing protection lookup failed"},
      {status: ImportRemoteKeyStatus.imported},
      {status: ImportRemoteKeyStatus.duplicate},
    ]);
    expect(persistedKeysBackend.writeRemoteKey).toHaveBeenCalledTimes(1);
  });

  it("returns slashing protection data only for deleted or not_active keys", async () => {
    const deletedPubkey = `0x${"11".repeat(48)}` as PubkeyHex;
    const errorPubkey = `0x${"22".repeat(48)}` as PubkeyHex;
    const exportInterchange = vi.fn().mockImplementation(async (pubkeys: Uint8Array[]) => ({
      metadata: {interchange_format_version: "5", genesis_validators_root: `0x${"00".repeat(32)}`},
      data: pubkeys.map((pubkey) => ({pubkey: toPubkeyHex(pubkey), signed_blocks: [], signed_attestations: []})),
    }));
    const validator = {
      validatorStore: {
        getSigner: vi.fn().mockReturnValue({type: SignerType.Local}),
        removeSigner: vi.fn().mockReturnValue(true),
      },
      removeDutiesForKey: vi.fn(),
      exportInterchange,
    } as unknown as Validator;
    const persistedKeysBackend = {
      deleteKeystore: vi.fn().mockImplementation((pubkey: PubkeyHex) => {
        if (pubkey === errorPubkey) throw Error("cannot delete keystore");
        return true;
      }),
    } as unknown as IPersistedKeysBackend;
    const api = new KeymanagerApi(validator, persistedKeysBackend, new AbortController().signal, {warn: vi.fn()});

    const response = await api.deleteKeys({pubkeys: [deletedPubkey, errorPubkey]});
    const data = response.data as {statuses: unknown[]; slashingProtection: string};

    expect(data.statuses).toEqual([
      {status: DeletionStatus.deleted},
      {status: DeletionStatus.error, message: "cannot delete keystore"},
    ]);
    const slashingProtection = JSON.parse(data.slashingProtection) as {data: {pubkey: string}[]};
    expect(slashingProtection.data.map((entry) => entry.pubkey)).toEqual([deletedPubkey]);
  });

  it("rejects the zero fee recipient", async () => {
    const pubkey = `0x${"11".repeat(48)}` as PubkeyHex;
    const setFeeRecipient = vi.fn();
    const validator = {
      validatorStore: {
        hasVotingPubkey: vi.fn().mockReturnValue(true),
        setFeeRecipient,
        getProposerConfig: vi.fn().mockReturnValue({}),
      },
    } as unknown as Validator;
    const persistedKeysBackend = {writeProposerConfig: vi.fn()} as unknown as IPersistedKeysBackend;
    const api = new KeymanagerApi(validator, persistedKeysBackend, new AbortController().signal, {warn: vi.fn()});

    const result = api.setFeeRecipient({pubkey, ethaddress: `0x${"00".repeat(20)}`});

    await expect(result).rejects.toBeInstanceOf(ApiError);
    await expect(result).rejects.toMatchObject({statusCode: 400});
    expect(setFeeRecipient).not.toHaveBeenCalled();
  });

  it("returns not_found without slashing protection data for keys without signing history", async () => {
    const inactivePubkey = `0x${"11".repeat(48)}` as PubkeyHex;
    const unknownPubkey = `0x${"22".repeat(48)}` as PubkeyHex;
    const validator = {
      validatorStore: {getSigner: vi.fn().mockReturnValue(undefined)},
      exportInterchange: vi.fn().mockImplementation(async (pubkeys: Uint8Array[]) => ({
        metadata: {interchange_format_version: "5", genesis_validators_root: `0x${"00".repeat(32)}`},
        data: pubkeys.map((pubkey) => {
          const pubkeyHex = toPubkeyHex(pubkey);
          return {
            pubkey: pubkeyHex,
            signed_blocks: pubkeyHex === inactivePubkey ? [{slot: "1"}] : [],
            signed_attestations: [],
          };
        }),
      })),
    } as unknown as Validator;
    const persistedKeysBackend = {deleteKeystore: vi.fn().mockReturnValue(false)} as unknown as IPersistedKeysBackend;
    const api = new KeymanagerApi(validator, persistedKeysBackend, new AbortController().signal, {warn: vi.fn()});

    const response = await api.deleteKeys({pubkeys: [inactivePubkey, unknownPubkey]});
    const data = response.data as {statuses: unknown[]; slashingProtection: string};

    expect(data.statuses).toEqual([{status: DeletionStatus.not_active}, {status: DeletionStatus.not_found}]);
    const slashingProtection = JSON.parse(data.slashingProtection) as {data: {pubkey: string}[]};
    expect(slashingProtection.data.map((entry) => entry.pubkey)).toEqual([inactivePubkey]);
  });
});
