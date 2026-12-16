import {describe, expect, it} from "vitest";
import {parseRestQueryString} from "../../../../src/api/rest/base.js";

describe("api / rest / parseRestQueryString", () => {
  const testCases: {query: string; expected: Record<string, unknown>}[] = [
    {query: "id=1", expected: {id: "1"}},
    {query: "id=1,2", expected: {id: ["1", "2"]}},
    {query: "id=1&id=2", expected: {id: ["1", "2"]}},
    // Percent-encoded commas, as sent by proxies that re-encode the query string
    {query: "id=1%2C2", expected: {id: ["1", "2"]}},
    {query: "id=1%2c2", expected: {id: ["1", "2"]}},
    {query: "id=1%2C2,3&id=4", expected: {id: ["1", "2", "3", "4"]}},
    {query: "topics=head%2Cblock", expected: {topics: ["head", "block"]}},
    // A double-encoded comma decodes once and stays a single value
    {query: "id=1%252C2", expected: {id: "1%2C2"}},
  ];

  for (const {query, expected} of testCases) {
    it(query, () => {
      expect(parseRestQueryString(query)).toEqual(expected);
    });
  }
});
