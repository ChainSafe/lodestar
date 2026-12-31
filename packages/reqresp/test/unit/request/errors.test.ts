import {describe, expect, it} from "vitest";
import {RespStatus} from "../../../src/interface.js";
import {RequestError, RequestErrorCode, responseStatusErrorToRequestError} from "../../../src/request/errors.js";
import {ResponseError} from "../../../src/response/index.js";

describe("responseStatusErrorToRequestError", () => {
  const rateLimitMessages = [
    "rate limited",
    "Peer has been rate limited",
    "Rate limited. There are already 2 active requests with the same protocol",
    "Wait 2.816488536s",
  ];

  it("recognizes the server error returned by the Lodestar inbound rate limiter", () => {
    const outboundError = new RequestError({code: RequestErrorCode.REQUEST_RATE_LIMITED});
    const response = new ResponseError(RespStatus.SERVER_ERROR, outboundError.message);
    expect(responseStatusErrorToRequestError(response)).toEqual({
      code: RequestErrorCode.RESP_RATE_LIMITED,
      rateLimitedUntilMs: expect.any(Number),
    });
  });

  it("recognizes the RATE_LIMITED status whatever the error message", () => {
    const response = new ResponseError(RespStatus.RATE_LIMITED, "Request quota exceeded");
    expect(responseStatusErrorToRequestError(response)).toEqual({
      code: RequestErrorCode.RESP_RATE_LIMITED,
      rateLimitedUntilMs: expect.any(Number),
    });
  });

  it("preserves unrelated Lodestar server errors", () => {
    const errorMessage = new RequestError({code: RequestErrorCode.RESP_TIMEOUT}).message;
    expect(responseStatusErrorToRequestError(new ResponseError(RespStatus.SERVER_ERROR, errorMessage))).toEqual({
      code: RequestErrorCode.SERVER_ERROR,
      errorMessage,
    });
  });

  for (const errorMessage of rateLimitMessages) {
    it(`maps "${errorMessage}" to RESP_RATE_LIMITED`, () => {
      expect(responseStatusErrorToRequestError(new ResponseError(RespStatus.INVALID_REQUEST, errorMessage))).toEqual({
        code: RequestErrorCode.RESP_RATE_LIMITED,
        rateLimitedUntilMs: expect.any(Number),
      });
    });
  }

  it("maps non-rate-limit invalid request errors", () => {
    const errorMessage = "bad request";
    expect(responseStatusErrorToRequestError(new ResponseError(RespStatus.INVALID_REQUEST, errorMessage))).toEqual({
      code: RequestErrorCode.INVALID_REQUEST,
      errorMessage,
    });
  });
});
