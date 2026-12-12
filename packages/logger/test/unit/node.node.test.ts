import {EOL} from "node:os";
import {Mock, afterEach, describe, expect, it, vi} from "vitest";
import {LogLevel} from "@lodestar/utils";
import {TimestampFormatCode, logFormats} from "../../src/index.js";
import {getNodeLogger} from "../../src/node.js";
import {formatsTestCases} from "../fixtures/loggerFormats.js";

// Node.js maps `process.stdout` to `console._stdout`.
// spy does not work on `process.stdout` directly.
// biome-ignore lint/style/useNamingConvention: Need property name _stdout for testing
type TestConsole = typeof console & {_stdout: {write: Mock}};

describe("node logger", () => {
  afterEach(() => {
    vi.resetAllMocks();
    vi.useRealTimers();
  });

  describe("format and options", () => {
    it.each([
      {
        name: "epoch and slot",
        timestampFormat: {
          format: TimestampFormatCode.EpochSlot as const,
          genesisTime: 1600000000,
          secondsPerSlot: 12,
          slotsPerEpoch: 32,
        },
        expected: "Eph 1/0 1.500",
      },
      {
        name: "regular date",
        timestampFormat: {format: TimestampFormatCode.DateRegular as const},
        expected: "2020-09-13T12:33:05.500Z",
      },
      {name: "default", timestampFormat: undefined, expected: "2020-09-13T12:33:05.500Z"},
    ])("formats timestamps in JSON for $name", ({timestampFormat, expected}) => {
      vi.setSystemTime(1600000385500);
      const write = vi.spyOn((console as TestConsole)._stdout, "write");
      const logger = getNodeLogger({level: LogLevel.info, format: "json", timestampFormat});

      logger.info("example");

      expect(JSON.parse(write.mock.calls[0][0])).toHaveProperty("timestamp", expected);
    });

    for (const testCase of formatsTestCases) {
      const {id, opts, message, context, error, output} = typeof testCase === "function" ? testCase() : testCase;
      for (const format of logFormats) {
        it(`${id} ${format} output`, async () => {
          vi.spyOn((console as TestConsole)._stdout, "write");

          const logger = getNodeLogger({
            level: LogLevel.info,
            format,
            module: opts?.module,
            timestampFormat: {format: TimestampFormatCode.Hidden},
          });
          logger.warn(message, context, error);

          expect((console as TestConsole)._stdout.write).toHaveBeenNthCalledWith(1, `${output[format]}${EOL}`);
        });
      }
    }
  });
});
