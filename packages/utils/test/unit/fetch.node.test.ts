import crypto from "node:crypto";
import http from "node:http";
import {inspect} from "node:util";
import {afterEach, describe, expect, it} from "vitest";
import {FetchError, FetchErrorType, fetch} from "../../src/fetch.js";

describe("FetchError", () => {
  const port = 37421;
  const randomHex = crypto.randomBytes(32).toString("hex");
  const secret = "s3cr3t";
  const secretPath = `/${secret}?apikey=${secret}#${secret}`;

  const testCases: {
    id: string;
    url?: string;
    requestListener?: http.RequestListener;
    signalHandler?: () => AbortSignal;
    errorType: FetchErrorType;
    errorCode: string;
    errorMessage: string;
    expectCause: boolean;
  }[] = [
    {
      id: "Bad domain",
      // Use random bytes to ensure no collisions
      url: `https://${randomHex}.infura.io${secretPath}`,
      errorType: "failed",
      errorCode: "ENOTFOUND",
      errorMessage: `Request to https://${randomHex}.infura.io failed, reason: `,
      expectCause: true,
    },
    {
      id: "Bad port",
      url: `http://localhost:${port + 1}${secretPath}`,
      requestListener: (_req, res) => res.end(),
      errorType: "failed",
      errorCode: "ECONNREFUSED",
      errorMessage: `Request to http://localhost:${port + 1} failed, reason: `,
      expectCause: true,
    },
    {
      id: "Socket error",
      requestListener: (_req, res) => res.socket?.destroy(),
      errorType: "failed",
      errorCode: "UND_ERR_SOCKET",
      errorMessage: `Request to http://localhost:${port} failed, reason: `,
      expectCause: true,
    },
    {
      id: "Headers overflow",
      requestListener: (_req, res) => {
        res.setHeader("Large-Header", "a".repeat(1e6));
        res.end();
      },
      errorType: "failed",
      errorCode: "UND_ERR_HEADERS_OVERFLOW",
      errorMessage: `Request to http://localhost:${port} failed, reason: `,
      expectCause: true,
    },
    {
      id: "Unknown scheme",
      url: `httsp://localhost:${port}${secretPath}`,
      errorType: "failed",
      errorCode: "ERR_FETCH_FAILED",
      errorMessage: `Request to httsp://localhost:${port} failed, reason: `,
      expectCause: true,
    },
    {
      id: "Invalid URL",
      url: `invalid-url${secretPath}`,
      errorType: "input",
      errorCode: "ERR_INVALID_URL",
      errorMessage: "Failed to parse URL",
      expectCause: true,
    },
    {
      id: "URL without protocol",
      url: `localhost:${port}${secretPath}`,
      errorType: "failed",
      errorCode: "ERR_FETCH_FAILED",
      errorMessage: "Request to invalid URL failed, reason: ",
      expectCause: true,
    },
    {
      id: "Redirect to invalid URL",
      requestListener: (_req, res) => {
        res.writeHead(302, {location: `http://%zz${secretPath}`});
        res.end();
      },
      errorType: "failed",
      errorCode: "ERR_INVALID_URL",
      errorMessage: `Request to http://localhost:${port} failed, reason: Invalid URL`,
      expectCause: true,
    },
    {
      id: "URL with username",
      url: `http://${secret}@localhost:${port}${secretPath}`,
      errorType: "unknown",
      errorCode: "ERR_UNKNOWN",
      errorMessage: `Request to http://localhost:${port} failed, reason: URL is invalid or includes credentials`,
      expectCause: false,
    },
    {
      id: "URL with password",
      url: `http://:${secret}@localhost:${port}${secretPath}`,
      errorType: "unknown",
      errorCode: "ERR_UNKNOWN",
      errorMessage: `Request to http://localhost:${port} failed, reason: URL is invalid or includes credentials`,
      expectCause: false,
    },
    {
      id: "Aborted request",
      requestListener: () => {
        // leave the request open until aborted
      },
      signalHandler: () => AbortSignal.abort(),
      errorType: "aborted",
      errorCode: "ERR_ABORTED",
      errorMessage: `Request to http://localhost:${port} was aborted`,
      expectCause: false,
    },
    {
      id: "Timeout request",
      requestListener: () => {
        // leave the request open until timeout
      },
      signalHandler: () => AbortSignal.timeout(10),
      errorType: "timeout",
      errorCode: "ERR_TIMEOUT",
      errorMessage: `Request to http://localhost:${port} timed out`,
      expectCause: false,
    },
  ];

  const afterHooks: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (afterHooks.length) {
      const afterHook = afterHooks.pop();
      if (afterHook)
        await afterHook().catch((e: Error) => {
          console.error("Error in afterEach hook", e);
        });
    }
  });

  for (const testCase of testCases) {
    const {id, url = `http://localhost:${port}${secretPath}`, requestListener, signalHandler} = testCase;

    it(id, async () => {
      if (requestListener) {
        const server = http.createServer(requestListener);
        await new Promise<void>((resolve) => server.listen(port, resolve));
        afterHooks.push(
          () =>
            new Promise((resolve, reject) =>
              server.close((err) => {
                if (err) reject(err);
                else resolve();
              })
            )
        );
      }

      await expect(fetch(url, {signal: signalHandler?.()})).rejects.toSatisfy((err) => {
        expect(err).toBeInstanceOf(FetchError);
        expect((err as FetchError).code).toBe(testCase.errorCode);
        expect((err as FetchError).type).toBe(testCase.errorType);
        expect((err as FetchError).message).toContain(testCase.errorMessage);
        // Includes the stack trace and all properties of the cause
        expect(inspect(err)).not.toContain(secret);

        if (testCase.expectCause) {
          expect((err as FetchError).cause).toBeInstanceOf(Error);
        }

        return true;
      });
    });
  }

  it("should keep the message of unknown errors", () => {
    expect(new FetchError(`http://localhost${secretPath}`, new TypeError("invalid method")).message).toBe(
      "invalid method"
    );
  });

  // Browsers do not set a cause
  it("should not print an invalid URL if the error has no cause", () => {
    const url = `http://%zz${secretPath}`;

    expect(new FetchError(url, new TypeError(`Failed to parse URL from ${url}`)).message).toBe(
      "Request to invalid URL failed, reason: URL is invalid or includes credentials"
    );
  });
});
