import path from "node:path";
import {createChainForkConfig} from "@lodestar/config";
import {getConfig} from "@lodestar/config/test-utils";
import {ACTIVE_PRESET, ForkName, ForkSeq, isForkPostGloas} from "@lodestar/params";
import {InputType} from "@lodestar/spec-test-util";
import {
  BeaconStateAllForks,
  CachedBeaconStateAllForks,
  CachedBeaconStateBellatrix,
  CachedBeaconStateCapella,
  CachedBeaconStateElectra,
  CachedBeaconStateGloas,
  CachedBeaconStateHeze,
  CachedBeaconStatePreHeze,
  ExecutionPayloadStatus,
  IndexedBuilderState,
  getBlockRootAtSlot,
} from "@lodestar/state-transition";
import * as blockFns from "@lodestar/state-transition/block";
import {
  AttesterSlashing,
  BeaconBlock,
  altair,
  bellatrix,
  capella,
  electra,
  gloas,
  heze,
  phase0,
  ssz,
  sszTypesFor,
} from "@lodestar/types";
import {createCachedBeaconStateTest} from "../../utils/cachedBeaconState.js";
import {ethereumConsensusSpecsTests} from "../specTestVersioning.js";
import {expectEqualBeaconState, inputTypeSszTreeViewDU} from "../utils/expectEqualBeaconState.js";
import {loadSpecTestConfig} from "../utils/loadSpecTestConfig.js";
import {specTestIterator} from "../utils/specTestIterator.js";
import {BaseSpecTest, RunnerType, TestRunnerFn, shouldVerify} from "../utils/types.js";

// Define above to re-use in sync_aggregate and sync_aggregate_random
const syncAggregate: BlockProcessFn<CachedBeaconStateAllForks> = (
  state,
  testCase: {sync_aggregate: altair.SyncAggregate}
) => {
  const block = ssz.altair.BeaconBlock.defaultValue();

  // processSyncAggregate() needs the full block to get the slot
  block.slot = state.slot;
  block.body.syncAggregate = ssz.altair.SyncAggregate.toViewDU(testCase["sync_aggregate"]);
  block.parentRoot = getBlockRootAtSlot(state, Math.max(block.slot, 1) - 1);

  blockFns.processSyncAggregate(state, block);
};

const operationFns: Record<string, BlockProcessFn<CachedBeaconStateAllForks>> = {
  attestation: (state, testCase: {attestation: phase0.Attestation}) => {
    const fork = state.config.getForkSeq(state.slot);
    blockFns.processAttestations(
      fork,
      state,
      [testCase.attestation],
      fork >= ForkSeq.gloas ? (state as CachedBeaconStateGloas).latestBlockHeader.slot : null
    );
  },

  attester_slashing: (state, testCase: BaseSpecTest & {attester_slashing: AttesterSlashing}) => {
    const fork = state.config.getForkSeq(state.slot);
    blockFns.processAttesterSlashing(fork, state, testCase.attester_slashing, shouldVerify(testCase));
  },

  block_header: (state, testCase: {block: phase0.BeaconBlock}) => {
    blockFns.processBlockHeader(state, testCase.block);
  },

  deposit: (state, testCase: {deposit: phase0.Deposit}) => {
    const fork = state.config.getForkSeq(state.slot);
    blockFns.processDeposit(fork, state as CachedBeaconStatePreHeze, testCase.deposit);
  },

  proposer_slashing: (state, testCase: {proposer_slashing: phase0.ProposerSlashing}) => {
    const fork = state.config.getForkSeq(state.slot);
    blockFns.processProposerSlashing(fork, state, testCase.proposer_slashing);
  },

  sync_aggregate: syncAggregate,
  sync_aggregate_random: syncAggregate,

  voluntary_exit: (state, testCase: {voluntary_exit: phase0.SignedVoluntaryExit}) => {
    const fork = state.config.getForkSeq(state.slot);
    blockFns.processVoluntaryExit(fork, state, testCase.voluntary_exit);
  },

  voluntary_exit_churn: (state, testCase: {voluntary_exit: phase0.SignedVoluntaryExit}) => {
    const fork = state.config.getForkSeq(state.slot);
    blockFns.processVoluntaryExit(fork, state, testCase.voluntary_exit);
  },

  execution_payload: (
    state,
    testCase: {
      body: bellatrix.BeaconBlockBody;
      execution: {execution_valid: boolean};
    }
  ) => {
    const fork = state.config.getForkSeq(state.slot);
    blockFns.processExecutionPayload(fork, state as CachedBeaconStateBellatrix, testCase.body, {
      executionPayloadStatus: testCase.execution.execution_valid
        ? ExecutionPayloadStatus.valid
        : ExecutionPayloadStatus.invalid,
    });
  },

  bls_to_execution_change: (state, testCase: {address_change: capella.SignedBLSToExecutionChange}) => {
    blockFns.processBlsToExecutionChange(state as CachedBeaconStateCapella, testCase.address_change);
  },

  withdrawals: (state, testCase: {execution_payload: capella.ExecutionPayload}) => {
    const fork = state.config.getForkSeq(state.slot);
    blockFns.processWithdrawals(fork, state as CachedBeaconStateCapella, testCase.execution_payload);
  },

  withdrawal_request: (state, testCase: {withdrawal_request: electra.WithdrawalRequest}) => {
    const fork = state.config.getForkSeq(state.slot);
    blockFns.processWithdrawalRequest(fork, state as CachedBeaconStateElectra, testCase.withdrawal_request);
  },

  deposit_request: (state, testCase: {deposit_request: electra.DepositRequest}) => {
    const fork = state.config.getForkSeq(state.slot);
    blockFns.processDepositRequest(fork, state as CachedBeaconStateElectra, testCase.deposit_request);
  },

  consolidation_request: (state, testCase: {consolidation_request: electra.ConsolidationRequest}) => {
    blockFns.processConsolidationRequest(state as CachedBeaconStateElectra, testCase.consolidation_request);
  },

  execution_payload_bid: (state, testCase: {execution_payload_bid: gloas.SignedExecutionPayloadBid}) => {
    blockFns.processExecutionPayloadBid(state as CachedBeaconStateGloas, testCase.execution_payload_bid);
  },

  parent_execution_payload: (state, testCase: {block: BeaconBlock}) => {
    blockFns.processParentExecutionPayload(
      state as CachedBeaconStateGloas | CachedBeaconStateHeze,
      testCase.block as gloas.BeaconBlock | heze.BeaconBlock
    );
  },

  payload_attestation: (state, testCase: {payload_attestation: gloas.PayloadAttestation}) => {
    blockFns.processPayloadAttestation(state as CachedBeaconStateGloas, testCase.payload_attestation);
  },

  builder_deposit_request: (state, testCase: {builder_deposit_request: gloas.BuilderDepositRequest}) => {
    blockFns.processBuilderDepositRequest(
      new IndexedBuilderState(state as CachedBeaconStateGloas | CachedBeaconStateHeze),
      testCase.builder_deposit_request
    );
  },

  builder_exit_request: (state, testCase: {builder_exit_request: gloas.BuilderExitRequest}) => {
    blockFns.processBuilderExitRequest(
      new IndexedBuilderState(state as CachedBeaconStateGloas | CachedBeaconStateHeze),
      testCase.builder_exit_request
    );
  },

  validator_pq_registration_request: (
    state,
    testCase: {validator_pq_registration_request: heze.ValidatorPQRegistrationRequest}
  ) => {
    const hezeState = state as CachedBeaconStateHeze;
    blockFns.processValidatorPqRegistrationRequest(
      hezeState,
      testCase.validator_pq_registration_request,
      new blockFns.IndexedValidatorPqRegistrations(hezeState)
    );
  },

  builder_pq_registration_request: (
    state,
    testCase: {builder_pq_registration_request: heze.BuilderPQRegistrationRequest}
  ) => {
    const hezeState = state as CachedBeaconStateHeze;
    blockFns.processBuilderPqRegistrationRequest(
      new IndexedBuilderState(hezeState),
      testCase.builder_pq_registration_request,
      new blockFns.IndexedBuilderPqRegistrations(hezeState)
    );
  },
};

export type BlockProcessFn<T extends CachedBeaconStateAllForks> = (state: T, testCase: any) => T | void;

export type OperationsTestCase = {
  meta?: {bls_setting?: bigint};
  pre: BeaconStateAllForks;
  post: BeaconStateAllForks;
  execution: {execution_valid: boolean};
};

const specTestDir = ethereumConsensusSpecsTests.testsDir(ACTIVE_PRESET);

const operations: TestRunnerFn<OperationsTestCase, BeaconStateAllForks> = (fork, testName) => {
  const operationFn = operationFns[testName];
  if (operationFn === undefined) {
    throw Error(`No operationFn for ${testName}`);
  }

  return {
    testFunction: (testcase, directoryName, testCaseName) => {
      const state = testcase.pre.clone();
      const epoch = (state.fork as phase0.Fork).epoch;
      const config = createChainForkConfig({
        ...getConfig(fork),
        ...loadSpecTestConfig(path.join(specTestDir, directoryName, testCaseName)),
        [`${fork.toUpperCase()}_FORK_EPOCH`]: epoch,
      });
      const cachedState = createCachedBeaconStateTest(state, config);

      const postState = operationFn(cachedState, testcase);
      if (postState !== undefined) {
        postState.commit();
        return postState;
      }
      state.commit();
      return state;
    },
    options: {
      inputTypes: {...inputTypeSszTreeViewDU, execution: InputType.YAML},
      sszTypes: {
        pre: ssz[fork].BeaconState,
        post: ssz[fork].BeaconState,
        attestation: sszTypesFor(fork).Attestation,
        attester_slashing: sszTypesFor(fork).AttesterSlashing,
        block: ssz[fork].BeaconBlock,
        body: ssz[fork].BeaconBlockBody,
        deposit: ssz.phase0.Deposit,
        proposer_slashing: ssz.phase0.ProposerSlashing,
        voluntary_exit: ssz.phase0.SignedVoluntaryExit,
        // Altair
        sync_aggregate: ssz.altair.SyncAggregate,
        // Bellatrix
        execution_payload:
          fork !== ForkName.phase0 && fork !== ForkName.altair
            ? sszTypesFor(fork).ExecutionPayload
            : ssz.bellatrix.ExecutionPayload,
        // Capella
        address_change: ssz.capella.SignedBLSToExecutionChange,
        // Electra
        withdrawal_request: ssz.electra.WithdrawalRequest,
        deposit_request: ssz.electra.DepositRequest,
        consolidation_request: ssz.electra.ConsolidationRequest,
        payload_attestation: ssz.gloas.PayloadAttestation,
        execution_payload_bid: isForkPostGloas(fork)
          ? sszTypesFor(fork).SignedExecutionPayloadBid
          : ssz.gloas.SignedExecutionPayloadBid,
        builder_deposit_request: ssz.gloas.BuilderDepositRequest,
        builder_exit_request: ssz.gloas.BuilderExitRequest,
        // Heze
        validator_pq_registration_request: ssz.heze.ValidatorPQRegistrationRequest,
        builder_pq_registration_request: ssz.heze.BuilderPQRegistrationRequest,
      },
      shouldError: (testCase) => testCase.post === undefined,
      // Only an ssz list limit violation is an expected input error, anything else is a decode bug
      shouldErrorOnInput: (error: Error, inputNames: Set<string>) =>
        !inputNames.has("post") && /over limit/.test(error.message),
      getExpected: (testCase) => testCase.post,
      expectFunc: (_testCase, expected, actual) => {
        expectEqualBeaconState(fork, expected, actual);
      },
      // Do not manually skip tests here, do it in packages/beacon-node/test/spec/presets/index.test.ts
    },
  };
};

specTestIterator(specTestDir, {
  operations: {type: RunnerType.default, fn: operations},
});
