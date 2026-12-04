import {Endpoint} from "@lodestar/api";
import {BuilderApiMethods, getRoutes} from "@lodestar/api/builder/server";
import {ApiError, FastifyRoute} from "@lodestar/api/server";
import {RestApiServer, RestApiServerModules, RestApiServerOpts} from "@lodestar/beacon-node";
import {BuilderApi} from "@lodestar/builder";
import {ChainForkConfig} from "@lodestar/config";
import {isValidatePubkeyHex} from "../../util/index.js";

export const builderRestApiServerOptsDefault: RestApiServerOpts = {
  address: "127.0.0.1",
  port: 18550,
  // Signed beacon blocks are the largest request body. A block on mainnet is 40-50KB and at most ~140KB
  // without slashings.
  bodyLimit: 1024 * 1024, // 1MB
  stacktraces: false,
};

/**
 * Time a caller has to send a whole request. Without it a caller that sends a body slowly keeps its
 * connection open forever, the 60 seconds limit of Node only covers the headers.
 *
 * The limit of the headers is set to it as well, Node swaps the two limits if that of the headers is higher.
 */
const REQUEST_TIMEOUT_MS = 10_000;

const USER_AGENT_HEADER = "user-agent";
const CF_CONNECTING_IP_HEADER = "cf-connecting-ip";
const FORWARDED_FOR_HEADER = "x-forwarded-for";
const DATE_MILLISECONDS_HEADER = "date-milliseconds";
const TIMEOUT_MS_HEADER = "x-timeout-ms";

const BUILDER_NOT_INITIALIZED = "Builder is not initialized yet";

export type BuilderRestApiServerModules = RestApiServerModules & {
  config: ChainForkConfig;
  api: BuilderApi;
  /** Whether the builder serves requests other than the status */
  isInitialized: () => boolean;
};

export class BuilderRestApiServer extends RestApiServer {
  constructor(optsArg: Partial<RestApiServerOpts>, modules: BuilderRestApiServerModules) {
    const opts = {
      ...builderRestApiServerOptsDefault,
      // optsArg is a Partial type, any of its properties can be undefined
      ...Object.fromEntries(Object.entries(optsArg).filter(([_, v]) => v != null)),
    };

    super(opts, modules);

    this.server.server.requestTimeout = REQUEST_TIMEOUT_MS;
    this.server.server.headersTimeout = REQUEST_TIMEOUT_MS;

    // Only the routes implemented by the builder are registered, routes of earlier forks are not served
    const routes = getRoutes(modules.config, modules.api as BuilderApiMethods);
    for (const operationId of Object.keys(modules.api) as (keyof BuilderApi)[]) {
      this.server.route(routes[operationId] as FastifyRoute<Endpoint>);
    }

    // The builder API is served before the builder is initialized, see `getDeferredBuilderApi`. Proposers already
    // send requests by then, answering them here instead of from the API logs them at debug and not as a warning
    const {isInitialized} = modules;
    this.server.addHook("preHandler", async (req, res) => {
      const {operationId} = (req.routeOptions.schema ?? {}) as {operationId?: string};
      if (operationId !== undefined && operationId !== "status" && !isInitialized()) {
        this.logger.debug(`Req ${req.id} ${operationId} failed`, {reason: BUILDER_NOT_INITIALIZED});
        return res.code(503).send({code: 503, message: BUILDER_NOT_INITIALIZED});
      }
    });

    // Requests of proposers are logged with the details of the caller, the builder itself only sees their content
    this.server.addHook("onResponse", async (req, res) => {
      const {operationId} = (req.routeOptions.schema ?? {}) as {operationId?: string};
      // Requests to unknown routes are logged by the not found handler
      if (operationId === undefined) {
        return;
      }

      // Path params are still as sent by the caller if the request was rejected before they were validated
      const {slot, proposer_pubkey: proposer} = (req.params ?? {}) as {slot?: unknown; proposer_pubkey?: unknown};
      const dateMs = Number(req.headers[DATE_MILLISECONDS_HEADER]);
      // Routes without path params or timing headers leave the fields they do not have undefined
      const logCtx = {
        operationId,
        status: res.statusCode,
        slot: typeof slot === "number" ? slot : undefined,
        proposer: typeof proposer === "string" && isValidatePubkeyHex(proposer) ? proposer : undefined,
        userAgent: req.headers[USER_AGENT_HEADER],
        // The proxies in front of the builder API pass on the address of the caller
        ip: firstHeaderValue(req.headers[CF_CONNECTING_IP_HEADER] ?? req.headers[FORWARDED_FOR_HEADER]) ?? req.ip,
        timeoutMs: firstHeaderValue(req.headers[TIMEOUT_MS_HEADER]),
        // Time the request took to arrive, based on the send time reported by the caller
        transitMs: Number.isFinite(dateMs) ? Math.round(Date.now() - res.elapsedTime - dateMs) : undefined,
        durationMs: Math.round(res.elapsedTime),
      };

      if (operationId === "getExecutionPayloadBid" || operationId === "submitSignedBeaconBlock") {
        this.logger.info("Builder API request", logCtx);
      } else {
        this.logger.debug("Builder API request", logCtx);
      }
    });
  }

  /** Unlike the other REST API servers, the builder API is meant to be reachable by untrusted proposers */
  async listen(): Promise<void> {
    try {
      await this.server.listen({port: this.opts.port, host: this.opts.address});
      const {address, port} = this.server.addresses()[0];
      this.logger.info("Started builder API server", {address: `http://${address}:${port}`});
    } catch (e) {
      this.logger.error("Error starting builder API server", this.opts, e as Error);
      throw e;
    }
  }
}

/**
 * Builder API that is served before the builder is initialized. The builder only initializes once it is
 * part of the builder registry, which is not before Gloas. Until then the status reports the server as
 * reachable and all other requests are answered with 503.
 */
export function getDeferredBuilderApi(getBuilderApi: () => BuilderApi | null): BuilderApi {
  function initialized(): BuilderApi {
    const builderApi = getBuilderApi();
    if (builderApi === null) {
      throw new ApiError(503, BUILDER_NOT_INITIALIZED);
    }
    return builderApi;
  }

  return {
    async status(...args) {
      return getBuilderApi()?.status(...args);
    },
    async getExecutionPayloadBid(...args) {
      return initialized().getExecutionPayloadBid(...args);
    },
    async submitSignedBeaconBlock(...args) {
      return initialized().submitSignedBeaconBlock(...args);
    },
    async submitBuilderPreferences(...args) {
      return initialized().submitBuilderPreferences(...args);
    },
  };
}

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  return first?.split(",")[0].trim();
}
