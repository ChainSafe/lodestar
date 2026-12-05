import {spawnSync} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {pathToFileURL} from "node:url";

const VALID_PRESETS = new Set(["mainnet", "minimal", "gnosis"]);

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function tryReadLock(lockPath) {
  try {
    return JSON.parse(fs.readFileSync(lockPath, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Acquire an exclusive lockfile so preset builds that share an intermediate
 * `bindings.node` output cannot race and corrupt one another.
 */
export function withPresetBuildLock(lockPath, preset, fn) {
  fs.mkdirSync(path.dirname(lockPath), {recursive: true});

  const payload = JSON.stringify({pid: process.pid, preset, startedAt: new Date().toISOString()});
  let fd;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fd = fs.openSync(lockPath, "wx");
      fs.writeFileSync(fd, payload);
      fs.closeSync(fd);
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      const existing = tryReadLock(lockPath);
      if (existing && isProcessAlive(existing.pid)) {
        throw new Error(
          `Native preset build already running (preset=${existing.preset}, pid=${existing.pid}). ` +
            "Preset builds share an intermediate output file and cannot run concurrently."
        );
      }
      // Recover stale lock left behind by a crashed process
      try {
        fs.unlinkSync(lockPath);
      } catch (unlinkErr) {
        if (unlinkErr?.code !== "ENOENT") throw unlinkErr;
      }
    }
  }

  if (fd === undefined) {
    throw new Error(`Could not acquire native preset build lock at ${lockPath}`);
  }

  let cleaned = false;
  const release = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      fs.unlinkSync(lockPath);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
  };

  const onSignal = (signal) => {
    release();
    process.kill(process.pid, signal);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    return fn();
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const preset = process.argv[2];
  if (!VALID_PRESETS.has(preset)) {
    console.error(`Invalid preset "${preset}". Expected one of: ${[...VALID_PRESETS].join(", ")}`);
    process.exit(1);
  }

  const bindingsDir = path.resolve(import.meta.dirname, "..");
  const lockPath = path.join(bindingsDir, "zig-out", ".preset-build.lock");

  withPresetBuildLock(lockPath, preset, () => {
    const res = spawnSync(
      "zapi",
      ["build", "--variant", preset, "--optimize", "ReleaseSafe", "--zig-cwd", "..", "--prefix", "bindings/zig-out"],
      {cwd: bindingsDir, stdio: "inherit"}
    );
    if (res.error) throw res.error;
    if (res.status !== 0) process.exit(res.status ?? 1);
  });
}
