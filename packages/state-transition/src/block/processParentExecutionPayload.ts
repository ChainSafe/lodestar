import {ForkPostGloas, ForkSeq, SLOTS_PER_EPOCH, SLOTS_PER_HISTORICAL_ROOT} from "@lodestar/params";
import {BeaconBlock, ExecutionRequests, heze, ssz} from "@lodestar/types";
import {byteArrayEquals, toRootHex} from "@lodestar/utils";
import {CachedBeaconStateGloas, CachedBeaconStateHeze} from "../types.js";
import {computeEpochAtSlot} from "../util/epoch.js";
import {IndexedBuilderState} from "./indexedBuilderState.js";
import {processBuilderDepositRequest} from "./processBuilderDepositRequest.js";
import {processBuilderExitRequest} from "./processBuilderExitRequest.js";
import {
  IndexedBuilderPqRegistrations,
  processBuilderPqRegistrationRequest,
} from "./processBuilderPqRegistrationRequest.js";
import {processConsolidationRequest} from "./processConsolidationRequest.js";
import {processDepositRequest} from "./processDepositRequest.js";
import {processSetSweepThresholdRequest} from "./processSetSweepThresholdRequest.js";
import {processValidatorPqRegistrationRequest} from "./processValidatorPqRegistrationRequest.js";
import {processWithdrawalRequest} from "./processWithdrawalRequest.js";

/**
 * Process parent execution payload effects as the first step of processBlock.
 *
 * Spec: https://github.com/ethereum/consensus-specs/blob/v1.7.0-alpha.6/specs/gloas/beacon-chain.md#new-process_parent_execution_payload
 */
export function processParentExecutionPayload(
  state: CachedBeaconStateGloas | CachedBeaconStateHeze,
  block: BeaconBlock<ForkPostGloas>
): void {
  const fork = state.config.getForkSeq(state.slot);
  const bid = block.body.signedExecutionPayloadBid.message;
  const parentBid = state.latestExecutionPayloadBid;
  const requests = block.body.parentExecutionRequests;

  const isParentBlockFull = byteArrayEquals(bid.parentBlockHash, parentBid.blockHash);
  if (!isParentBlockFull) {
    // Parent was EMPTY -- no execution requests expected
    assertEmptyExecutionRequests(fork, requests);
    return;
  }

  let requestsRoot: Uint8Array;
  if (fork >= ForkSeq.heze && computeEpochAtSlot(parentBid.slot) < state.config.HEZE_FORK_EPOCH) {
    // Parent was FULL before the fork -- its bid commits to the Gloas type
    const hezeRequests = requests as heze.ExecutionRequests;
    if (hezeRequests.validatorPqRegistrations.length !== 0 || hezeRequests.builderPqRegistrations.length !== 0) {
      throw new Error("Pre-Heze parent execution requests cannot include PQ registration requests");
    }
    if (hezeRequests.sweepThresholds.length !== 0) {
      throw new Error("Pre-Heze parent execution requests cannot include set sweep threshold requests");
    }
    requestsRoot = ssz.gloas.ExecutionRequests.hashTreeRoot({
      deposits: hezeRequests.deposits,
      withdrawals: hezeRequests.withdrawals,
      consolidations: hezeRequests.consolidations,
      builderDeposits: hezeRequests.builderDeposits,
      builderExits: hezeRequests.builderExits,
    });
  } else {
    requestsRoot =
      fork >= ForkSeq.heze
        ? ssz.heze.ExecutionRequests.hashTreeRoot(requests as heze.ExecutionRequests)
        : ssz.gloas.ExecutionRequests.hashTreeRoot(requests);
  }

  // Parent was FULL -- verify the bid commitment and apply the payload
  if (!byteArrayEquals(requestsRoot, parentBid.executionRequestsRoot)) {
    throw new Error(
      `Parent execution requests root mismatch actual=${toRootHex(requestsRoot)} expected=${toRootHex(parentBid.executionRequestsRoot)}`
    );
  }

  applyParentExecutionPayload(state, requests);
}

/**
 * Process the parent's execution requests, queue the builder payment, update payload availability,
 * and update the latest block hash.
 *
 * Called from processParentExecutionPayload during block processing, and from the validator during
 * block production before computing withdrawals.
 *
 * Spec: https://github.com/ethereum/consensus-specs/blob/v1.7.0-alpha.6/specs/gloas/beacon-chain.md#new-apply_parent_execution_payload
 */
export function applyParentExecutionPayload(
  state: CachedBeaconStateGloas | CachedBeaconStateHeze,
  requests: ExecutionRequests<ForkPostGloas>
): void {
  const fork = state.config.getForkSeq(state.slot);
  const parentBid = state.latestExecutionPayloadBid;
  const parentSlot = state.latestBlockHeader.slot;
  const parentEpoch = computeEpochAtSlot(parentSlot);
  const currentEpoch = computeEpochAtSlot(state.slot);

  // Settle the builder payment before the requests so that a builder exit request
  // is rejected while the payment is pending
  if (parentEpoch === currentEpoch) {
    settleBuilderPayment(state, SLOTS_PER_EPOCH + (parentSlot % SLOTS_PER_EPOCH));
  } else if (parentEpoch === currentEpoch - 1) {
    settleBuilderPayment(state, parentSlot % SLOTS_PER_EPOCH);
  } else if (parentBid.value > 0) {
    // Parent is older than the previous epoch, its payment entry has been evicted from
    // builder_pending_payments. Append the withdrawal directly.
    state.builderPendingWithdrawals.push(
      ssz.gloas.BuilderPendingWithdrawal.toViewDU({
        feeRecipient: parentBid.feeRecipient,
        amount: parentBid.value,
        builderIndex: parentBid.builderIndex,
      })
    );
  }

  // Process execution requests from parent's payload. The execution
  // requests are processed at state.slot (child's slot), not the parent's slot.
  for (const deposit of requests.deposits) {
    processDepositRequest(fork, state, deposit);
  }

  for (const withdrawal of requests.withdrawals) {
    processWithdrawalRequest(fork, state, withdrawal);
  }

  for (const consolidation of requests.consolidations) {
    processConsolidationRequest(state, consolidation);
  }

  const hezeRequests = fork >= ForkSeq.heze ? (requests as heze.ExecutionRequests) : null;
  const hasBuilderPqRegistrations = hezeRequests !== null && hezeRequests.builderPqRegistrations.length > 0;
  const indexedBuilderState =
    requests.builderDeposits.length > 0 || requests.builderExits.length > 0 || hasBuilderPqRegistrations
      ? new IndexedBuilderState(state)
      : null;

  if (indexedBuilderState !== null) {
    for (const builderDeposit of requests.builderDeposits) {
      processBuilderDepositRequest(indexedBuilderState, builderDeposit);
    }
    for (const builderExit of requests.builderExits) {
      processBuilderExitRequest(indexedBuilderState, builderExit);
    }
  }

  if (hezeRequests !== null) {
    const hezeState = state as CachedBeaconStateHeze;
    for (const request of hezeRequests.validatorPqRegistrations) {
      processValidatorPqRegistrationRequest(hezeState, request);
    }
    if (indexedBuilderState !== null && hezeRequests.builderPqRegistrations.length > 0) {
      const indexedBuilderPqRegistrations = new IndexedBuilderPqRegistrations(hezeState);
      for (const request of hezeRequests.builderPqRegistrations) {
        processBuilderPqRegistrationRequest(indexedBuilderState, request, indexedBuilderPqRegistrations);
      }
    }
    for (const request of hezeRequests.sweepThresholds) {
      processSetSweepThresholdRequest(hezeState, request);
    }
  }

  // Update parent payload availability and latest block hash
  state.executionPayloadAvailability.set(parentSlot % SLOTS_PER_HISTORICAL_ROOT, true);
  state.latestBlockHash = parentBid.blockHash;
}

/**
 * Settle a builder payment at the given index: move its withdrawal (if any) to the
 * pending withdrawals list and clear the payment slot.
 *
 * Spec: https://github.com/ethereum/consensus-specs/blob/v1.7.0-alpha.6/specs/gloas/beacon-chain.md#new-settle_builder_payment
 */
function settleBuilderPayment(state: CachedBeaconStateGloas | CachedBeaconStateHeze, paymentIndex: number): void {
  if (paymentIndex >= state.builderPendingPayments.length) {
    throw new Error(
      `Invalid builder payment index paymentIndex=${paymentIndex} limit=${state.builderPendingPayments.length}`
    );
  }
  const payment = state.builderPendingPayments.get(paymentIndex).clone();
  if (payment.withdrawal.amount > 0) {
    state.builderPendingWithdrawals.push(payment.withdrawal);
  }
  state.builderPendingPayments.set(paymentIndex, ssz.gloas.BuilderPendingPayment.defaultViewDU());
}

function assertEmptyExecutionRequests(fork: ForkSeq, requests: ExecutionRequests<ForkPostGloas>): void {
  const hezeRequests = fork >= ForkSeq.heze ? (requests as heze.ExecutionRequests) : null;
  if (
    requests.deposits.length !== 0 ||
    requests.withdrawals.length !== 0 ||
    requests.consolidations.length !== 0 ||
    requests.builderDeposits.length !== 0 ||
    requests.builderExits.length !== 0 ||
    (hezeRequests !== null &&
      (hezeRequests.validatorPqRegistrations.length !== 0 ||
        hezeRequests.builderPqRegistrations.length !== 0 ||
        hezeRequests.sweepThresholds.length !== 0))
  ) {
    throw new Error("Parent execution requests must be empty when parent block is EMPTY");
  }
}
