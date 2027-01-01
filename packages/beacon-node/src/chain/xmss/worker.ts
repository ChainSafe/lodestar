import {parentPort} from "node:worker_threads";
import {xmssVerifyMany} from "@lodestar/native/xmss";
import type {NativeSet, WorkerResult} from "./verifier.js";

function verify(sets: NativeSet[]): WorkerResult {
  try {
    const results = xmssVerifyMany(sets);
    if (results.length !== sets.length) throw new RangeError("Invalid XMSS native result count");
    return results;
  } catch (e) {
    // Node's structured clone drops custom properties on an Error.
    const error = e as NodeJS.ErrnoException;
    return {error, code: error.code};
  }
}

function verifyJobs(jobs: NativeSet[][]): WorkerResult[] {
  if (jobs.length === 1) return [verify(jobs[0])];

  const results = verify(jobs.flat());
  if (!Array.isArray(results)) {
    // A cache miss aborts the native call before verification. Isolate it to its own request.
    if (results.code === "PubkeyIndexNotFound") return jobs.map(verify);
    return jobs.map(() => results);
  }

  let offset = 0;
  return jobs.map((sets) => {
    const start = offset;
    offset += sets.length;
    return results.slice(start, offset);
  });
}

parentPort?.on("message", (jobs: NativeSet[][]) => parentPort?.postMessage(verifyJobs(jobs)));
