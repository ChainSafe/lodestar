import {
  BitListType,
  BitVectorType,
  BooleanType,
  ByteListType,
  ByteVectorType,
  CompatibleUnionType,
  CompositeTypeAny,
  ContainerType,
  ListBasicType,
  ListCompositeType,
  ProgressiveBitListType,
  ProgressiveByteListType,
  ProgressiveContainerType,
  ProgressiveListBasicType,
  ProgressiveListCompositeType,
  Type,
  UintBigintType,
  UintNumberType,
  VectorBasicType,
  VectorCompositeType,
  isBasicType,
  isCompositeType,
} from "@chainsafe/ssz";

type UintNumberByteLen = ConstructorParameters<typeof UintNumberType>[0];
type UintBigintByteLen = ConstructorParameters<typeof UintBigintType>[0];

/** The `typeDescriptor` of an ethereum/ssz-specs fixture: the full declaration of the case's type. */
export type SszTypeDescriptor =
  | {kind: `Uint${number}`; bits: number}
  | {kind: "Byte"}
  | {kind: "Boolean"}
  | {kind: "BitVector" | "ByteVector"; length: number}
  | {kind: "BitList" | "ByteList"; limit: number}
  | {kind: "ProgressiveBitList"; limit?: number}
  | {kind: "Vector"; length: number; elementType: SszTypeDescriptor}
  | {kind: "List"; limit: number; elementType: SszTypeDescriptor}
  | {kind: "ProgressiveList"; limit?: number; elementType: SszTypeDescriptor}
  | {kind: "Container"; fields: SszFieldDescriptor[]}
  | {kind: "ProgressiveContainer"; activeFields?: number[]; fields: SszFieldDescriptor[]}
  | {kind: "CompatibleUnion"; options: {selector: number; type: SszTypeDescriptor}[]};

type SszFieldDescriptor = {name: string; type: SszTypeDescriptor};

/**
 * A descriptor this harness cannot hand to @chainsafe/ssz. A refusal test must not count it as the
 * library refusing the declaration.
 */
export class DescriptorError extends Error {}

/**
 * Builds the type a descriptor declares. Collections of `Byte` become byte arrays, which merkleize
 * the same but read their fixture value as one hex string.
 */
export function sszTypeFromDescriptor(descriptor: SszTypeDescriptor): Type<unknown> {
  if (descriptor.kind.startsWith("Uint")) {
    // The library decides which widths are legal.
    const {bits} = descriptor as {bits: number};
    return bits <= 32
      ? new UintNumberType((bits / 8) as UintNumberByteLen)
      : new UintBigintType((bits / 8) as UintBigintByteLen);
  }
  switch (descriptor.kind) {
    case "Byte":
      return new UintNumberType(1);
    case "Boolean":
      return new BooleanType();
    case "BitVector":
      return new BitVectorType(descriptor.length);
    case "BitList":
      return new BitListType(descriptor.limit);
    case "ProgressiveBitList":
      return new ProgressiveBitListType({limit: descriptor.limit});
    case "ByteVector":
      return new ByteVectorType(descriptor.length);
    case "ByteList":
      return new ByteListType(descriptor.limit);
    case "Vector": {
      if (descriptor.elementType.kind === "Byte") return new ByteVectorType(descriptor.length);
      const elementType = sszTypeFromDescriptor(descriptor.elementType);
      if (isBasicType(elementType)) return new VectorBasicType(elementType, descriptor.length);
      return new VectorCompositeType(asComposite(elementType), descriptor.length);
    }
    case "List": {
      if (descriptor.elementType.kind === "Byte") return new ByteListType(descriptor.limit);
      const elementType = sszTypeFromDescriptor(descriptor.elementType);
      if (isBasicType(elementType)) return new ListBasicType(elementType, descriptor.limit);
      return new ListCompositeType(asComposite(elementType), descriptor.limit);
    }
    case "ProgressiveList": {
      const opts = {limit: descriptor.limit};
      if (descriptor.elementType.kind === "Byte") return new ProgressiveByteListType(opts);
      const elementType = sszTypeFromDescriptor(descriptor.elementType);
      if (isBasicType(elementType)) return new ProgressiveListBasicType(elementType, opts);
      return new ProgressiveListCompositeType(asComposite(elementType), opts);
    }
    case "Container":
      return new ContainerType(fieldTypes(descriptor.fields));
    case "ProgressiveContainer": {
      const {activeFields} = descriptor;
      if (activeFields === undefined || activeFields.some((bit) => bit !== 0 && bit !== 1)) {
        throw new DescriptorError(`Unrepresentable layout ${JSON.stringify(activeFields)}`);
      }
      return new ProgressiveContainerType(
        fieldTypes(descriptor.fields),
        activeFields.map((bit) => bit === 1)
      );
    }
    case "CompatibleUnion": {
      const options: Record<number, Type<unknown>> = {};
      for (const option of descriptor.options) {
        options[option.selector] = sszTypeFromDescriptor(option.type);
      }
      return new CompatibleUnionType(options);
    }
    default:
      throw new DescriptorError(`Unknown kind ${descriptor.kind}`);
  }
}

function asComposite(type: Type<unknown>): CompositeTypeAny {
  if (!isCompositeType(type)) throw new DescriptorError(`Expected a composite element type, got ${type.typeName}`);
  return type;
}

function fieldTypes(fields: SszFieldDescriptor[]): Record<string, Type<unknown>> {
  const types: Record<string, Type<unknown>> = {};
  for (const field of fields) {
    types[field.name] = sszTypeFromDescriptor(field.type);
  }
  // Integer-like keys would reorder in a JS object, and SSZ field order is part of the type.
  if (Object.keys(types).join() !== fields.map((field) => field.name).join()) {
    throw new DescriptorError(`Field order not preserved: ${fields.map((field) => field.name).join()}`);
  }
  return types;
}
