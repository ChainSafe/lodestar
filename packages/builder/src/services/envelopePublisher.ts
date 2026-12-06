import {type ApiClient, routes} from "@lodestar/api";
import {isForkPostGloas} from "@lodestar/params";
import {type BuilderIndex, type RootHex, type SignedExecutionPayloadEnvelope, ssz, sszTypesFor} from "@lodestar/types";
import {LodestarError, defer, toRootHex} from "@lodestar/utils";
import type {BidIdentity, BidLedger} from "./bidLedger.js";
import type {BuilderSigner} from "./builderSigner.js";
import type {ExecutionPayloadEnvelopeContents} from "./executionPayloadEnvelope.js";

export type EnvelopeSelectionIdentity = BidIdentity & {blockRoot: RootHex};

export type EnvelopePublisherModules = {
  api: ApiClient;
  signer: BuilderSigner;
  ledger: BidLedger;
  builderIndex: BuilderIndex;
};

export enum EnvelopePublisherErrorCode {
  BUILDER_INDEX_MISMATCH = "ENVELOPE_PUBLISHER_ERROR_BUILDER_INDEX_MISMATCH",
  SELECTION_NOT_RECORDED = "ENVELOPE_PUBLISHER_ERROR_SELECTION_NOT_RECORDED",
}

export type EnvelopePublisherErrorType =
  | {
      code: EnvelopePublisherErrorCode.BUILDER_INDEX_MISMATCH;
      builderIndex: BuilderIndex;
      envelopeBuilderIndex: BuilderIndex;
    }
  | ({code: EnvelopePublisherErrorCode.SELECTION_NOT_RECORDED} & EnvelopeSelectionIdentity);

export class EnvelopePublisherError extends LodestarError<EnvelopePublisherErrorType> {}

export type EnvelopePublicationResult =
  | {status: "published"; signedEnvelope: SignedExecutionPayloadEnvelope}
  | {status: "duplicate"};

type ActivePublication = {
  controller: AbortController;
  promise: Promise<EnvelopePublicationResult>;
  waiters: number;
};

/** Signs and submits an envelope for a recorded local selection. */
export class EnvelopePublisher {
  private readonly activePublications = new Map<RootHex, ActivePublication>();

  constructor(private readonly modules: EnvelopePublisherModules) {}

  /** `timeoutMs` limits the request of this publication, the timeout of the api client applies if not set */
  async publish(
    contents: ExecutionPayloadEnvelopeContents,
    signal: AbortSignal,
    timeoutMs?: number
  ): Promise<EnvelopePublicationResult> {
    signal.throwIfAborted();

    const {api, builderIndex, ledger, signer} = this.modules;
    const {envelope} = contents;
    if (envelope.builderIndex !== builderIndex) {
      throw new EnvelopePublisherError(
        {
          code: EnvelopePublisherErrorCode.BUILDER_INDEX_MISMATCH,
          builderIndex,
          envelopeBuilderIndex: envelope.builderIndex,
        },
        `Envelope builder index does not match local builder index builderIndex=${builderIndex} envelopeBuilderIndex=${envelope.builderIndex}`
      );
    }

    const identity: EnvelopeSelectionIdentity = {
      slot: envelope.payload.slotNumber,
      parentBlockHash: toRootHex(envelope.payload.parentHash),
      parentBlockRoot: toRootHex(envelope.parentBeaconBlockRoot),
      blockHash: toRootHex(envelope.payload.blockHash),
      blockRoot: toRootHex(envelope.beaconBlockRoot),
    };
    if (!ledger.hasWon(identity, identity.blockRoot)) {
      throw new EnvelopePublisherError(
        {code: EnvelopePublisherErrorCode.SELECTION_NOT_RECORDED, ...identity},
        `Envelope selection is not recorded slot=${identity.slot} blockRoot=${identity.blockRoot} blockHash=${identity.blockHash}`
      );
    }

    const fork = signer.config.getForkName(identity.slot);
    const envelopeType = isForkPostGloas(fork)
      ? sszTypesFor(fork).ExecutionPayloadEnvelope
      : ssz.gloas.ExecutionPayloadEnvelope;
    const envelopeRoot = toRootHex(envelopeType.hashTreeRoot(envelope));
    ledger.recordReveal(identity.slot, identity.blockRoot, identity.blockHash, envelopeRoot);
    if (ledger.hasPublishedReveal(identity.blockRoot)) {
      return {status: "duplicate"};
    }

    let publication = this.activePublications.get(identity.blockRoot);
    if (publication === undefined) {
      const controller = new AbortController();
      publication = {
        controller,
        waiters: 0,
        promise: this.publishEnvelope(
          contents,
          identity,
          envelopeRoot,
          api,
          ledger,
          signer,
          controller.signal,
          timeoutMs
        ).finally(() => {
          if (this.activePublications.get(identity.blockRoot)?.controller === controller) {
            this.activePublications.delete(identity.blockRoot);
          }
        }),
      };
      this.activePublications.set(identity.blockRoot, publication);
    }
    return this.waitForPublication(identity.blockRoot, publication, signal);
  }

  private async waitForPublication(
    blockRoot: RootHex,
    publication: ActivePublication,
    signal: AbortSignal
  ): Promise<EnvelopePublicationResult> {
    const aborted = defer<never>();
    const onAbort = (): void => aborted.reject(signal.reason);
    publication.waiters++;
    signal.addEventListener("abort", onAbort, {once: true});
    if (signal.aborted) onAbort();

    try {
      return await Promise.race([publication.promise, aborted.promise]);
    } finally {
      signal.removeEventListener("abort", onAbort);
      publication.waiters--;
      if (publication.waiters === 0 && signal.aborted) {
        if (this.activePublications.get(blockRoot) === publication) {
          this.activePublications.delete(blockRoot);
        }
        publication.controller.abort(signal.reason);
      }
    }
  }

  private async publishEnvelope(
    contents: ExecutionPayloadEnvelopeContents,
    identity: EnvelopeSelectionIdentity,
    envelopeRoot: RootHex,
    api: ApiClient,
    ledger: BidLedger,
    signer: BuilderSigner,
    signal: AbortSignal,
    timeoutMs?: number
  ): Promise<EnvelopePublicationResult> {
    const signedEnvelope = signer.signExecutionPayloadEnvelope(contents.envelope);

    const response = await api.beacon.publishExecutionPayloadEnvelope(
      {
        signedEnvelopeOrContents: {
          signedExecutionPayloadEnvelope: signedEnvelope,
          kzgProofs: contents.kzgProofs,
          blobs: contents.blobs,
        },
        broadcastValidation: routes.beacon.BroadcastValidation.gossip,
      },
      {signal, timeoutMs}
    );
    response.assertOk();
    ledger.recordRevealPublished(identity.slot, identity.blockRoot, identity.blockHash, envelopeRoot);
    return {status: "published", signedEnvelope};
  }
}
