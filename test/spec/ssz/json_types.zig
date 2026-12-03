//! The types an ethereum/ssz-specs fixture declares in its `typeDescriptor`, one per descriptor kind.

const ssz = @import("ssz");

pub const Boolean = ssz.BoolType();
pub const Uint8 = ssz.UintType(8);
pub const Uint16 = ssz.UintType(16);
pub const Uint32 = ssz.UintType(32);
pub const Uint64 = ssz.UintType(64);
pub const Uint128 = ssz.UintType(128);
pub const Uint256 = ssz.UintType(256);
pub const BitVector = ssz.BitVectorType;
pub const BitList = ssz.BitListType;
pub const ProgressiveBitList = ssz.ProgressiveBitListType(.{});
pub const ByteVector = ssz.ByteVectorType;
pub const ByteList = ssz.ByteListType;
pub const CompatibleUnion = ssz.CompatibleUnionType;

/// Only used as an element: a list of `Byte` is a byte list, and a vector a byte vector.
pub const Byte = opaque {};

pub fn Vector(comptime Element: type, comptime length: comptime_int) type {
    if (Element == Byte) return ssz.ByteVectorType(length);
    if (ssz.isFixedType(Element)) return ssz.FixedVectorType(Element, length, .{});
    return ssz.VariableVectorType(Element, length);
}

pub fn List(comptime Element: type, comptime limit: comptime_int) type {
    if (Element == Byte) return ssz.ByteListType(limit);
    if (ssz.isFixedType(Element)) return ssz.FixedListType(Element, limit, .{});
    return ssz.VariableListType(Element, limit);
}

pub fn ProgressiveList(comptime Element: type) type {
    if (Element == Byte) return ssz.ProgressiveByteListType(.{});
    if (ssz.isFixedType(Element)) return ssz.FixedProgressiveListType(Element, .{});
    return ssz.VariableProgressiveListType(Element, .{});
}

pub fn Container(comptime Fields: type) type {
    if (allFixed(Fields)) return ssz.FixedContainerType(Fields);
    return ssz.VariableContainerType(Fields);
}

pub fn ProgressiveContainer(comptime Fields: type, comptime active_fields: []const u1) type {
    if (allFixed(Fields)) return ssz.FixedProgressiveContainerType(Fields, active_fields);
    return ssz.VariableProgressiveContainerType(Fields, active_fields);
}

fn allFixed(comptime Fields: type) bool {
    for (@typeInfo(Fields).@"struct".fields) |field| {
        if (!ssz.isFixedType(field.type)) return false;
    }
    return true;
}
