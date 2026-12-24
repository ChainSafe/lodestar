import {describe, expect, it} from "vitest";
import {EventType} from "../../../src/beacon/routes/events.js";
import {joinBaseUrl, stringifyQuery} from "../../../src/utils/client/format.js";

describe("client / utils / format", () => {
  it("Should repeat topic query", () => {
    expect(stringifyQuery({topics: [EventType.finalizedCheckpoint]})).toBe("topics=finalized_checkpoint");
  });

  it.each([
    ["http://bn", "/eth/v1/node/version", "", "http://bn/eth/v1/node/version"],
    ["http://bn/", "/eth/v1/node/version", "", "http://bn/eth/v1/node/version"],
    ["http://bn/prefix", "/eth/v1/events", "topics=head", "http://bn/prefix/eth/v1/events?topics=head"],
    ["http://bn/prefix/?key=1", "/eth/v1/builder/status", "", "http://bn/prefix/eth/v1/builder/status?key=1"],
    ["http://bn/prefix?key=1", "/eth/v1/events", "topics=head", "http://bn/prefix/eth/v1/events?key=1&topics=head"],
    [
      "http://bn/prefix?key=1#frag",
      "/eth/v1/events",
      "topics=head",
      "http://bn/prefix/eth/v1/events?key=1&topics=head#frag",
    ],
    [
      "http://bn/?key=a%2Fb%3D&b=2",
      "/eth/v1/events",
      "topics=head",
      "http://bn/eth/v1/events?key=a%2Fb%3D&b=2&topics=head",
    ],
    [
      "http://user:pass@[::1]:9596/?key=1",
      "/eth/v1/node/version",
      "",
      "http://user:pass@[::1]:9596/eth/v1/node/version?key=1",
    ],
  ])("joinBaseUrl(%s, %s, %s)", (baseUrl, path, query, expected) => {
    expect(joinBaseUrl(baseUrl, path, query).href).toBe(expected);
  });
});
