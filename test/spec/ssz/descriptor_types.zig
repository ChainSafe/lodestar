//! Type constructors that generated SSZ fixture tests call with the shape a `typeDescriptor`
//! spells. They pick the fixed or variable variant from the element types, so the generator
//! never has to restate the SSZ fixed-size rules.

const std = @import("std");
const ssz = @import("ssz");

pub fn Vector(comptime Element: type, comptime length: comptime_int) type {
    if (ssz.isFixedType(Element)) return ssz.FixedVectorType(Element, length, .{});
    return ssz.VariableVectorType(Element, length);
}

pub fn List(comptime Element: type, comptime limit: comptime_int) type {
    if (ssz.isFixedType(Element)) return ssz.FixedListType(Element, limit, .{});
    return ssz.VariableListType(Element, limit);
}

/// A null `limit` declares no bound, which is the progressive list default.
pub fn ProgressiveList(comptime Element: type, comptime limit: ?usize) type {
    const bound = limit orelse std.math.maxInt(usize);
    if (ssz.isFixedType(Element)) return ssz.FixedProgressiveListType(Element, .{ .limit = bound });
    return ssz.VariableProgressiveListType(Element, .{ .limit = bound });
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
    inline for (@typeInfo(Fields).@"struct".fields) |field| {
        if (!ssz.isFixedType(field.type)) return false;
    }
    return true;
}
