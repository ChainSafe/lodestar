import {IBeaconNodeOptions, defaultExecutionBuilderHttpOpts} from "@lodestar/beacon-node";
import {CliCommandOptions} from "@lodestar/utils";
import {YargsError} from "../../util/index.js";

export type ExecutionBuilderArgs = {
  builder: boolean;
  "builder.url"?: string;
  "builder.timeout"?: number;
  "builder.bidDeadline"?: number;
  "builder.bidStreaming"?: boolean;
  "builder.faultInspectionWindow"?: number;
  "builder.allowedFaults"?: number;
  "builder.banSlots"?: number;
};

/** Circuit breaker thresholds, also consumed by the chain options for the post-gloas breaker */
export type CircuitBreakerArgs = Pick<
  ExecutionBuilderArgs,
  "builder.faultInspectionWindow" | "builder.allowedFaults" | "builder.banSlots"
>;

export function parseArgs(args: ExecutionBuilderArgs): IBeaconNodeOptions["executionBuilder"] {
  if (Array.isArray(args["builder.url"]) || args["builder.url"]?.includes(",http")) {
    throw new YargsError(
      "Lodestar only supports a single builder URL. External tooling like mev-boost can be used to connect to multiple builder/relays"
    );
  }

  const bidDeadline = args["builder.bidDeadline"];
  if (bidDeadline !== undefined && (!Number.isInteger(bidDeadline) || bidDeadline <= 0)) {
    throw new YargsError("builder.bidDeadline must be a positive integer");
  }

  return {
    enabled: args.builder,
    url: args["builder.url"] ?? defaultExecutionBuilderHttpOpts.url,
    timeout: args["builder.timeout"],
    bidDeadline,
    bidStreaming: args["builder.bidStreaming"],
    faultInspectionWindow: args["builder.faultInspectionWindow"],
    allowedFaults: args["builder.allowedFaults"],
  };
}

export const options: CliCommandOptions<ExecutionBuilderArgs> = {
  builder: {
    description:
      "Enable external builder. Pre-Gloas only, deprecated post-Gloas where builders are configured on the validator client",
    type: "boolean",
    default: defaultExecutionBuilderHttpOpts.enabled,
    group: "builder",
  },

  "builder.url": {
    alias: ["builder.urls"],
    description:
      "Url hosting the builder API. Pre-Gloas only, deprecated post-Gloas where builders are configured on the validator client",
    defaultDescription: defaultExecutionBuilderHttpOpts.url,
    type: "string",
    group: "builder",
  },

  "builder.timeout": {
    description: "Timeout in milliseconds for builder API HTTP client",
    type: "number",
    defaultDescription: String(defaultExecutionBuilderHttpOpts.timeout),
    group: "builder",
  },

  "builder.bidDeadline": {
    description:
      "Time in milliseconds builders are given to provide a bid once block production starts. Advertised to builder API endpoints via the `X-Timeout-Ms` header and applied to bids received via p2p. Post-Gloas only",
    type: "number",
    defaultDescription: String(defaultExecutionBuilderHttpOpts.bidDeadline),
    group: "builder",
  },

  "builder.bidStreaming": {
    description:
      "Enable experimental WebSocket bid streaming from external builders ahead of proposals. Uses `builder.bidDeadline` as the stream auction deadline. Post-Gloas only",
    type: "boolean",
    default: defaultExecutionBuilderHttpOpts.bidStreaming,
    group: "builder",
  },

  "builder.faultInspectionWindow": {
    type: "number",
    description:
      "Window used to inspect missed slots (pre-gloas) or calculate the canonical EMPTY block rate (post-gloas) for enabling/disabling the builder circuit breaker",
    group: "builder",
  },

  "builder.allowedFaults": {
    type: "number",
    description:
      "Number of missed slots allowed within `faultInspectionWindow` before ignoring the external builder (pre-gloas). Post-gloas, sets the tolerated rate of canonical EMPTY blocks, defined as `allowedFaults` out of `faultInspectionWindow` and applied to canonical blocks in the window",
    group: "builder",
  },

  "builder.banSlots": {
    hidden: true,
    type: "number",
    description:
      "Number of slots a builder is banned for the first time it does not deliver a valid payload, doubled with each further offense. Set to 0 to disable builder bans, else at least 2. Post-gloas only",
    group: "builder",
  },
};
