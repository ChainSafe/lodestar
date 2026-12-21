import {describe, expect, it} from "vitest";
import {requestDecode} from "../../../src/encoders/requestDecode.js";
import {SszSnappyError, SszSnappyErrorCode} from "../../../src/encodingStrategies/sszSnappy/index.js";
import {requestEncodersCases, requestEncodersErrorCases} from "../../fixtures/encoders.js";
import {sszSnappyPing} from "../../fixtures/messages.js";
import {customProtocol, pingProtocol} from "../../fixtures/protocols.js";
import {expectRejectedWithLodestarError} from "../../utils/errors.js";
import {arrToSource} from "../../utils/index.js";
import {createMockStream} from "../../utils/mockStream.js";

describe("encoders / requestDecode", () => {
  describe("valid cases", () => {
    it.each(requestEncodersCases)("$id", async ({protocol, requestBody, chunks}) => {
      const {stream} = await createMockStream({source: arrToSource(chunks)});
      const decodedBody = await requestDecode(protocol, stream);
      expect(decodedBody).toEqual(requestBody);
    });
  });

  describe("error cases", () => {
    it.each(requestEncodersErrorCases.filter((r) => r.errorDecode))("$id", async ({protocol, errorDecode, chunks}) => {
      const {stream} = await createMockStream({source: arrToSource(chunks)});
      await expectRejectedWithLodestarError(requestDecode(protocol, stream), errorDecode);
    });

    it("rejects trailing bytes after a valid request payload", async () => {
      const protocol = pingProtocol(async function* () {});
      const chunks = [...sszSnappyPing.chunks, new Uint8Array([0xde, 0xad, 0xbe, 0xef])];
      const {stream} = await createMockStream({source: arrToSource(chunks)});
      await expectRejectedWithLodestarError(
        requestDecode(protocol, stream),
        new SszSnappyError({
          code: SszSnappyErrorCode.TOO_MANY_BYTES,
          sszDataLength: sszSnappyPing.binaryPayload.data.length,
        })
      );
    });

    it("rejects trailing bytes on a no-body request", async () => {
      const protocol = customProtocol({noRequest: true});
      const {stream} = await createMockStream({source: arrToSource([new Uint8Array([0x01])])});
      await expectRejectedWithLodestarError(
        requestDecode(protocol, stream),
        new SszSnappyError({
          code: SszSnappyErrorCode.TOO_MANY_BYTES,
          sszDataLength: 0,
        })
      );
    });
  });
});
