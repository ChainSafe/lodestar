const std = @import("std");
const Allocator = std.mem.Allocator;
const ForkSeq = @import("config").ForkSeq;
const ForkTypes = @import("fork_types.zig").ForkTypes;

fn StateListUnion(comptime field: []const u8, comptime iterator: bool) type {
    var names: [ForkSeq.count][:0]const u8 = undefined;
    var tags: [ForkSeq.count]u8 = undefined;
    var payloads: [ForkSeq.count]type = undefined;
    var attributes: [ForkSeq.count]std.lang.Type.Union.FieldAttributes = undefined;
    var count: usize = 0;
    for (std.meta.tags(ForkSeq)) |fork| {
        const State = ForkTypes(fork).BeaconState;
        if (!@hasField(State.Type, field)) continue;
        const List = State.getFieldType(field);
        if (List.kind != .list and List.kind != .progressive_list) {
            @compileError("AnyStateList requires a list field");
        }
        const Payload = if (iterator) List.TreeView.ReadonlyIterator else *List.TreeView;
        names[count] = @tagName(fork);
        tags[count] = @backingInt(fork);
        payloads[count] = Payload;
        attributes[count] = .{ .@"align" = @alignOf(Payload) };
        count += 1;
    }
    if (count == 0) @compileError("no supported fork has this state list field");
    const Tag = @Enum(u8, .exhaustive, names[0..count], tags[0..count]);
    return @Union(.auto, Tag, names[0..count], payloads[0..count], attributes[0..count]);
}

/// Borrows a list view owned by its parent `AnyBeaconState`. Functions that take or return an element use the type of
/// the first fork with the list and return `error.InvalidAtFork` at a fork with another one, such as Izar validators.
pub fn AnyStateList(comptime field: []const u8) type {
    const Payload = StateListUnion(field, false);
    const FirstView = @typeInfo(Payload).@"union".field_types[0];
    const List = @typeInfo(FirstView).pointer.child.SszType;
    return struct {
        inner: Payload,

        const Self = @This();
        pub const Element = List.TreeView.Element;

        fn hasSameElement(comptime OtherList: type) bool {
            return OtherList.Element == List.Element;
        }

        pub fn fromView(comptime fork: ForkSeq, view: *ForkTypes(fork).BeaconState.getFieldType(field).TreeView) Self {
            return .{ .inner = @unionInit(Payload, @tagName(fork), view) };
        }

        pub fn length(self: Self) !usize {
            return switch (self.inner) {
                inline else => |view| view.length(),
            };
        }

        pub fn commit(self: Self) !void {
            return switch (self.inner) {
                inline else => |view| view.commit(),
            };
        }

        pub fn get(self: Self, index: usize) !Element {
            return switch (self.inner) {
                inline else => |view| if (comptime hasSameElement(@TypeOf(view.*).SszType)) view.get(index) else error.InvalidAtFork,
            };
        }

        pub fn getReadonly(self: Self, index: usize) !Element {
            return switch (self.inner) {
                inline else => |view| if (comptime hasSameElement(@TypeOf(view.*).SszType)) view.getReadonly(index) else error.InvalidAtFork,
            };
        }

        pub fn set(self: Self, index: usize, value: Element) !void {
            return switch (self.inner) {
                inline else => |view| if (comptime hasSameElement(@TypeOf(view.*).SszType)) view.set(index, value) else error.InvalidAtFork,
            };
        }

        pub fn getValue(self: Self, allocator: Allocator, index: usize, out: *List.Element.Type) !void {
            return switch (self.inner) {
                inline else => |view| if (comptime hasSameElement(@TypeOf(view.*).SszType)) view.getValue(allocator, index, out) else error.InvalidAtFork,
            };
        }

        pub fn getAll(self: Self, allocator: ?Allocator) ![]Element {
            return switch (self.inner) {
                inline else => |view| if (comptime hasSameElement(@TypeOf(view.*).SszType)) view.getAll(allocator) else error.InvalidAtFork,
            };
        }

        pub fn getAllInto(self: Self, out: []Element) ![]Element {
            return switch (self.inner) {
                inline else => |view| if (comptime hasSameElement(@TypeOf(view.*).SszType)) view.getAllInto(out) else error.InvalidAtFork,
            };
        }

        pub fn push(self: Self, value: Element) !void {
            return switch (self.inner) {
                inline else => |view| if (comptime hasSameElement(@TypeOf(view.*).SszType)) view.push(value) else error.InvalidAtFork,
            };
        }

        pub fn pushValue(self: Self, value: *const List.Element.Type) !void {
            return switch (self.inner) {
                inline else => |view| if (comptime hasSameElement(@TypeOf(view.*).SszType)) view.pushValue(value) else error.InvalidAtFork,
            };
        }

        pub fn toBytes(self: Self, out: []u8) !usize {
            return switch (self.inner) {
                inline else => |view| view.toBytes(out),
            };
        }

        pub fn serializedSize(self: Self) !usize {
            return switch (self.inner) {
                inline else => |view| view.serializedSize(),
            };
        }

        pub fn iteratorReadonly(self: Self, start_index: usize) ReadonlyIterator {
            return switch (self.inner) {
                inline else => |view, tag| .{ .inner = @unionInit(IteratorPayload, @tagName(tag), view.iteratorReadonly(start_index)) },
            };
        }

        const IteratorPayload = StateListUnion(field, true);

        pub const ReadonlyIterator = struct {
            inner: IteratorPayload,

            pub fn nextValuePtr(self: *ReadonlyIterator) !*const List.Element.Type {
                return switch (self.inner) {
                    inline else => |*iterator, tag| if (comptime hasSameElement(ForkTypes(@field(ForkSeq, @tagName(tag))).BeaconState.getFieldType(field))) iterator.nextValuePtr() else error.InvalidAtFork,
                };
            }
        };
    };
}
