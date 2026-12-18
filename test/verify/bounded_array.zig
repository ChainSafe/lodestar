const std = @import("std");
const BoundedArray = @import("bounded_array").BoundedArray;
const p = @import("proof");

pub const properties = Array(1).properties ++ Array(3).properties;

fn Array(comptime capacity: u32) type {
    return struct {
        const A = BoundedArray(u32, capacity);
        const prefix = std.fmt.comptimePrint("bounded_array{d}.", .{capacity});
        const domain = std.fmt.comptimePrint("u32[{d}], ", .{capacity});
        const properties = .{
            p.property(
                prefix ++ "init",
                "A new array is empty.",
                domain ++ "default construction",
                init,
            ),
            p.property(
                prefix ++ "push",
                "Pushing appends one item and preserves all earlier items.",
                domain ++ "any live prefix shorter than capacity, any new item",
                push,
            ),
            p.property(
                prefix ++ "pop",
                "Popping removes and returns only the last item or returns null on an empty array.",
                domain ++ "every live prefix up to capacity, including empty",
                pop,
            ),
            p.property(
                prefix ++ "orderedRemove",
                "Removing an item preserves the order and values of all remaining items.",
                domain ++ "every nonempty live prefix up to capacity, any live index",
                orderedRemove,
            ),
            p.property(
                prefix ++ "clear",
                "Clearing the array leaves no live items.",
                domain ++ "every live prefix up to capacity",
                clear,
            ),
        };

        fn size(a: *const A, expected: u32) void {
            p.expect("count bound", a.count <= capacity);
            p.equal("count", expected, a.count);
            p.equal("live length", expected, a.constSlice().len);
            p.equal("empty", expected == 0, a.empty());
            p.equal("full", expected == capacity, a.full());
        }

        fn init() void {
            const a: A = .{};
            size(&a, 0);
        }

        fn arbitrary() A {
            const count = p.symbol("count", u32);
            p.assume(count <= capacity);
            return .{ .count = count, .buffer = p.array("buffer", u32, capacity) };
        }

        const Push = switch (capacity) {
            1 => enum { empty },
            2 => enum { empty, to_full },
            else => enum { empty, partial, to_full },
        };

        fn push() Push {
            const before = arbitrary();
            const item = p.symbol("item", u32);
            const j = p.symbol("j", u32);
            p.assume(before.count < capacity and (before.count == 0 or j < before.count));
            var a = before;
            a.push(item);
            size(&a, before.count + 1);
            p.equal("new last element", item, a.constSlice()[before.count]);
            if (capacity == 1 or before.count == 0) return .empty;
            p.equal("old prefix", before.buffer[j], a.constSlice()[j]);
            return if (capacity == 2 or before.count + 1 == capacity) .to_full else .partial;
        }

        fn pop() if (capacity == 1) enum { empty, singleton } else enum { empty, singleton, remaining } {
            const before = arbitrary();
            const j = p.symbol("j", u32);
            const remaining = before.count -| 1;
            p.assume(remaining == 0 or j < remaining);
            var a = before;
            const item = a.pop();
            size(&a, remaining);
            if (before.count == 0) {
                p.equal("empty pop", null, item);
                return .empty;
            }
            p.equal("old last element", before.buffer[remaining], item);
            if (capacity == 1 or remaining == 0) return .singleton;
            p.equal("old prefix", before.buffer[j], a.constSlice()[j]);
            return .remaining;
        }

        fn orderedRemove() if (capacity == 1) enum { singleton } else enum { singleton, before_index, shifted } {
            const before = arbitrary();
            const i = p.symbol("i", u32);
            const j = p.symbol("j", u32);
            p.assume(i < before.count);
            const remaining = before.count - 1;
            p.assume(remaining == 0 or j < remaining);
            var a = before;
            a.orderedRemove(i);
            size(&a, remaining);
            if (capacity == 1 or remaining == 0) return .singleton;
            p.equal("remaining element", before.buffer[if (j < i) j else j + 1], a.constSlice()[j]);
            return if (j < i) .before_index else .shifted;
        }

        fn clear() enum { empty, nonempty } {
            var a = arbitrary();
            const count = a.count;
            a.clear();
            size(&a, 0);
            return if (count == 0) .empty else .nonempty;
        }
    };
}
