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
} from "@chainsafe/ssz";

/** The type an ethereum/ssz-specs fixture declares. Which fields are set depends on `kind`. */
export type SszTypeDescriptor = {
  kind: string;
  length: number;
  limit?: number;
  elementType: SszTypeDescriptor;
  fields: {name: string; type: SszTypeDescriptor}[];
  activeFields: number[];
  options: {selector: number; type: SszTypeDescriptor}[];
};

export function getSszSpecTestType(descriptor: SszTypeDescriptor): Type<unknown> {
  const {kind, length, limit = 0} = descriptor;
  switch (kind) {
    case "Boolean":
      return new BooleanType();
    case "Uint8":
      return new UintNumberType(1);
    case "Uint16":
      return new UintNumberType(2);
    case "Uint32":
      return new UintNumberType(4);
    case "Uint64":
      return new UintBigintType(8);
    case "Uint128":
      return new UintBigintType(16);
    case "Uint256":
      return new UintBigintType(32);
    case "BitVector":
      return new BitVectorType(length);
    case "BitList":
      return new BitListType(limit);
    case "ProgressiveBitList":
      return new ProgressiveBitListType();
    case "ByteVector":
      return new ByteVectorType(length);
    case "ByteList":
      return new ByteListType(limit);
    case "Vector": {
      if (descriptor.elementType.kind === "Byte") return new ByteVectorType(length);
      const element = getSszSpecTestType(descriptor.elementType);
      return isBasicType(element)
        ? new VectorBasicType(element, length)
        : new VectorCompositeType(element as CompositeTypeAny, length);
    }
    case "List": {
      if (descriptor.elementType.kind === "Byte") return new ByteListType(limit);
      const element = getSszSpecTestType(descriptor.elementType);
      return isBasicType(element)
        ? new ListBasicType(element, limit)
        : new ListCompositeType(element as CompositeTypeAny, limit);
    }
    case "ProgressiveList": {
      if (descriptor.elementType.kind === "Byte") return new ProgressiveByteListType();
      const element = getSszSpecTestType(descriptor.elementType);
      return isBasicType(element)
        ? new ProgressiveListBasicType(element)
        : new ProgressiveListCompositeType(element as CompositeTypeAny);
    }
    case "Container":
      return new ContainerType(getFieldTypes(descriptor));
    case "ProgressiveContainer":
      return new ProgressiveContainerType(
        getFieldTypes(descriptor),
        descriptor.activeFields.map((bit) => bit === 1)
      );
    case "CompatibleUnion":
      return new CompatibleUnionType(
        Object.fromEntries(descriptor.options.map(({selector, type}) => [selector, getSszSpecTestType(type)]))
      );
    default:
      throw Error(`Unknown SSZ type ${kind}`);
  }
}

function getFieldTypes({fields}: SszTypeDescriptor): Record<string, Type<unknown>> {
  return Object.fromEntries(fields.map(({name, type}) => [name, getSszSpecTestType(type)]));
}
