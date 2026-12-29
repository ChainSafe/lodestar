import {describe, expect, it} from "vitest";
import {NUMBER_OF_COLUMNS} from "@lodestar/params";
import {ApiError} from "../../../../src/api/impl/errors.js";
import {normalizeArrayQueryParams} from "../../../../src/api/rest/base.js";

describe("api / rest / normalizeArrayQueryParams", () => {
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
      normalizeArrayQueryParams(query, schema);
      expect(query).toEqual(expected);
    });
  }

  // The array limit is NUMBER_OF_COLUMNS, the same `qs` applies to literal commas
  it("accepts encoded commas up to the array limit", () => {
    const ids = Array.from({length: NUMBER_OF_COLUMNS}, (_, i) => String(i));
    const query: Record<string, unknown> = {id: ids.join(",")};
    normalizeArrayQueryParams(query, schema);
    expect(query.id).toEqual(ids);
  });

  it("rejects encoded commas over the array limit", () => {
    const query = {id: Array.from({length: NUMBER_OF_COLUMNS + 1}, (_, i) => i).join(",")};
    expect(() => normalizeArrayQueryParams(query, schema)).toThrow(ApiError);
  });

  // `qs` returns a list longer than `arrayLimit`, literal commas or repeated keys, as an object with index keys
  it("reports the array limit for a list `qs` turned into an object", () => {
    const query = {id: Object.fromEntries(Array.from({length: NUMBER_OF_COLUMNS + 1}, (_, i) => [i, String(i)]))};
    expect(() => normalizeArrayQueryParams(query, schema)).toThrow(
      `id has ${NUMBER_OF_COLUMNS + 1} items, must NOT have more than ${NUMBER_OF_COLUMNS}`
    );
  });

  it("leaves a small object for schema validation", () => {
    const query = {id: {"0": "1", "1": "2"}};
    normalizeArrayQueryParams(query, schema);
    expect(query).toEqual({id: {"0": "1", "1": "2"}});
  });
});
