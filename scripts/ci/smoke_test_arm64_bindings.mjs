#!/usr/bin/env node

// Smoke test for the arm64 Linux native bindings on a CPU without the SHA3 and SHA512 extensions.
// CI runs it with an arm64 Node under QEMU user-mode emulation of a Cortex-A76, the core of the
// Raspberry Pi 5 and the RK3588 boards Ethereum on ARM supports:
// https://ethereum-on-arm-documentation.readthedocs.io/en/latest/overview/supported-hardware.html
//
// The emulated CPU raises SIGILL on instructions it lacks, so a binding that uses them without
// checking crashes here if these calls reach them. check_native_portability.mjs can't catch that
// once a binary imports getauxval for any reason.
//
// QEMU's arm64 CPU models all implement AES, SHA1 and SHA-256, so boards without those are not covered.
//
// Usage: node scripts/ci/smoke_test_arm64_bindings.mjs <bindings-mainnet.node>

import assert from "node:assert/strict";
import fs from "node:fs";
import {createRequire} from "node:module";
import path from "node:path";
import {mainnetChainConfig} from "@lodestar/config/configs";

// arch/arm64/include/uapi/asm/hwcap.h in the Linux kernel
const AT_HWCAP = 16n;
const HWCAP_SHA3 = 1n << 17n;
const HWCAP_SHA512 = 1n << 21n;

function readHwcap() {
  const auxv = fs.readFileSync("/proc/self/auxv");
  for (let offset = 0; offset + 16 <= auxv.length; offset += 16) {
    if (auxv.readBigUInt64LE(offset) === AT_HWCAP) {
      return auxv.readBigUInt64LE(offset + 8);
    }
  }
  throw Error("AT_HWCAP not found in /proc/self/auxv");
}

const bindingPath = process.argv[2];
assert.ok(bindingPath !== undefined, "Usage: node scripts/ci/smoke_test_arm64_bindings.mjs <bindings-mainnet.node>");
assert.equal(process.arch, "arm64", "Run this with an arm64 Node");

// Without this check the test would also pass on a CPU that has the extensions
const hwcap = readHwcap();
assert.equal(
  hwcap & (HWCAP_SHA3 | HWCAP_SHA512),
  0n,
  `CPU reports SHA3 or SHA512 (AT_HWCAP 0x${hwcap.toString(16)}), run under qemu-aarch64 -cpu cortex-a76`
);
console.log(`CPU without SHA3 and SHA512 (AT_HWCAP 0x${hwcap.toString(16)})`);

const bindings = createRequire(import.meta.url)(path.resolve(bindingPath));

new bindings.BeaconConfig(mainnetChainConfig, new Uint8Array(32));
console.log("OK:   created a BeaconConfig");

const {SecretKey, verify} = bindings.blst;
const secretKey = SecretKey.fromKeygen(new Uint8Array(32).fill(1));
const publicKey = secretKey.toPublicKey();
const message = new Uint8Array(32).fill(2);
const signature = secretKey.sign(message);
assert.equal(verify(message, publicKey, signature), true, "BLS signature does not verify");
assert.equal(verify(new Uint8Array(32).fill(3), publicKey, signature), false, "BLS signature verifies another message");
console.log("OK:   signed and verified a BLS message");
