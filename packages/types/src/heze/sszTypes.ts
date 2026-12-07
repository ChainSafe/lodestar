import {ContainerType, ProgressiveContainerType} from "@chainsafe/ssz";
import {ssz as gloasSsz} from "../gloas/index.js";
import {ssz as primitiveSsz} from "../primitive/index.js";

const {BLSSignature} = primitiveSsz;

function activeFields(count: number, gaps: number[] = []): boolean[] {
  return Array.from({length: count}, (_, index) => !gaps.includes(index));
}

export const DataColumnSidecar = gloasSsz.DataColumnSidecar;
export const DataColumnSidecars = gloasSsz.DataColumnSidecars;

const {
  eth1Data: _eth1Data,
  eth1DataVotes: _eth1DataVotes,
  eth1DepositIndex: _eth1DepositIndex,
  depositRequestsStartIndex: _depositRequestsStartIndex,
  ...gloasBeaconStateFields
} = gloasSsz.BeaconState.fields;

export const BeaconState = new ProgressiveContainerType(
  {...gloasBeaconStateFields},
  // [Modified in Heze:EIP8015] gaps keep the surviving generalized indices stable
  activeFields(46, [8, 9, 10, 28]),
  {typeName: "BeaconState", jsonCase: "eth2"}
);

const {eth1Data: _bodyEth1Data, deposits: _deposits, ...gloasBeaconBlockBodyFields} = gloasSsz.BeaconBlockBody.fields;

export const BeaconBlockBody = new ProgressiveContainerType(
  {...gloasBeaconBlockBodyFields},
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
  },
  {typeName: "BlockContents", jsonCase: "eth2"}
);
