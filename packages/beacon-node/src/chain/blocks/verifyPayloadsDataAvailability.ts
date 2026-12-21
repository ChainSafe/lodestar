import {ChainForkConfig} from "@lodestar/config";
import {DataAvailabilityStatus} from "@lodestar/state-transition";
import {gloas} from "@lodestar/types";
import {TimeoutError} from "@lodestar/utils";
import type {ClTelemetry} from "../pq/telemetry/cl.js";
import {PayloadEnvelopeInput} from "../seenCache/seenPayloadEnvelopeInput.js";
import {PayloadError, PayloadErrorCode} from "./importExecutionPayload.js";

/**
 * Verifies that all payload envelope inputs have their data columns available.
 * - Waits a max of one slot duration of the payload's fork for all data to be available
 * - Returns the time at which all data was available, in Unix milliseconds
 * - Returns the data availability status for each payload input
 * - Tells `cl` of the decision for each input with an envelope, as it is made
 */
export async function verifyPayloadsDataAvailability(
  config: ChainForkConfig,
  payloadInputs: PayloadEnvelopeInput[],
  signal: AbortSignal,
  cl: ClTelemetry | null = null
): Promise<{
  dataAvailabilityStatuses: DataAvailabilityStatus[];
  availableTimeMs: number;
}> {
  const promises: Promise<gloas.DataColumnSidecar[]>[] = [];
  for (const payloadInput of payloadInputs) {
    const signedEnvelope = cl !== null && payloadInput.hasPayloadEnvelope() ? payloadInput.getPayloadEnvelope() : null;
    if (!payloadInput.hasAllData()) {
      // Sync and reconstruction keep pulling the data columns from the network while we wait
      promises.push(
        payloadInput.waitForAllData(config.getSlotDurationMs(payloadInput.forkName), signal).then(
          (columns) => {
            if (signedEnvelope !== null) cl?.envelopeDataAvailable(signedEnvelope);
            return columns;
          },
          (e) => {
            if (signedEnvelope !== null) cl?.envelopeDataUnavailable(signedEnvelope, e);
            if (e instanceof TimeoutError) {
              throw new PayloadError(payloadInput, {code: PayloadErrorCode.DATA_UNAVAILABLE});
            }
            throw e;
          }
        )
      );
    } else if (signedEnvelope !== null && !payloadInput.daOutOfRange) {
      // Out of the data availability window there is no decision on the data, only its bypass
      cl?.envelopeDataAvailable(signedEnvelope);
    }
  }
  await Promise.all(promises);

  const availableTimeMs =
    Math.max(0, Math.max(...payloadInputs.map((payloadInput) => payloadInput.getTimeComplete()))) * 1000;
  const dataAvailabilityStatuses: DataAvailabilityStatus[] = payloadInputs.map((payloadInput) => {
    if (payloadInput.daOutOfRange) {
      return DataAvailabilityStatus.OutOfRange;
    }
    return payloadInput.getBlobKzgCommitments().length === 0
      ? DataAvailabilityStatus.NotRequired
      : DataAvailabilityStatus.Available;
  });

  return {dataAvailabilityStatuses, availableTimeMs};
}
