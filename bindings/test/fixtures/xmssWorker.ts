import {parentPort, workerData} from "node:worker_threads";
import {type XmssKey, XmssSigner} from "../../src/xmss.js";

const {key, seed}: {key: XmssKey; seed: Uint8Array} = workerData;
const signer = await XmssSigner.open(key, seed);
parentPort?.postMessage(await signer.remainingLeaves());
