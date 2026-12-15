import {verifySignatureSetsSameMessage} from "@lodestar/native/bls-verifier";
import {ISignatureSet} from "@lodestar/state-transition";
import {Metrics} from "../../metrics/index.js";
import {IBlsVerifier, SameMessageSignatureSet} from "./interface.js";
import {chunkSameMessageSignatureSets, getAggregatedPubkeysCount, verifySignatureSetsInBatches} from "./utils.js";

export class BlsSingleThreadVerifier implements IBlsVerifier {
  private readonly metrics: Metrics | null;
  constructor({metrics = null}: {metrics: Metrics | null}) {
    this.metrics = metrics;
  }

  async verifySignatureSets(sets: ISignatureSet[]): Promise<boolean> {
    this.metrics?.bls.aggregatedPubkeys.inc(getAggregatedPubkeysCount(sets));

    const timer = this.metrics?.blsThreadPool.mainThreadDurationInThreadPool.startTimer();
    const isValid = verifySignatureSetsInBatches(sets);

    if (timer) {
      this.observeVerificationTime(timer(), sets.length);
    }

    return isValid;
  }

  async verifySignatureSetsSameMessage(sets: SameMessageSignatureSet[], message: Uint8Array): Promise<boolean[]> {
    const timer = this.metrics?.blsThreadPool.mainThreadDurationInThreadPool.startTimer();
    const result: boolean[] = [];
    for (const setsChunk of chunkSameMessageSignatureSets(sets)) {
      result.push(...verifySignatureSetsSameMessage(setsChunk, message));
    }
    if (timer) {
      this.observeVerificationTime(timer(), sets.length);
    }
    return result;
  }

  async close(): Promise<void> {
    // nothing to do
  }

  canAcceptWork(): boolean {
    // Since sigs are verified blocking the main thread, there's no mechanism to throttle
    return true;
  }

  // Reuse the main-thread timer and record one sample per nonempty call that finished without throwing.
  private observeVerificationTime(durationSec: number, setCount: number): void {
    if (setCount === 0 || !this.metrics) return;

    this.metrics.blsSingleThread.singleThreadDuration.observe(durationSec);
    this.metrics.blsSingleThread.timePerSigSet.observe(durationSec / setCount);
  }
}
