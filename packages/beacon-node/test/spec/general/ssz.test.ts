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
import {runValidSszTest} from "../utils/runValidSszTest.js";
import {isSkippedStricterCase, knownDefects, sszFixtures} from "./ssz_fixtures.js";
import {SszTypeDescriptor, sszTypeFromDescriptor} from "./ssz_types.js";

// Zero limits are legal SSZ, but @chainsafe/ssz list types reject them at construction.
const zeroLimitCases = knownDefects(
  "ssz",
  [
    "zero_capacity/bitlist0/invalid/one_bit",
    "zero_capacity/bitlist0/delimiter_only",
    "zero_capacity/bytelist0/empty",
    "zero_capacity/uint64_list0/empty",
  ],
  (testCase) => hasZeroLimit(testCase.typeDescriptor)
);

// @chainsafe/ssz deserializeToViewDU accepts a boolean byte other than 0x00 or 0x01 inside a
// vector, though deserialize rejects it. These cases assert the defect so they fail once it is fixed.
const viewDUAcceptsNonCanonicalBoolean = knownDefects("ssz", ["boolean_vector3/invalid/element_not_a_bit"]);

type SszCase = {valid: boolean; typeDescriptor: SszTypeDescriptor; serialized: string; value?: unknown; root?: string};

const casesByKind = new Map<string, ReturnType<typeof sszFixtures>>();
for (const fixture of sszFixtures("ssz")) {
  casesByKind.set(fixture.entry.kind, [...(casesByKind.get(fixture.entry.kind) ?? []), fixture]);
}

for (const [kind, entries] of casesByKind) {
  describe(`ssz/${kind}`, () => {
    for (const {entry, testCase: fixtureCase} of entries) {
      const testCase = fixtureCase as SszCase;
      const descriptor = testCase.typeDescriptor;

      if (zeroLimitCases.has(entry.id) || isSkippedStricterCase(entry, testCase)) {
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
