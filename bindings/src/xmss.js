import {resolve} from "node:path";
import {isUint8Array} from "node:util/types";
import bindings from "./bindings.js";

const {xmssSigner, xmssVerifier} = bindings;

export const XMSS_SEED_SIZE = xmssVerifier.SEED_SIZE;
export const XMSS_PUBKEY_SIZE = xmssVerifier.PUBKEY_SIZE;
export const XMSS_MESSAGE_SIZE = xmssVerifier.MESSAGE_SIZE;
export const XMSS_SIGNATURE_SIZE = xmssVerifier.SIGNATURE_SIZE;
export const XMSS_VERIFY_MANY_MAX_SETS = xmssVerifier.MAX_SETS;
export const xmssVerify = xmssVerifier.verify;
export const xmssVerifyMany = xmssVerifier.verifyMany;

function xmssError(code) {
  return Object.assign(new Error(code), {code});
}

// Resolve relative paths before dispatch so a later process.chdir() cannot redirect a write.
function directory(path) {
  if (typeof path !== "string" || !path || !path.isWellFormed() || path.includes("\0")) {
    throw xmssError("InvalidDirectory");
  }
  return resolve(path);
}

// Keep work for one key in submission order without tying up libuv workers waiting for its lock.
const MAX_PENDING = 32;

class Handle {
  #tail = Promise.resolve();
  #pending = 0;
  #closing;

  constructor(value, closedCode) {
    this.value = value;
    this.closedCode = closedCode;
  }

  get current() {
    if (this.#closing) throw xmssError(this.closedCode);
    return this.value;
  }

  async run(operation) {
    const value = this.current;
    if (this.#pending >= MAX_PENDING) throw xmssError("XmssQueueFull");

    const previous = this.#tail;
    const {promise, resolve} = Promise.withResolvers();
    this.#tail = promise;
    this.#pending++;
    try {
      await previous;
      return await operation(value);
    } finally {
      this.#pending--;
      resolve();
    }
  }

  close() {
    this.#closing ??= this.#tail.then(() => this.value.close());
    return this.#closing;
  }
}

export class XmssTree {
  #handle;

  constructor(tree) {
    if (!(tree instanceof xmssSigner.XmssTree)) throw xmssError("TreeNotLoaded");
    this.#handle = new Handle(tree, "TreeClosed");
  }

  static async generate(seed, logLeaves, checkpointDir) {
    const checkpoint = checkpointDir === undefined ? undefined : directory(checkpointDir);
    return new XmssTree(await xmssSigner.XmssTree.generate(seed, logLeaves, checkpoint));
  }

  publicKey() {
    return this.#handle.current.publicKey();
  }

  async installTreeCache(parentDir) {
    const path = directory(parentDir);
    return this.#handle.run((tree) => tree.installTreeCache(path));
  }

  close() {
    return this.#handle.close();
  }
}

export class XmssSigner {
  #handle;

  constructor(signer) {
    if (!(signer instanceof xmssSigner.XmssSigner)) throw xmssError("SignerNotLoaded");
    this.#handle = new Handle(signer, "SignerClosed");
  }

  static async createLeafHistory({parentDir, publicKey}) {
    return xmssSigner.XmssSigner.createLeafHistory(directory(parentDir), publicKey);
  }

  static async importLeafHistory({parentDir, publicKey}, ranges) {
    return xmssSigner.XmssSigner.importLeafHistory(directory(parentDir), publicKey, ranges);
  }

  static async exportLeafHistory({parentDir, publicKey}) {
    return xmssSigner.XmssSigner.exportLeafHistory(directory(parentDir), publicKey);
  }

  static async open({parentDir, publicKey}, seed) {
    return new XmssSigner(await xmssSigner.XmssSigner.open(directory(parentDir), publicKey, seed));
  }

  publicKey() {
    return this.#handle.current.publicKey();
  }

  async sign(message) {
    // Read the intrinsic length and give the queued copy its own backing store even for pooled Buffers.
    if (!isUint8Array(message) || Reflect.get(Uint8Array.prototype, "byteLength", message) !== XMSS_MESSAGE_SIZE) {
      throw xmssError("InvalidMessageLength");
    }
    const snapshot = new Uint8Array(XMSS_MESSAGE_SIZE);
    snapshot.set(message);
    return this.#handle.run((signer) => signer.sign(snapshot));
  }

  remainingLeaves() {
    return this.#handle.run((signer) => signer.remainingLeaves());
  }

  close() {
    return this.#handle.close();
  }
}
