import {beforeEach, describe, expect, it} from "vitest";
import {ReprocessController} from "../../../src/chain/reprocess.js";

describe("ReprocessController", () => {
  let controller: ReprocessController;

  beforeEach(() => {
    controller = new ReprocessController(null);
  });

  it("Block not found after 1 slot - returns false", async () => {
    const promise = controller.waitForBlockOfAttestation(100, "A");
    controller.onSlot(101);
    expect(await promise).toBe(false);
  });

  it("Block of an earlier slot imported while the attestation waits - returns true", async () => {
    const promise = controller.waitForBlockOfAttestation(101, "A");
    controller.onBlockImported("A");
    expect(await promise).toBe(true);
  });

  it("Too many promises - returns false", async () => {
    for (let i = 0; i < 16_384; i++) {
      void controller.waitForBlockOfAttestation(100, "A");
    }
    const promise = controller.waitForBlockOfAttestation(100, "A");
    expect(await promise).toBe(false);
  });

  it("Block comes on time - returns true", async () => {
    const promise = controller.waitForBlockOfAttestation(100, "A");
    controller.onBlockImported("A");
    expect(await promise).toBe(true);
  });

  it("Block waiters registered out of slot order - expires the earlier slot", async () => {
    const nextSlotPromise = controller.waitForBlockOfAttestation(101, "A");
    const currentSlotPromise = controller.waitForBlockOfAttestation(100, "B");
    controller.onSlot(101);
    expect(await currentSlotPromise).toBe(false);
    controller.onBlockImported("A");
    expect(await nextSlotPromise).toBe(true);
  });
});

describe("ReprocessController - payload of attestation", () => {
  let controller: ReprocessController;

  beforeEach(() => {
    controller = new ReprocessController(null);
  });

  it("Payload of an earlier block imported on time - returns true", async () => {
    const promise = controller.waitForPayloadOfAttestation(101, "A");
    controller.onPayloadImported("A");
    expect(await promise).toBe(true);
  });

  it("Payload import resolves waiters of the same root in every attestation slot - returns true", async () => {
    const currentSlotPromise = controller.waitForPayloadOfAttestation(101, "A");
    const nextSlotPromise = controller.waitForPayloadOfAttestation(102, "A");
    controller.onPayloadImported("A");
    expect(await Promise.all([currentSlotPromise, nextSlotPromise])).toEqual([true, true]);
  });

  it("Block import does not resolve a payload waiter", async () => {
    const promise = controller.waitForPayloadOfAttestation(101, "A");
    controller.onBlockImported("A");
    controller.onSlot(102);
    expect(await promise).toBe(false);
  });

  it("Payload import does not resolve a block waiter", async () => {
    const promise = controller.waitForBlockOfAttestation(101, "A");
    controller.onPayloadImported("A");
    controller.onSlot(102);
    expect(await promise).toBe(false);
  });

  it("Payload waiters share the limit with block waiters - returns false", async () => {
    for (let i = 0; i < 16_384; i++) {
      void controller.waitForBlockOfAttestation(100, "A");
    }
    const promise = controller.waitForPayloadOfAttestation(101, "B");
    expect(await promise).toBe(false);
  });

  it("Payload waiters registered out of slot order - expires the earlier slot", async () => {
    const nextSlotPromise = controller.waitForPayloadOfAttestation(101, "A");
    const currentSlotPromise = controller.waitForPayloadOfAttestation(100, "B");
    controller.onSlot(101);
    expect(await currentSlotPromise).toBe(false);
    controller.onPayloadImported("A");
    expect(await nextSlotPromise).toBe(true);
  });

  it("Block waiters share the limit with payload waiters, which resets on slot", async () => {
    for (let i = 0; i < 16_384; i++) {
      void controller.waitForPayloadOfAttestation(101, "A");
    }
    expect(await controller.waitForBlockOfAttestation(101, "B")).toBe(false);

    controller.onSlot(101);
    const promise = controller.waitForBlockOfAttestation(101, "B");
    controller.onBlockImported("B");
    expect(await promise).toBe(true);
  });
});
