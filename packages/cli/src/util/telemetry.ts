import {YargsError} from "./errors.js";

/**
 * The measurement profiles `--telemetry-events` selects, as a case-sensitive, comma-separated list given once of
 * `supported` selectors. A repeated selector counts once.
 */
export function parseTelemetryEvents<F extends string>(value: string, supported: readonly F[]): F[] {
  if (Array.isArray(value)) {
    throw new YargsError("--telemetry-events may be given once");
  }
  const families = new Set<F>();
  for (const family of value.split(",")) {
    const selected = supported.find((selector) => selector === family);
    if (selected === undefined) {
      const list =
        supported.length === 1
          ? `${supported[0]} is`
          : `${supported.slice(0, -1).join(", ")} and ${supported.at(-1)} are`;
      throw new YargsError(`Unknown telemetry event family '${family}': ${list} supported`);
    }
    families.add(selected);
  }
  return Array.from(families);
}

/**
 * The deployment's reference to the producer of the votes the API is handed, the origin of their
 * `cl-attestation` publications: one value of 1 to 256 characters, without surrounding spaces. The deployment
 * named by `deploymentRef` pins that producer, so it needs one.
 */
export function parseTelemetryAttestationProducer(
  value: string | undefined,
  familySelected: boolean,
  deploymentRef: string | undefined
): string | undefined {
  if (value === undefined) return undefined;
  if (!familySelected) {
    throw new YargsError("--telemetry-attestation-producer needs its event family in --telemetry-events");
  }
  if (typeof value !== "string" || value === "" || value !== value.trim() || Array.from(value).length > 256) {
    throw new YargsError(
      "--telemetry-attestation-producer takes one value of 1 to 256 characters, without surrounding spaces"
    );
  }
  if (deploymentRef === undefined) {
    throw new YargsError(
      "--telemetry-attestation-producer needs --telemetry-deployment-ref, the deployment that pins the producer"
    );
  }
  return value;
}

/** The `deployment_ref` of the contexts of every family: one value of 1 to 256 characters, without surrounding spaces */
export function parseTelemetryDeploymentRef(value: string | undefined): string | undefined {
  if (
    value !== undefined &&
    (typeof value !== "string" || value === "" || value !== value.trim() || Array.from(value).length > 256)
  ) {
    throw new YargsError(
      "--telemetry-deployment-ref takes one value of 1 to 256 characters, without surrounding spaces"
    );
  }
  return value;
}
