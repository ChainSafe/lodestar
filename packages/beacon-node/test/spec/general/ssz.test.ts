import fs from "node:fs";
import path from "node:path";
import {describe, expect, it} from "vitest";
import {
  ArrayType,
  BitArray,
  ByteArrayType,
  CompatibleUnionType,
  ContainerType,
  ProgressiveContainerType,
  Type,
  fromHexString,
  isCompositeType,
} from "@chainsafe/ssz";
import {sszSpecTests} from "../specTestVersioning.js";
import {runValidSszTest} from "../utils/runValidSszTest.js";
import {SszTypeDescriptor, sszTypeFromDescriptor} from "./ssz_types.js";

type IndexEntry = {id: string; path: string; kind: string; valid: boolean};

type SszFixture = {
  valid: boolean;
  typeDescriptor: SszTypeDescriptor;
  serialized: string;
  value?: unknown;
  root?: string;
};

// Zero limits are legal SSZ, but @chainsafe/ssz list types reject them at construction.
const zeroLimitCases = new Set([
  "zero_capacity/bitlist0/invalid/one_bit",
  "zero_capacity/bitlist0/delimiter_only",
  "zero_capacity/bytelist0/empty",
  "zero_capacity/uint64_list0/empty",
]);

// @chainsafe/ssz deserializeToViewDU accepts a boolean byte other than 0x00 or 0x01 inside a
// vector, though deserialize rejects it. These cases assert the defect so they fail once it is fixed.
const viewDUAcceptsNonCanonicalBoolean = new Set(["boolean_vector3/invalid/element_not_a_bit"]);

const fixturesDir = path.join(sszSpecTests.outputDir, "fixtures");
const index = JSON.parse(fs.readFileSync(path.join(fixturesDir, "index.json"), "utf8")) as {cases: IndexEntry[]};
// The other fixture formats need runners of their own and are not run yet.
const sszCases = index.cases.filter((entry) => entry.path.startsWith("ssz/"));
const sszFileCount = fs
  .readdirSync(path.join(fixturesDir, "ssz"), {recursive: true})
  .filter((file) => String(file).endsWith(".json")).length;
if (sszCases.length === 0 || sszCases.length !== sszFileCount) {
  throw Error(`SSZ index lists ${sszCases.length} cases but fixtures/ssz holds ${sszFileCount} files`);
}
for (const id of [...zeroLimitCases, ...viewDUAcceptsNonCanonicalBoolean]) {
  if (!sszCases.some((entry) => entry.id === id)) {
    throw Error(`Known-defect SSZ case not in fixtures: ${id}`);
  }
}

const casesByKind = new Map<string, IndexEntry[]>();
for (const entry of sszCases) {
  casesByKind.set(entry.kind, [...(casesByKind.get(entry.kind) ?? []), entry]);
}

for (const [kind, entries] of casesByKind) {
  describe(`ssz/${kind}`, () => {
    for (const entry of entries) {
      const testCase = JSON.parse(fs.readFileSync(path.join(fixturesDir, entry.path), "utf8")) as SszFixture;
      const descriptor = testCase.typeDescriptor;

      if (zeroLimitCases.has(entry.id)) {
        if (!hasZeroLimit(descriptor)) {
          throw Error(`Skipped SSZ case declares no zero limit: ${entry.id}`);
        }
        it.skip(entry.id, () => {});
        continue;
      }

      it(entry.id, () => {
        const type = sszTypeFromDescriptor(descriptor);
        const serialized = fromHexString(testCase.serialized);

        if (!testCase.valid) {
          expect(() => type.deserialize(serialized), `${entry.id}: expected deserialize to reject`).toThrow();
          if (isCompositeType(type) && !(type instanceof ByteArrayType)) {
            const decodeToViewDU = (): unknown => type.deserializeToViewDU(serialized);
            if (viewDUAcceptsNonCanonicalBoolean.has(entry.id)) {
              expect(decodeToViewDU, `${entry.id}: ViewDU defect fixed, drop it from the known list`).not.toThrow();
            } else {
              expect(decodeToViewDU, `${entry.id}: expected deserializeToViewDU to reject`).toThrow();
            }
          }
          return;
        }

        const expectedValue = fromFixtureValue(descriptor, type, testCase.value);
        expect(
          type.equals(type.deserialize(serialized), expectedValue),
          `${entry.id}: deserialized value does not match the fixture`
        ).toBe(true);
        runValidSszTest(type, {
          root: testCase.root as string,
          serialized,
          jsonValue: type.toJson(expectedValue),
        });
      });
    }
  });
}

/** Reads the fixture's value without the decoder under test: bitfields are taken bit by bit off their hex. */
function fromFixtureValue(descriptor: SszTypeDescriptor, type: Type<unknown>, json: unknown): unknown {
  switch (descriptor.kind) {
    case "Byte":
      return fromHexString(json as string)[0];
    case "BitVector":
    case "BitList":
    case "ProgressiveBitList": {
      const bytes = fromHexString(json as string);
      const lastByte = bytes.at(-1) ?? 0;
      if (descriptor.kind === "BitVector" ? bytes.length !== Math.ceil(descriptor.length / 8) : lastByte === 0) {
        throw Error(`Malformed ${descriptor.kind} fixture value ${json}`);
      }
      const bitLength =
        descriptor.kind === "BitVector" ? descriptor.length : (bytes.length - 1) * 8 + (31 - Math.clz32(lastByte));
      return BitArray.fromBoolArray(
        Array.from({length: bitLength}, (_, i) => ((bytes[Math.floor(i / 8)] >> (i % 8)) & 1) === 1)
      );
    }
    case "Vector":
    case "List":
    case "ProgressiveList": {
      if (descriptor.elementType.kind === "Byte") return type.fromJson(json);
      if (!(type instanceof ArrayType)) throw Error(`Expected an array type for ${descriptor.kind}`);
      const elementType = type.elementType as Type<unknown>;
      return (json as unknown[]).map((item) => fromFixtureValue(descriptor.elementType, elementType, item));
    }
    case "Container":
    case "ProgressiveContainer": {
      if (!(type instanceof ContainerType || type instanceof ProgressiveContainerType)) {
        throw Error(`Expected a container type for ${descriptor.kind}`);
      }
      const fields = type.fields as Record<string, Type<unknown>>;
      const object = json as Record<string, unknown>;
      const value: Record<string, unknown> = {};
      for (const field of descriptor.fields) {
        value[field.name] = fromFixtureValue(field.type, fields[field.name], object[field.name]);
      }
      return value;
    }
    case "CompatibleUnion": {
      const union = json as {selector: string; data: unknown};
      const selector = Number(union.selector);
      const option = descriptor.options.find((candidate) => candidate.selector === selector);
      if (option === undefined) throw Error(`Unknown union selector ${selector}`);
      if (!(type instanceof CompatibleUnionType)) throw Error("Expected a compatible union type");
      const data = fromFixtureValue(option.type, type.getType(selector), union.data);
      return {selector, data};
    }
    default:
      return type.fromJson(json);
  }
}

function hasZeroLimit(descriptor: SszTypeDescriptor): boolean {
  if ("limit" in descriptor && descriptor.limit === 0) return true;
  if ("elementType" in descriptor) return hasZeroLimit(descriptor.elementType);
  if ("fields" in descriptor) return descriptor.fields.some((field) => hasZeroLimit(field.type));
  if ("options" in descriptor) return descriptor.options.some((option) => hasZeroLimit(option.type));
  return false;
}
