import {describe, expect, it, vi} from "vitest";
import {routes} from "@lodestar/api";
import {ImportRemoteKeyStatus, PubkeyHex} from "@lodestar/api/keymanager";
import {Validator} from "@lodestar/validator";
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

  it("imports a remote key repeated in one request once and reports the repeat as duplicate", async () => {
    const pubkeyA = `0x${"11".repeat(48)}` as PubkeyHex;
    const pubkeyB = `0x${"22".repeat(48)}` as PubkeyHex;
    const url = "http://localhost:9000";
    const signers = new Set<string>();
    const validator = {
      validatorStore: {
        hasVotingPubkey: vi.fn().mockImplementation((pubkey: string) => signers.has(pubkey)),
        addSigner: vi.fn().mockImplementation(async ({pubkey}: {pubkey: string}) => {
          await new Promise((resolve) => setTimeout(resolve, 0));
          signers.add(pubkey);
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
      ],
    });

    expect(response.data).toEqual([
      {status: ImportRemoteKeyStatus.imported},
      {status: ImportRemoteKeyStatus.imported},
      {status: ImportRemoteKeyStatus.duplicate},
    ]);
    expect(persistedKeysBackend.writeRemoteKey).toHaveBeenCalledTimes(2);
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
});
