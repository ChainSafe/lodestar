import assert from "node:assert/strict";
import {parentPort} from "node:worker_threads";
import {SecretKey} from "../../src/blst.js";

assert.equal(SecretKey.fromKeygen(new Uint8Array(32).fill(1)).toPublicKey().toBytes().length, 48);
assert(parentPort);
parentPort.ref();
parentPort.postMessage("ready");
