import {describe, expect, it} from "vitest";
import {splitEncodedCommasInArrayParams} from "../../../../src/api/rest/base.js";

describe("api / rest / splitEncodedCommasInArrayParams", () => {
  const schema = {properties: {id: {type: "array"}, dirpath: {type: "string"}}};

  // Values as `qs` leaves them: literal commas are already split, a decoded `%2C` stays inside a value
  const testCases: {name: string; query: Record<string, unknown>; expected: Record<string, unknown>}[] = [
    {name: "single id", query: {id: "1"}, expected: {id: "1"}},
    {name: "already split ids", query: {id: ["1", "2"]}, expected: {id: ["1", "2"]}},
    {name: "id=1%2C2", query: {id: "1,2"}, expected: {id: ["1", "2"]}},
    {name: "id=1%2C2,3&id=4", query: {id: ["1,2", "3", "4"]}, expected: {id: ["1", "2", "3", "4"]}},
    {name: "scalar keeps its comma", query: {dirpath: "/tmp/a,b"}, expected: {dirpath: "/tmp/a,b"}},
    {name: "param not in schema", query: {other: "a,b"}, expected: {other: "a,b"}},
  ];

  for (const {name, query, expected} of testCases) {
    it(name, () => {
      splitEncodedCommasInArrayParams(query, schema);
      expect(query).toEqual(expected);
    });
  }
});
