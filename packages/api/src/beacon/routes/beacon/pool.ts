import {ProgressiveListCompositeType, Type, ValueOf} from "@chainsafe/ssz";
import {ChainForkConfig} from "@lodestar/config";
import {
  ForkAll,
  ForkName,
  ForkPostElectra,
  ForkPreElectra,
  PTC_SIZE,
  PTC_SIZE_IZAR,
  XMSS_SIGNATURE_SIZE,
  isForkPostElectra,
  isForkPostIzar,
} from "@lodestar/params";
import {
  ArrayOf,
  AttesterSlashing,
  CommitteeIndex,
  SingleAttestation,
  Slot,
  capella,
  phase0,
  ssz,
  sszTypesFor,
} from "@lodestar/types";
import {byteArrayEquals} from "@lodestar/utils";
import {
  EmptyArgs,
  EmptyMeta,
  EmptyMetaCodec,
  EmptyRequest,
  EmptyRequestCodec,
  EmptyResponseCodec,
  EmptyResponseData,
  WithVersion,
} from "../../../utils/codecs.js";
import {toForkName} from "../../../utils/fork.js";
import {fromHeaders} from "../../../utils/headers.js";
import {Endpoint, ResponseDataCodec, RouteDefinitions, Schema} from "../../../utils/index.js";
import {MetaHeader, VersionCodec, VersionMeta} from "../../../utils/metadata.js";

const SingleAttestationListTypePhase0 = ArrayOf(ssz.phase0.Attestation);
const SingleAttestationListTypeElectra = ArrayOf(ssz.electra.SingleAttestation);
const SingleAttestationListTypeIzar = ArrayOf(ssz.izar.SingleAttestation);
const AttestationListTypePhase0 = ArrayOf(ssz.phase0.Attestation);
const AttestationListTypeElectra = ArrayOf(ssz.electra.Attestation);
const SignedVoluntaryExitListType = ArrayOf(ssz.phase0.SignedVoluntaryExit);
const SignedBLSToExecutionChangeListType = ArrayOf(ssz.capella.SignedBLSToExecutionChange);
const SyncCommitteeMessageListType = ArrayOf(ssz.altair.SyncCommitteeMessage);
const PayloadAttestationListType = new ProgressiveListCompositeType(ssz.gloas.PayloadAttestation, {
  typeName: "PayloadAttestations",
});
const PayloadAttestationMessageListType = ArrayOf(ssz.gloas.PayloadAttestationMessage, PTC_SIZE);
const PayloadAttestationMessageListTypeIzar = ArrayOf(ssz.izar.PayloadAttestationMessage, PTC_SIZE_IZAR);

type AttestationListPhase0 = ValueOf<typeof AttestationListTypePhase0>;
type AttestationListElectra = ValueOf<typeof AttestationListTypeElectra>;
type AttestationList = AttestationListPhase0 | AttestationListElectra;

type SignedVoluntaryExitList = ValueOf<typeof SignedVoluntaryExitListType>;
type SignedBLSToExecutionChangeList = ValueOf<typeof SignedBLSToExecutionChangeListType>;
type SyncCommitteeMessageList = ValueOf<typeof SyncCommitteeMessageListType>;
type PayloadAttestationList = ValueOf<typeof PayloadAttestationListType>;
type PayloadAttestationMessageList = ValueOf<typeof PayloadAttestationMessageListType>;

function getPayloadAttestationMessageListType(fork: ForkName): typeof PayloadAttestationMessageListType {
  return isForkPostIzar(fork) ? PayloadAttestationMessageListTypeIzar : PayloadAttestationMessageListType;
}

const IZAR_PROPOSER_SLASHING_SIZE = ssz.izar.ProposerSlashing.minSize;

function getProposerSlashingType(isXmssSigned: boolean): typeof ssz.phase0.ProposerSlashing {
  return isXmssSigned ? ssz.izar.ProposerSlashing : ssz.phase0.ProposerSlashing;
}

function isXmssSigned(proposerSlashing: phase0.ProposerSlashing): boolean {
  return proposerSlashing.signedHeader1.signature.length === XMSS_SIGNATURE_SIZE;
}

/**
 * The headers of a proposer slashing carry XMSS signatures from Izar. Neither the endpoints nor the event have a version,
 * so the type is picked by the signature size, as in the validation of the slashing.
 */
export const ProposerSlashingCodec = {
  toJson: (data: phase0.ProposerSlashing) => getProposerSlashingType(isXmssSigned(data)).toJson(data),
  fromJson: (data: unknown) => {
    const signature = (data as {signed_header_1?: {signature?: string}}).signed_header_1?.signature ?? "";
    // Two hex characters per byte
    return getProposerSlashingType(signature.length >= 2 * XMSS_SIGNATURE_SIZE).fromJson(data);
  },
  serialize: (data: phase0.ProposerSlashing) => getProposerSlashingType(isXmssSigned(data)).serialize(data),
  deserialize: (data: Uint8Array) =>
    getProposerSlashingType(data.length === IZAR_PROPOSER_SLASHING_SIZE).deserialize(data),
};

/** The slashings of a list all have the same type */
const ProposerSlashingListCodec: ResponseDataCodec<phase0.ProposerSlashing[], EmptyMeta> = {
  toJson: (data) => data.map((slashing) => ProposerSlashingCodec.toJson(slashing)),
  fromJson: (data) => (data as unknown[]).map((slashing) => ProposerSlashingCodec.fromJson(slashing)),
  serialize: (data) => ArrayOf(getProposerSlashingType(data.some(isXmssSigned))).serialize(data),
  deserialize: (data) => ArrayOf(getProposerSlashingType(isIzarProposerSlashingList(data))).deserialize(data),
};

/**
 * The size alone is ambiguous, 26 Izar slashings are as long as 297 earlier ones. Both headers of a slashing start with
 * the same slot and proposer index, which tells where the second header of the first slashing is.
 */
function isIzarProposerSlashingList(data: Uint8Array): boolean {
  const header2Offset = IZAR_PROPOSER_SLASHING_SIZE / 2;
  return (
    data.length % IZAR_PROPOSER_SLASHING_SIZE === 0 &&
    byteArrayEquals(data.subarray(0, 16), data.subarray(header2Offset, header2Offset + 16))
  );
}

export type Endpoints = {
  /**
   * Get Attestations from operations pool
   * Retrieves attestations known by the node but not necessarily incorporated into any block
   */
  getPoolAttestationsV2: Endpoint<
    "GET",
    {slot?: Slot; committeeIndex?: CommitteeIndex},
    {query: {slot?: number; committee_index?: number}},
    AttestationList,
    VersionMeta
  >;

  /**
   * Get payload attestations from operations pool
   * Retrieves payload attestations known by the node but not necessarily incorporated into any block.
   */
  getPoolPayloadAttestations: Endpoint<
    "GET",
    {slot?: Slot},
    {query: {slot?: number}},
    PayloadAttestationList,
    VersionMeta
  >;

  /**
   * Get AttesterSlashings from operations pool
   * Retrieves attester slashings known by the node but not necessarily incorporated into any block
   */
  getPoolAttesterSlashingsV2: Endpoint<
    // ⏎
    "GET",
    EmptyArgs,
    EmptyRequest,
    AttesterSlashing<ForkAll>[],
    VersionMeta
  >;

  /**
   * Get ProposerSlashings from operations pool
   * Retrieves proposer slashings known by the node but not necessarily incorporated into any block
   */
  getPoolProposerSlashings: Endpoint<
    // ⏎
    "GET",
    EmptyArgs,
    EmptyRequest,
    phase0.ProposerSlashing[],
    EmptyMeta
  >;

  /**
   * Get SignedVoluntaryExit from operations pool
   * Retrieves voluntary exits known by the node but not necessarily incorporated into any block
   */
  getPoolVoluntaryExits: Endpoint<
    // ⏎
    "GET",
    EmptyArgs,
    EmptyRequest,
    SignedVoluntaryExitList,
    EmptyMeta
  >;

  /**
   * Get SignedBLSToExecutionChange from operations pool
   * Retrieves BLSToExecutionChange known by the node but not necessarily incorporated into any block
   */
  getPoolBLSToExecutionChanges: Endpoint<
    // ⏎
    "GET",
    EmptyArgs,
    EmptyRequest,
    SignedBLSToExecutionChangeList,
    EmptyMeta
  >;

  /**
   * Submit Attestation objects to node
   * Submits Attestation objects to the node.  Each attestation in the request body is processed individually.
   *
   * If an attestation is validated successfully the node MUST publish that attestation on the appropriate subnet.
   *
   * If one or more attestations fail validation the node MUST return a 400 error with details of which attestations have failed, and why.
   */
  submitPoolAttestationsV2: Endpoint<
    "POST",
    {signedAttestations: SingleAttestation[]},
    {body: unknown; headers: {[MetaHeader.Version]: string}},
    EmptyResponseData,
    EmptyMeta
  >;

  /**
   * Submit AttesterSlashing object to node's pool
   * Submits AttesterSlashing object to node's pool and if passes validation node MUST broadcast it to network.
   */
  submitPoolAttesterSlashingsV2: Endpoint<
    "POST",
    {attesterSlashing: AttesterSlashing<ForkAll>},
    {body: unknown; headers: {[MetaHeader.Version]: string}},
    EmptyResponseData,
    EmptyMeta
  >;

  /**
   * Submit ProposerSlashing object to node's pool
   * Submits ProposerSlashing object to node's pool and if passes validation  node MUST broadcast it to network.
   */
  submitPoolProposerSlashings: Endpoint<
    "POST",
    {proposerSlashing: phase0.ProposerSlashing},
    {body: unknown},
    EmptyResponseData,
    EmptyMeta
  >;

  /**
   * Submit SignedVoluntaryExit object to node's pool
   * Submits SignedVoluntaryExit object to node's pool and if passes validation node MUST broadcast it to network.
   */
  submitPoolVoluntaryExit: Endpoint<
    "POST",
    {signedVoluntaryExit: phase0.SignedVoluntaryExit},
    {body: unknown},
    EmptyResponseData,
    EmptyMeta
  >;

  /**
   * Submit SignedBLSToExecutionChange objects to node's pool
   * Submits SignedBLSToExecutionChange objects to node's pool and if passes validation node MUST broadcast it to network.
   */
  submitPoolBLSToExecutionChange: Endpoint<
    "POST",
    {blsToExecutionChanges: capella.SignedBLSToExecutionChange[]},
    {body: unknown},
    EmptyResponseData,
    EmptyMeta
  >;

  /**
   * Submit SyncCommitteeMessage objects to node's pool
   * Submits SyncCommitteeMessage objects to node's pool and if passes validation node MUST broadcast it to network.
   */
  submitPoolSyncCommitteeSignatures: Endpoint<
    "POST",
    {signatures: SyncCommitteeMessageList},
    {body: unknown},
    EmptyResponseData,
    EmptyMeta
  >;

  /**
   * Submit payload attestation messages
   * Submits payload attestation messages to the beacon node.
   */
  submitPayloadAttestationMessages: Endpoint<
    "POST",
    {payloadAttestationMessages: PayloadAttestationMessageList},
    {body: unknown; headers: {[MetaHeader.Version]: string}},
    EmptyResponseData,
    EmptyMeta
  >;
};

export function getDefinitions(config: ChainForkConfig): RouteDefinitions<Endpoints> {
  function getPayloadAttestationFork(messages: PayloadAttestationMessageList): ForkName {
    const fork = config.getForkName(messages[0]?.data.slot ?? 0);
    return isForkPostIzar(fork) ? fork : ForkName.gloas;
  }

  return {
    getPoolAttestationsV2: {
      url: "/eth/v2/beacon/pool/attestations",
      method: "GET",
      req: {
        writeReq: ({slot, committeeIndex}) => ({query: {slot, committee_index: committeeIndex}}),
        parseReq: ({query}) => ({slot: query.slot, committeeIndex: query.committee_index}),
        schema: {query: {slot: Schema.Uint, committee_index: Schema.Uint}},
      },
      resp: {
        data: WithVersion((fork) => (isForkPostElectra(fork) ? AttestationListTypeElectra : AttestationListTypePhase0)),
        meta: VersionCodec,
      },
    },
    getPoolPayloadAttestations: {
      url: "/eth/v1/beacon/pool/payload_attestations",
      method: "GET",
      req: {
        writeReq: ({slot}) => ({query: {slot}}),
        parseReq: ({query}) => ({slot: query.slot}),
        schema: {query: {slot: Schema.Uint}},
      },
      resp: {
        data: PayloadAttestationListType,
        meta: VersionCodec,
      },
    },
    getPoolAttesterSlashingsV2: {
      url: "/eth/v2/beacon/pool/attester_slashings",
      method: "GET",
      req: EmptyRequestCodec,
      resp: {
        data: WithVersion((fork) => ArrayOf(sszTypesFor(fork).AttesterSlashing as Type<AttesterSlashing<ForkAll>>)),
        meta: VersionCodec,
      },
    },
    getPoolProposerSlashings: {
      url: "/eth/v1/beacon/pool/proposer_slashings",
      method: "GET",
      req: EmptyRequestCodec,
      resp: {
        data: ProposerSlashingListCodec,
        meta: EmptyMetaCodec,
      },
    },
    getPoolVoluntaryExits: {
      url: "/eth/v1/beacon/pool/voluntary_exits",
      method: "GET",
      req: EmptyRequestCodec,
      resp: {
        data: SignedVoluntaryExitListType,
        meta: EmptyMetaCodec,
      },
    },
    getPoolBLSToExecutionChanges: {
      url: "/eth/v1/beacon/pool/bls_to_execution_changes",
      method: "GET",
      req: EmptyRequestCodec,
      resp: {
        data: SignedBLSToExecutionChangeListType,
        meta: EmptyMetaCodec,
      },
    },
    submitPoolAttestationsV2: {
      url: "/eth/v2/beacon/pool/attestations",
      method: "POST",
      req: {
        writeReqJson: ({signedAttestations}) => {
          const fork = config.getForkName(signedAttestations[0]?.data.slot ?? 0);
          return {
            body: isForkPostIzar(fork)
              ? SingleAttestationListTypeIzar.toJson(signedAttestations as SingleAttestation<ForkPostElectra>[])
              : isForkPostElectra(fork)
                ? SingleAttestationListTypeElectra.toJson(signedAttestations as SingleAttestation<ForkPostElectra>[])
                : SingleAttestationListTypePhase0.toJson(signedAttestations as SingleAttestation<ForkPreElectra>[]),
            headers: {[MetaHeader.Version]: fork},
          };
        },
        parseReqJson: ({body, headers}) => {
          const fork = toForkName(fromHeaders(headers, MetaHeader.Version));
          return {
            signedAttestations: isForkPostIzar(fork)
              ? SingleAttestationListTypeIzar.fromJson(body)
              : isForkPostElectra(fork)
                ? SingleAttestationListTypeElectra.fromJson(body)
                : SingleAttestationListTypePhase0.fromJson(body),
          };
        },
        writeReqSsz: ({signedAttestations}) => {
          const fork = config.getForkName(signedAttestations[0]?.data.slot ?? 0);
          return {
            body: isForkPostIzar(fork)
              ? SingleAttestationListTypeIzar.serialize(signedAttestations as SingleAttestation<ForkPostElectra>[])
              : isForkPostElectra(fork)
                ? SingleAttestationListTypeElectra.serialize(signedAttestations as SingleAttestation<ForkPostElectra>[])
                : SingleAttestationListTypePhase0.serialize(signedAttestations as SingleAttestation<ForkPreElectra>[]),
            headers: {[MetaHeader.Version]: fork},
          };
        },
        parseReqSsz: ({body, headers}) => {
          const fork = toForkName(fromHeaders(headers, MetaHeader.Version));
          return {
            signedAttestations: isForkPostIzar(fork)
              ? SingleAttestationListTypeIzar.deserialize(body)
              : isForkPostElectra(fork)
                ? SingleAttestationListTypeElectra.deserialize(body)
                : SingleAttestationListTypePhase0.deserialize(body),
          };
        },
        schema: {
          body: Schema.ObjectArray,
          headers: {[MetaHeader.Version]: Schema.String},
        },
      },
      resp: EmptyResponseCodec,
    },
    submitPoolAttesterSlashingsV2: {
      url: "/eth/v2/beacon/pool/attester_slashings",
      method: "POST",
      req: {
        writeReqJson: ({attesterSlashing}) => {
          const fork = config.getForkName(Number(attesterSlashing.attestation1.data.slot));
          return {
            body: sszTypesFor(fork).AttesterSlashing.toJson(attesterSlashing),
            headers: {[MetaHeader.Version]: fork},
          };
        },
        parseReqJson: ({body, headers}) => {
          const fork = toForkName(fromHeaders(headers, MetaHeader.Version));
          return {attesterSlashing: sszTypesFor(fork).AttesterSlashing.fromJson(body)};
        },
        writeReqSsz: ({attesterSlashing}) => {
          const fork = config.getForkName(Number(attesterSlashing.attestation1.data.slot));
          return {
            body: sszTypesFor(fork).AttesterSlashing.serialize(attesterSlashing),
            headers: {[MetaHeader.Version]: fork},
          };
        },
        parseReqSsz: ({body, headers}) => {
          const fork = toForkName(fromHeaders(headers, MetaHeader.Version));
          return {attesterSlashing: sszTypesFor(fork).AttesterSlashing.deserialize(body)};
        },
        schema: {
          body: Schema.Object,
          headers: {[MetaHeader.Version]: Schema.String},
        },
      },
      resp: EmptyResponseCodec,
    },
    submitPoolProposerSlashings: {
      url: "/eth/v1/beacon/pool/proposer_slashings",
      method: "POST",
      req: {
        writeReqJson: ({proposerSlashing}) => ({body: ProposerSlashingCodec.toJson(proposerSlashing)}),
        parseReqJson: ({body}) => ({proposerSlashing: ProposerSlashingCodec.fromJson(body)}),
        writeReqSsz: ({proposerSlashing}) => ({body: ProposerSlashingCodec.serialize(proposerSlashing)}),
        parseReqSsz: ({body}) => ({proposerSlashing: ProposerSlashingCodec.deserialize(body)}),
        schema: {
          body: Schema.Object,
        },
      },
      resp: EmptyResponseCodec,
    },
    submitPoolVoluntaryExit: {
      url: "/eth/v1/beacon/pool/voluntary_exits",
      method: "POST",
      req: {
        writeReqJson: ({signedVoluntaryExit}) => ({body: ssz.phase0.SignedVoluntaryExit.toJson(signedVoluntaryExit)}),
        parseReqJson: ({body}) => ({signedVoluntaryExit: ssz.phase0.SignedVoluntaryExit.fromJson(body)}),
        writeReqSsz: ({signedVoluntaryExit}) => ({body: ssz.phase0.SignedVoluntaryExit.serialize(signedVoluntaryExit)}),
        parseReqSsz: ({body}) => ({signedVoluntaryExit: ssz.phase0.SignedVoluntaryExit.deserialize(body)}),
        schema: {
          body: Schema.Object,
        },
      },
      resp: EmptyResponseCodec,
    },
    submitPoolBLSToExecutionChange: {
      url: "/eth/v1/beacon/pool/bls_to_execution_changes",
      method: "POST",
      req: {
        writeReqJson: ({blsToExecutionChanges}) => ({
          body: SignedBLSToExecutionChangeListType.toJson(blsToExecutionChanges),
        }),
        parseReqJson: ({body}) => ({blsToExecutionChanges: SignedBLSToExecutionChangeListType.fromJson(body)}),
        writeReqSsz: ({blsToExecutionChanges}) => ({
          body: SignedBLSToExecutionChangeListType.serialize(blsToExecutionChanges),
        }),
        parseReqSsz: ({body}) => ({blsToExecutionChanges: SignedBLSToExecutionChangeListType.deserialize(body)}),
        schema: {
          body: Schema.ObjectArray,
        },
      },
      resp: EmptyResponseCodec,
    },
    submitPoolSyncCommitteeSignatures: {
      url: "/eth/v1/beacon/pool/sync_committees",
      method: "POST",
      req: {
        writeReqJson: ({signatures}) => ({body: SyncCommitteeMessageListType.toJson(signatures)}),
        parseReqJson: ({body}) => ({signatures: SyncCommitteeMessageListType.fromJson(body)}),
        writeReqSsz: ({signatures}) => ({body: SyncCommitteeMessageListType.serialize(signatures)}),
        parseReqSsz: ({body}) => ({signatures: SyncCommitteeMessageListType.deserialize(body)}),
        schema: {
          body: Schema.ObjectArray,
        },
      },
      resp: EmptyResponseCodec,
    },
    submitPayloadAttestationMessages: {
      url: "/eth/v1/beacon/pool/payload_attestations",
      method: "POST",
      req: {
        writeReqJson: ({payloadAttestationMessages}) => {
          const fork = getPayloadAttestationFork(payloadAttestationMessages);
          return {
            body: getPayloadAttestationMessageListType(fork).toJson(payloadAttestationMessages),
            headers: {[MetaHeader.Version]: fork},
          };
        },
        parseReqJson: ({body, headers}) => {
          const fork = toForkName(fromHeaders(headers, MetaHeader.Version));
          return {payloadAttestationMessages: getPayloadAttestationMessageListType(fork).fromJson(body)};
        },
        writeReqSsz: ({payloadAttestationMessages}) => {
          const fork = getPayloadAttestationFork(payloadAttestationMessages);
          return {
            body: getPayloadAttestationMessageListType(fork).serialize(payloadAttestationMessages),
            headers: {[MetaHeader.Version]: fork},
          };
        },
        parseReqSsz: ({body, headers}) => {
          const fork = toForkName(fromHeaders(headers, MetaHeader.Version));
          return {payloadAttestationMessages: getPayloadAttestationMessageListType(fork).deserialize(body)};
        },
        schema: {
          body: Schema.ObjectArray,
          headers: {[MetaHeader.Version]: Schema.String},
        },
      },
      resp: EmptyResponseCodec,
    },
  };
}
