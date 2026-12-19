import {describe, expect, it} from "vitest";
import {config} from "@lodestar/config/default";
import {Db} from "@lodestar/db";
import {XMSS_SIGNATURE_SIZE} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {ProposerPreferencesRepository} from "../../../../../src/db/repositories/proposerPreferences.js";

describe("ProposerPreferencesRepository", () => {
  const repository = new ProposerPreferencesRepository(config, {} as Partial<Db> as Db);

  it("stores preferences signed with BLS and with leanXMSS", () => {
    const gloasPreferences = ssz.gloas.SignedProposerPreferences.defaultValue();
    gloasPreferences.message.proposalSlot = 100;
    const izarPreferences = ssz.izar.SignedProposerPreferences.defaultValue();
    izarPreferences.message.proposalSlot = 200;
    izarPreferences.signature = new Uint8Array(XMSS_SIGNATURE_SIZE).fill(1);

    for (const preferences of [gloasPreferences, izarPreferences]) {
      expect(repository.decodeValue(repository.encodeValue(preferences))).toEqual(preferences);
    }
  });
});
