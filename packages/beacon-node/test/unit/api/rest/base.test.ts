import net from "node:net";
import {afterEach, describe, expect, it, vi} from "vitest";
import {Logger} from "@lodestar/utils";
import {RestApiServer} from "../../../../src/api/rest/base.js";

describe("RestApiServer", () => {
  let blocker: net.Server | undefined;

  afterEach(async () => {
    await new Promise<void>((resolve) => (blocker ? blocker.close(() => resolve()) : resolve()));
    blocker = undefined;
  });

  it("does not log the bearer token if the server fails to start", async () => {
    blocker = net.createServer();
    await new Promise<void>((resolve) => blocker?.listen(0, "127.0.0.1", resolve));
    const {port} = blocker.address() as net.AddressInfo;

    const error = vi.fn();
    const logger = {error, info: vi.fn(), warn: vi.fn(), debug: vi.fn(), verbose: vi.fn()} as unknown as Logger;
    const bearerToken = "api-token-0123456789abcdef";
    const server = new RestApiServer({port, address: "127.0.0.1", bearerToken}, {logger, metrics: null});

    await expect(server.listen()).rejects.toThrow();

    expect(error).toHaveBeenCalledOnce();
    expect(JSON.stringify(error.mock.calls)).not.toContain(bearerToken);
    expect(error.mock.calls[0][1]).toEqual({address: "127.0.0.1", port});
  });
});
