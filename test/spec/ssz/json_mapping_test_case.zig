//! Runs the `ssz_json` fixtures: a valid document parses, writes back as the same document, and
//! encodes to the fixture's SSZ bytes; an invalid one fails to parse.

const std = @import("std");
const ssz = @import("ssz");
const hex = @import("hex");
const expectInvalid = @import("json_test_case.zig").expectInvalid;
const Allocator = std.mem.Allocator;
const Value = std.json.Value;

fn deserializeFromJson(comptime ST: type, arena: Allocator, document: []const u8, out: *ST.Type) !void {
    var scanner = std.json.Scanner.initCompleteInput(arena, document);
    if (comptime ssz.isFixedType(ST)) try ST.deserializeFromJson(&scanner, out) else try ST.deserializeFromJson(arena, &scanner, out);
    if (try scanner.next() != .end_of_document) return error.TrailingJson;
}

fn serializeIntoJson(comptime ST: type, arena: Allocator, value: *const ST.Type) ![]const u8 {
    var buffer = std.Io.Writer.Allocating.init(arena);
    var writer: std.json.Stringify = .{ .writer = &buffer.writer };
    if (comptime ssz.isFixedType(ST)) try ST.serializeIntoJson(&writer, value) else try ST.serializeIntoJson(arena, &writer, value);
    return buffer.written();
}

/// JSON equality: object members compare by name, whatever order they were written in.
fn expectJsonEqual(expected: Value, actual: Value) !void {
    try std.testing.expectEqual(std.meta.activeTag(expected), std.meta.activeTag(actual));
    switch (expected) {
        .object => |members| {
            try std.testing.expectEqual(members.count(), actual.object.count());
            var it = members.iterator();
            while (it.next()) |member| {
                try expectJsonEqual(member.value_ptr.*, actual.object.get(member.key_ptr.*) orelse return error.MissingMember);
            }
        },
        .array => |items| {
            try std.testing.expectEqual(items.items.len, actual.array.items.len);
            for (items.items, actual.array.items) |e, a| try expectJsonEqual(e, a);
        },
        .string => |text| try std.testing.expectEqualStrings(text, actual.string),
        .number_string => |text| try std.testing.expectEqualStrings(text, actual.number_string),
        .bool => |flag| try std.testing.expectEqual(flag, actual.bool),
        .null => {},
        .integer, .float => unreachable,
    }
}

pub fn run(comptime ST: type, backing_allocator: Allocator, file: []const u8) !void {
    var arena_state = std.heap.ArenaAllocator.init(backing_allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    const content = try std.Io.Dir.cwd().readFileAlloc(std.testing.io, file, arena, .limited(16 * 1024 * 1024));
    const fixture = (try std.json.parseFromSliceLeaky(Value, arena, content, .{ .parse_numbers = false })).object;
    const document = fixture.get("document").?;
    const document_text = try std.json.Stringify.valueAlloc(arena, document, .{});

    var value = ST.init;
    if (!fixture.get("valid").?.bool) return expectInvalid(deserializeFromJson(ST, arena, document_text, &value));
    try deserializeFromJson(ST, arena, document_text, &value);

    const written = try serializeIntoJson(ST, arena, &value);
    try expectJsonEqual(document, try std.json.parseFromSliceLeaky(Value, arena, written, .{ .parse_numbers = false }));

    const serialized_hex = fixture.get("serialized").?.string;
    const serialized = try hex.hexToBytes(try arena.alloc(u8, hex.hexByteLen(serialized_hex)), serialized_hex);
    const size = if (comptime ssz.isFixedType(ST)) ST.fixed_size else ST.serializedSize(&value);
    const bytes = try arena.alloc(u8, size);
    try std.testing.expectEqual(size, ST.serializeIntoBytes(&value, bytes));
    try std.testing.expectEqualSlices(u8, serialized, bytes);
}
