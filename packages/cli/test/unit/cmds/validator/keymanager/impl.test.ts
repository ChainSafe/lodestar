import {describe, expect, it, vi} from "vitest";
import {routes} from "@lodestar/api";
import {DeletionStatus, ImportRemoteKeyStatus, ImportStatus, PubkeyHex} from "@lodestar/api/keymanager";
import {ApiError} from "@lodestar/api/server";
import {getKeystoresStr} from "@lodestar/test-utils";
import {toPubkeyHex} from "@lodestar/utils";
import {SignerType, Validator} from "@lodestar/validator";
import {KeymanagerApi} from "../../../../../src/cmds/validator/keymanager/impl.js";
import {IPersistedKeysBackend} from "../../../../../src/cmds/validator/keymanager/interface.js";
import {cachedPubkeysHex, cachedSeckeysHex} from "../../../../utils/cachedKeys.js";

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
    const api = new KeymanagerApi(validator, {} as IPersistedKeysBackend, new AbortController().signal);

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

  it("skips a keystore with an uppercase pubkey already loaded in lowercase", async () => {
    const password = "password";
    const [keystoreStr] = await getKeystoresStr(password, [cachedSeckeysHex[0]]);
    const keystore = JSON.parse(keystoreStr) as {pubkey: string};
    keystore.pubkey = keystore.pubkey.toUpperCase();
    const validator = {
      validatorStore: {
        hasVotingPubkey: (pubkey: PubkeyHex) => pubkey === cachedPubkeysHex[0],
        addSigner: vi.fn(),
      },
    } as unknown as Validator;
    const persistedKeysBackend = {writeKeystore: vi.fn()} as unknown as IPersistedKeysBackend;
    const api = new KeymanagerApi(validator, persistedKeysBackend, new AbortController().signal);

    const response = await api.importKeystores({keystores: [JSON.stringify(keystore)], passwords: [password]});

    expect(response.data).toEqual([{status: ImportStatus.duplicate}]);
    expect(persistedKeysBackend.writeKeystore).not.toHaveBeenCalled();
    expect(validator.validatorStore.addSigner).not.toHaveBeenCalled();
  });

  it("imports a repeated remote key only once regardless of case", async () => {
    const pubkeyA = `0x${"11".repeat(48)}` as PubkeyHex;
    const pubkeyB = `0x${"Ab".repeat(48)}`;
    const url = "http://localhost:9000";
    const signers = new Set<string>();
    const validator = {
      validatorStore: {
        hasVotingPubkey: vi.fn().mockImplementation((pubkey: string) => signers.has(pubkey)),
        addSigner: vi.fn().mockImplementation(async ({pubkey}: {pubkey: string}) => {
          await new Promise((resolve) => setTimeout(resolve, 0));
          signers.add(pubkey.toLowerCase());
        }),
      },
    } as unknown as Validator;
    const persistedKeysBackend = {writeRemoteKey: vi.fn()} as unknown as IPersistedKeysBackend;
    const api = new KeymanagerApi(validator, persistedKeysBackend, new AbortController().signal);

    const response = await api.importRemoteKeys({
      remoteSigners: [
        {pubkey: pubkeyA, url},
        {pubkey: pubkeyB, url},
        {pubkey: pubkeyB, url},
        {pubkey: pubkeyB.toLowerCase(), url},
      ],
    });

    expect(response.data).toEqual([
      {status: ImportRemoteKeyStatus.imported},
      {status: ImportRemoteKeyStatus.imported},
      {status: ImportRemoteKeyStatus.duplicate},
      {status: ImportRemoteKeyStatus.duplicate},
    ]);
    expect(validator.validatorStore.addSigner).toHaveBeenCalledWith({type: SignerType.Remote, pubkey: pubkeyB, url});
    expect(persistedKeysBackend.writeRemoteKey).toHaveBeenCalledTimes(2);
    expect(persistedKeysBackend.writeRemoteKey).toHaveBeenCalledWith({pubkey: pubkeyB, url, persistIfDuplicate: true});
  });

  it("imports a repeated remote key again when the first import of it fails", async () => {
    const pubkey = `0x${"33".repeat(48)}` as PubkeyHex;
    const url = "http://localhost:9000";
    const signers = new Set<string>();
    let attempts = 0;
    const validator = {
      validatorStore: {
        hasVotingPubkey: vi.fn().mockImplementation((key: string) => signers.has(key)),
        addSigner: vi.fn().mockImplementation(async ({pubkey: key}: {pubkey: string}) => {
          await new Promise((resolve) => setTimeout(resolve, 0));
          attempts++;
          if (attempts === 1) throw new Error("slashing protection lookup failed");
          signers.add(key);
        }),
      },
    } as unknown as Validator;
    const persistedKeysBackend = {writeRemoteKey: vi.fn()} as unknown as IPersistedKeysBackend;
    const api = new KeymanagerApi(validator, persistedKeysBackend, new AbortController().signal);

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

  it("deletes an uppercase pubkey and excludes failed deletions from slashing protection data", async () => {
    const uppercasePubkey = `0x${"AB".repeat(48)}`;
    const deletedPubkey = uppercasePubkey.toLowerCase();
    const errorPubkey = `0x${"22".repeat(48)}` as PubkeyHex;
    const signers = new Map([
      [deletedPubkey, {type: SignerType.Local}],
      [errorPubkey, {type: SignerType.Local}],
    ]);
    const exportInterchange = vi.fn().mockImplementation(async (pubkeys: Uint8Array[]) => ({
      metadata: {interchange_format_version: "5", genesis_validators_root: `0x${"00".repeat(32)}`},
      data: pubkeys.map((pubkey) => ({pubkey: toPubkeyHex(pubkey), signed_blocks: [], signed_attestations: []})),
    }));
    const validator = {
      validatorStore: {
        getSigner: (pubkey: PubkeyHex) => signers.get(pubkey),
        removeSigner: (pubkey: PubkeyHex) => signers.delete(pubkey),
      },
      removeDutiesForKey: vi.fn(),
      exportInterchange,
    } as unknown as Validator;
    const persistedKeysBackend = {
      deleteKeystore: vi.fn().mockImplementation((pubkey: PubkeyHex) => {
        if (pubkey === errorPubkey) throw Error("cannot delete keystore");
        return pubkey === deletedPubkey;
      }),
    } as unknown as IPersistedKeysBackend;
    const api = new KeymanagerApi(validator, persistedKeysBackend, new AbortController().signal);

    const response = await api.deleteKeys({pubkeys: [uppercasePubkey, errorPubkey]});
    const data = response.data as {statuses: unknown[]; slashingProtection: string};

    expect(data.statuses).toEqual([
      {status: DeletionStatus.deleted},
      {status: DeletionStatus.error, message: "cannot delete keystore"},
    ]);
    expect(signers.has(deletedPubkey)).toBe(false);
    expect(validator.removeDutiesForKey).toHaveBeenCalledWith(deletedPubkey);
    expect(persistedKeysBackend.deleteKeystore).toHaveBeenCalledWith(deletedPubkey);
    const slashingProtection = JSON.parse(data.slashingProtection) as {data: {pubkey: string}[]};
    expect(slashingProtection.data.map((entry) => entry.pubkey)).toEqual([deletedPubkey]);
  });

  it("looks up the fee recipient for an uppercase pubkey with a lowercase 0x prefix", async () => {
    const uppercasePubkey = `0x${"AB".repeat(48)}`;
    const pubkey = uppercasePubkey.toLowerCase();
    const ethaddress = `0x${"11".repeat(20)}`;
    const recipients = new Map([[pubkey, ethaddress]]);
    const validator = {
      validatorStore: {
        hasVotingPubkey: (key: PubkeyHex) => recipients.has(key),
        getFeeRecipient: (key: PubkeyHex) => recipients.get(key),
      },
    } as unknown as Validator;
    const api = new KeymanagerApi(validator, {} as IPersistedKeysBackend, new AbortController().signal);

    await expect(api.listFeeRecipient({pubkey: uppercasePubkey})).resolves.toEqual({data: {pubkey, ethaddress}});
    await expect(api.listFeeRecipient({pubkey: pubkey.toUpperCase()})).rejects.toMatchObject({statusCode: 400});
  });

  it("returns 404 when deleting the builder boost factor for an unknown pubkey", async () => {
    const pubkey = `0x${"ab".repeat(48)}`;
    const validator = {
      validatorStore: {
        hasVotingPubkey: vi.fn().mockReturnValue(false),
        deleteBuilderBoostFactor: vi.fn(() => {
          throw Error(`Validator pubkey ${pubkey} not known`);
        }),
      },
    } as unknown as Validator;
    const api = new KeymanagerApi(validator, {} as IPersistedKeysBackend, new AbortController().signal);

    const result = api.deleteBuilderBoostFactor({pubkey});

    await expect(result).rejects.toBeInstanceOf(ApiError);
    await expect(result).rejects.toMatchObject({statusCode: 404});
    expect(validator.validatorStore.deleteBuilderBoostFactor).not.toHaveBeenCalled();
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
    const api = new KeymanagerApi(validator, persistedKeysBackend, new AbortController().signal);

    const result = api.setFeeRecipient({pubkey, ethaddress: `0x${"00".repeat(20)}`});

    await expect(result).rejects.toBeInstanceOf(ApiError);
    await expect(result).rejects.toMatchObject({statusCode: 400});
    expect(setFeeRecipient).not.toHaveBeenCalled();
  });

  it("returns not_found without slashing protection data for keys without signing history", async () => {
    const inactivePubkey = `0x${"Ab".repeat(48)}`;
    const unknownPubkey = `0x${"CD".repeat(48)}`;
    const invalidPubkey = inactivePubkey.toUpperCase();
    const validator = {
      validatorStore: {
        getSigner: vi.fn().mockReturnValue(undefined),
      },
      exportInterchange: vi.fn().mockImplementation(async (pubkeys: Uint8Array[]) => ({
        metadata: {interchange_format_version: "5", genesis_validators_root: `0x${"00".repeat(32)}`},
        data: pubkeys.map((pubkey) => {
          const pubkeyHex = toPubkeyHex(pubkey);
          return {
            pubkey: pubkeyHex,
            signed_blocks: pubkeyHex === inactivePubkey.toLowerCase() ? [{slot: "1"}] : [],
            signed_attestations: [],
          };
        }),
      })),
    } as unknown as Validator;
    const persistedKeysBackend = {deleteKeystore: vi.fn().mockReturnValue(false)} as unknown as IPersistedKeysBackend;
    const api = new KeymanagerApi(validator, persistedKeysBackend, new AbortController().signal);

    const response = await api.deleteKeys({pubkeys: [inactivePubkey, invalidPubkey, unknownPubkey]});
    const data = response.data as {statuses: unknown[]; slashingProtection: string};

    expect(data.statuses).toEqual([
      {status: DeletionStatus.not_active},
      {status: DeletionStatus.error, message: `Invalid pubkey ${invalidPubkey}`},
      {status: DeletionStatus.not_found},
    ]);
    const slashingProtection = JSON.parse(data.slashingProtection) as {data: {pubkey: string}[]};
    expect(slashingProtection.data.map((entry) => entry.pubkey)).toEqual([inactivePubkey.toLowerCase()]);
  });
});
