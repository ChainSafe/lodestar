import {parentPort, workerData} from "node:worker_threads";
import {xmssVerifyMany} from "@lodestar/native/xmss";

parentPort?.postMessage(xmssVerifyMany(workerData));
