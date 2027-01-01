import {readFileSync} from "node:fs";
import type {XmssSignatureSet} from "../../src/xmss.js";

export function readXmssSets(name: string): XmssSignatureSet[] {
  const data = readFileSync(new URL(`../../../src/lean_xmss/testdata/${name}.hex`, import.meta.url), "utf8");
  return data
    .trim()
    .split("\n")
    .map((line) => {
      const [publicKey, message, signature] = line.split(" ").map((hex) => Buffer.from(hex, "hex"));
      return {message, publicKey, signature};
    });
}
