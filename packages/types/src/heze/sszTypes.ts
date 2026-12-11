import {ContainerType, ProgressiveContainerType, ProgressiveListCompositeType} from "@chainsafe/ssz";
import {
  MAX_BUILDER_PQ_REGISTRATION_REQUESTS_PER_PAYLOAD,
  MAX_SET_SWEEP_THRESHOLD_REQUESTS_PER_PAYLOAD,
  MAX_VALIDATOR_PQ_REGISTRATION_REQUESTS_PER_PAYLOAD,
} from "@lodestar/params";
import {ssz as gloasSsz} from "../gloas/index.js";
import {ssz as primitiveSsz} from "../primitive/index.js";

const {BLSPubkey, BLSSignature, Bytes36, Bytes72, ExecutionAddress, Gwei, ValidatorIndex} = primitiveSsz;

function activeFields(count: number, gaps: number[] = []): boolean[] {
  return Array.from({length: count}, (_, index) => !gaps.includes(index));
}

export const DataColumnSidecar = gloasSsz.DataColumnSidecar;
export const DataColumnSidecars = gloasSsz.DataColumnSidecars;

// New in HEZE:EIP8483
export const ValidatorPQRegistrationRequest = new ContainerType(
  {
    sourceAddress: ExecutionAddress,
    validatorPubkey: BLSPubkey,
    pqData: Bytes72,
  },
  {typeName: "ValidatorPQRegistrationRequest", jsonCase: "eth2"}
);
export const ValidatorPQRegistrationRequests = new ProgressiveListCompositeType(ValidatorPQRegistrationRequest, {
  typeName: "ValidatorPQRegistrationRequests",
  limit: MAX_VALIDATOR_PQ_REGISTRATION_REQUESTS_PER_PAYLOAD,
});

export const ValidatorPQRegistration = new ContainerType(
  {
    validatorIndex: ValidatorIndex,
    pqData: Bytes72,
  },
  {typeName: "ValidatorPQRegistration", jsonCase: "eth2"}
);
export const ValidatorPQRegistrations = new ProgressiveListCompositeType(ValidatorPQRegistration, {
  typeName: "ValidatorPQRegistrations",
});

export const BuilderPQRegistrationRequest = new ContainerType(
  {
    sourceAddress: ExecutionAddress,
    builderPubkey: BLSPubkey,
    pqData: Bytes36,
  },
  {typeName: "BuilderPQRegistrationRequest", jsonCase: "eth2"}
);
export const BuilderPQRegistrationRequests = new ProgressiveListCompositeType(BuilderPQRegistrationRequest, {
  typeName: "BuilderPQRegistrationRequests",
  limit: MAX_BUILDER_PQ_REGISTRATION_REQUESTS_PER_PAYLOAD,
});

export const BuilderPQRegistration = new ContainerType(
  {
    builderPubkey: BLSPubkey,
    pqData: Bytes36,
  },
  {typeName: "BuilderPQRegistration", jsonCase: "eth2"}
);
export const BuilderPQRegistrations = new ProgressiveListCompositeType(BuilderPQRegistration, {
  typeName: "BuilderPQRegistrations",
});

// New in HEZE:EIP8148
export const SetSweepThresholdRequest = new ContainerType(
  {
    sourceAddress: ExecutionAddress,
    validatorPubkey: BLSPubkey,
    threshold: Gwei,
  },
  {typeName: "SetSweepThresholdRequest", jsonCase: "eth2"}
);
export const SweepThresholdRequests = new ProgressiveListCompositeType(SetSweepThresholdRequest, {
  typeName: "SweepThresholdRequests",
  limit: MAX_SET_SWEEP_THRESHOLD_REQUESTS_PER_PAYLOAD,
});

export const ExecutionRequests = new ProgressiveContainerType(
  {
    ...gloasSsz.ExecutionRequests.fields,
    validatorPqRegistrations: ValidatorPQRegistrationRequests,
    builderPqRegistrations: BuilderPQRegistrationRequests,
    sweepThresholds: SweepThresholdRequests,
  },
  activeFields(8),
  {typeName: "ExecutionRequests", jsonCase: "eth2"}
);

export const NewPayloadRequest = new ProgressiveContainerType(
  {
    ...gloasSsz.NewPayloadRequest.fields,
    executionRequests: ExecutionRequests,
  },
  activeFields(4),
  {typeName: "NewPayloadRequest", jsonCase: "eth2"}
);

export const ExecutionPayloadEnvelope = new ProgressiveContainerType(
  {
    ...gloasSsz.ExecutionPayloadEnvelope.fields,
    executionRequests: ExecutionRequests,
  },
  activeFields(5),
  {typeName: "ExecutionPayloadEnvelope", jsonCase: "eth2", cachePermanentRootStruct: true}
);

export const SignedExecutionPayloadEnvelope = new ContainerType(
  {
    message: ExecutionPayloadEnvelope,
    signature: BLSSignature,
  },
  {typeName: "SignedExecutionPayloadEnvelope", jsonCase: "eth2"}
);

export const ExecutionPayloadHeaderEnvelope = new ProgressiveContainerType(
  {
    ...gloasSsz.ExecutionPayloadHeaderEnvelope.fields,
    executionRequests: ExecutionRequests,
  },
  activeFields(5),
  {typeName: "ExecutionPayloadHeaderEnvelope", jsonCase: "eth2"}
);

export const SignedExecutionPayloadHeaderEnvelope = new ContainerType(
  {
    message: ExecutionPayloadHeaderEnvelope,
    signature: BLSSignature,
  },
  {typeName: "SignedExecutionPayloadHeaderEnvelope", jsonCase: "eth2"}
);

export const SignedExecutionPayloadEnvelopeContents = new ContainerType(
  {
    ...gloasSsz.SignedExecutionPayloadEnvelopeContents.fields,
    signedExecutionPayloadEnvelope: SignedExecutionPayloadEnvelope,
  },
  {typeName: "SignedExecutionPayloadEnvelopeContents", jsonCase: "eth2"}
);

const {
  eth1Data: _eth1Data,
  eth1DataVotes: _eth1DataVotes,
  eth1DepositIndex: _eth1DepositIndex,
  depositRequestsStartIndex: _depositRequestsStartIndex,
  ...gloasBeaconStateFields
} = gloasSsz.BeaconState.fields;

export const BeaconState = new ProgressiveContainerType(
  {
    ...gloasBeaconStateFields,
    validatorPqRegistrations: ValidatorPQRegistrations,
    builderPqRegistrations: BuilderPQRegistrations,
  },
  // [Modified in Heze:EIP8015] gaps keep the surviving generalized indices stable
  activeFields(48, [8, 9, 10, 28]),
  {typeName: "BeaconState", jsonCase: "eth2"}
);

const {eth1Data: _bodyEth1Data, deposits: _deposits, ...gloasBeaconBlockBodyFields} = gloasSsz.BeaconBlockBody.fields;

export const BeaconBlockBody = new ProgressiveContainerType(
  {
    ...gloasBeaconBlockBodyFields,
    parentExecutionRequests: ExecutionRequests,
  },
  // [Modified in Heze:EIP8015] gaps keep the surviving generalized indices stable
  activeFields(13, [1, 6]),
  {typeName: "BeaconBlockBody", jsonCase: "eth2", cachePermanentRootStruct: true}
);

export const BeaconBlock = new ContainerType(
  {
    ...gloasSsz.BeaconBlock.fields,
    body: BeaconBlockBody,
  },
  {typeName: "BeaconBlock", jsonCase: "eth2", cachePermanentRootStruct: true}
);

export const SignedBeaconBlock = new ContainerType(
  {
    message: BeaconBlock,
    signature: BLSSignature,
  },
  {typeName: "SignedBeaconBlock", jsonCase: "eth2"}
);

export const BlockContents = new ContainerType(
  {
    ...gloasSsz.BlockContents.fields,
    block: BeaconBlock,
    executionPayloadEnvelope: ExecutionPayloadEnvelope,
  },
  {typeName: "BlockContents", jsonCase: "eth2"}
);
