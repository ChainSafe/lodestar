import {
  FINALIZED_ROOT_DEPTH_ELECTRA,
  FINALIZED_ROOT_DEPTH_GLOAS,
  ForkAll,
  ForkPostBellatrix,
  ForkPostDeneb,
  ForkPostElectra,
  ForkPostGloas,
  ForkPostHeze,
  ForkPostIzar,
  ForkPreGloas,
  ForkPreIzar,
} from "@lodestar/params";
import {
  Attestation,
  BeaconBlock,
  BeaconBlockBody,
  BlindedBeaconBlock,
  BlindedBeaconBlockBody,
  BlockContents,
  DataColumnSidecar,
  ExecutionPayload,
  ExecutionPayloadAndBlobsBundle,
  ExecutionPayloadHeader,
  ExecutionRequests,
  LightClientFinalityUpdate,
  LightClientUpdate,
  SignedBeaconBlock,
  SignedBlindedBeaconBlock,
  SignedBlockContents,
  SignedExecutionPayloadEnvelope,
  SignedExecutionPayloadEnvelopeContents,
  SingleAttestation,
} from "../types.js";

export function isExecutionPayload<F extends ForkPostBellatrix>(
  payload: ExecutionPayload<F> | ExecutionPayloadHeader<F>
): payload is ExecutionPayload<F> {
  // we just check transactionsRoot for determining as it the base field
  // that is present and differs from ExecutionPayload for all forks
  return (payload as ExecutionPayload<F>).transactions !== undefined;
}

export function isExecutionPayloadHeader<F extends ForkPostBellatrix>(
  payload: ExecutionPayload<F> | ExecutionPayloadHeader<F>
): payload is ExecutionPayloadHeader<F> {
  // we just check transactionsRoot for determining as it the base field
  // that is present and differs from ExecutionPayload for all forks
  return (payload as ExecutionPayloadHeader<F>).transactionsRoot !== undefined;
}

export function isExecutionPayloadAndBlobsBundle<F extends ForkPostDeneb>(
  data: ExecutionPayload<ForkPostBellatrix> | ExecutionPayloadAndBlobsBundle<F>
): data is ExecutionPayloadAndBlobsBundle<F> {
  return (data as ExecutionPayloadAndBlobsBundle<ForkPostDeneb>).blobsBundle !== undefined;
}

export function isBlindedBeaconBlock<F extends ForkPostBellatrix>(
  block: BeaconBlock<ForkAll> | BlockContents<ForkAll> | SignedBeaconBlock<ForkAll> | SignedBlockContents<ForkAll>
): block is BlindedBeaconBlock<F> {
  return (block as BeaconBlock).body !== null && isBlindedBeaconBlockBody((block as BeaconBlock).body);
}

export function isBlindedSignedBeaconBlock<F extends ForkPostBellatrix>(
  signedBlock: SignedBeaconBlock | SignedBlockContents
): signedBlock is SignedBlindedBeaconBlock<F> {
  return (signedBlock as SignedBlindedBeaconBlock<F>).message.body.executionPayloadHeader !== undefined;
}

export function isBlindedBeaconBlockBody<F extends ForkPostBellatrix>(
  body: BeaconBlockBody | BlindedBeaconBlockBody
): body is BlindedBeaconBlockBody<F> {
  return (body as BlindedBeaconBlockBody).executionPayloadHeader !== undefined;
}

export function isDenebBlockContents(
  data: BeaconBlock<ForkAll> | BlockContents<ForkAll> | SignedBeaconBlock<ForkAll> | SignedBlockContents<ForkAll>
): data is BlockContents<ForkPostDeneb & ForkPreIzar> {
  return (data as BlockContents<ForkPostDeneb & ForkPreIzar>).kzgProofs !== undefined;
}

export function isDenebSignedBlockContents(
  data: BeaconBlock | BlockContents | SignedBeaconBlock | SignedBlockContents
): data is SignedBlockContents<ForkPostDeneb & ForkPreGloas> {
  return "kzgProofs" in data && data.kzgProofs !== undefined;
}

export function isElectraAttestation(
  attestation: Attestation
): attestation is Attestation<ForkPostElectra & ForkPreIzar> {
  return (attestation as Attestation<ForkPostElectra & ForkPreIzar>).committeeBits !== undefined;
}

export function isElectraSingleAttestation(
  singleAttestation: SingleAttestation
): singleAttestation is SingleAttestation<ForkPostElectra> {
  return (singleAttestation as SingleAttestation<ForkPostElectra>).committeeIndex !== undefined;
}

export function isElectraLightClientUpdate(update: LightClientUpdate): update is LightClientUpdate<ForkPostElectra> {
  const updatePostElectra = update as LightClientUpdate<ForkPostElectra>;
  return (
    updatePostElectra.finalityBranch !== undefined &&
    (updatePostElectra.finalityBranch.length === FINALIZED_ROOT_DEPTH_ELECTRA ||
      updatePostElectra.finalityBranch.length === FINALIZED_ROOT_DEPTH_GLOAS)
  );
}

export function isELectraLightClientFinalityUpdate(
  update: LightClientFinalityUpdate
): update is LightClientFinalityUpdate<ForkPostElectra> {
  const updatePostElectra = update as LightClientUpdate<ForkPostElectra>;
  return (
    updatePostElectra.finalityBranch !== undefined &&
    (updatePostElectra.finalityBranch.length === FINALIZED_ROOT_DEPTH_ELECTRA ||
      updatePostElectra.finalityBranch.length === FINALIZED_ROOT_DEPTH_GLOAS)
  );
}

export function isGloasBeaconBlock(block: BeaconBlock): block is BeaconBlock<ForkPostGloas & ForkPreIzar>;
export function isGloasBeaconBlock(block: BeaconBlock<ForkAll>): block is BeaconBlock<ForkPostGloas>;
export function isGloasBeaconBlock(block: BeaconBlock<ForkAll>): block is BeaconBlock<ForkPostGloas> {
  return (block.body as BeaconBlockBody<ForkPostGloas>).signedExecutionPayloadBid !== undefined;
}

export function isHezeExecutionRequests(
  requests: ExecutionRequests<ForkPostGloas>
): requests is ExecutionRequests<ForkPostHeze> {
  return (requests as ExecutionRequests<ForkPostHeze>).validatorPqRegistrations !== undefined;
}

export function isIzarExecutionRequests(
  requests: ExecutionRequests<ForkPostGloas>
): requests is ExecutionRequests<ForkPostIzar> {
  return (requests as ExecutionRequests<ForkPostIzar>).legacyBuilderDeposits !== undefined;
}

export function isGloasDataColumnSidecar(sidecar: DataColumnSidecar): sidecar is DataColumnSidecar<ForkPostGloas> {
  return (sidecar as DataColumnSidecar<ForkPostGloas>).beaconBlockRoot !== undefined;
}

export function isSignedExecutionPayloadEnvelopeContents(
  signedEnvelope: SignedExecutionPayloadEnvelopeContents | SignedExecutionPayloadEnvelope
): signedEnvelope is SignedExecutionPayloadEnvelopeContents {
  return (signedEnvelope as SignedExecutionPayloadEnvelopeContents).signedExecutionPayloadEnvelope !== undefined;
}
