const std = @import("std");
const Node = @import("persistent_merkle_tree").Node;
const Bitmap = @FieldType(Node.Pool, "free_slots");
const p = @import("proof");

pub const properties = Slots(5).properties ++ Slots(65).properties ++
    (if (@import("suite_options").extended) .{Slots(65).runtime_init} else .{});

fn Slots(comptime capacity: u32) type {
    comptime std.debug.assert((capacity > 1 and capacity < 64) or capacity == 65);
    return struct {
        const has_parent = capacity == 65;
        const word_count = if (has_parent) 3 else 1;
        const Words = [word_count]u64;
        const prefix = std.fmt.comptimePrint("persistent_merkle_tree.free_slot_bitmap{d}.", .{capacity});
        const domain = std.fmt.comptimePrint("{d} slots, ", .{capacity});

        const init_claim = "Initialization marks exactly the slots at or above the first free index as free.";

        const properties = .{
            p.property(
                prefix ++ "init",
                init_claim,
                domain ++ "every first_free from zero through capacity, every slot",
                init,
            ),
            p.property(
                prefix ++ "outOfMemory",
                "Initialization reports out of memory without consuming any buffer space.",
                domain ++ "every undersized aligned buffer, first_free <= capacity",
                outOfMemory,
            ),
            p.property(
                prefix ++ "lowest",
                "Lookup returns the lowest free index or capacity if full, without changing the bitmap.",
                domain ++ "all valid membership patterns",
                lowest,
            ),
            p.property(
                prefix ++ "insert",
                "Freeing a slot changes only its membership and keeps summaries and padding valid.",
                domain ++ "all valid membership patterns, any occupied slot",
                insert,
            ),
            p.property(
                prefix ++ "remove",
                "Taking a slot changes only its membership and keeps summaries and padding valid.",
                domain ++ "all valid membership patterns, any free slot",
                remove,
            ),
        };

        fn member(words: Words, j: u32) bool {
            return (words[j / 64] >> @as(u6, @truncate(j))) & 1 != 0;
        }

        fn leafPadding(words: Words) u64 {
            return words[if (has_parent) 1 else 0] >> (capacity % 64);
        }

        fn summary(words: Words) u64 {
            return @as(u64, @intFromBool(words[0] != 0)) + 2 * @as(u64, @intFromBool(words[1] != 0));
        }

        fn valid(b: *const Bitmap, words: *const Words) void {
            p.equal("capacity", capacity, b.capacity);
            p.equal("word count", words.len, b.words.len);
            p.expect("backing allocation", b.words.ptr == words.ptr);
            p.equal("level count", if (has_parent) 2 else 1, b.level_count);
            p.equal("leaf length", if (has_parent) 2 else 1, b.levels[0].len);
            p.expect("leaf slice", b.levels[0].ptr == words.ptr);
            if (has_parent) {
                p.equal("parent length", 1, b.levels[1].len);
                p.expect("parent slice", b.levels[1].ptr == words[2..].ptr);
                p.equal("parent including padding", summary(words.*), words[2]);
            }
            p.equal("leaf padding", 0, leafPadding(words.*));
        }

        const Initial = if (has_parent) enum { all, partial, boundary, empty } else enum { all, partial, empty };
        const runtime_init = p.property(
            prefix ++ "initRuntime",
            init_claim,
            domain ++ "symbolic first_free from zero through capacity, every slot",
            initRuntime,
        );

        fn init() Initial {
            return initialize(has_parent);
        }

        fn initRuntime() Initial {
            return initialize(false);
        }

        fn initialize(comptime split: bool) Initial {
            const first = p.symbol("first_free", u32);
            const j = p.symbol("j", u32);
            p.assume(first <= capacity and j < capacity);
            var words: Words = undefined;
            var fba = std.heap.FixedBufferAllocator.init(std.mem.asBytes(&words));
            // Split the symbolic loop bound into all 66 constants in the fast suite.
            var b = if (split) switch (first) {
                inline 0...capacity => |start| Bitmap.init(fba.allocator(), capacity, start) catch unreachable,
                else => unreachable,
            } else Bitmap.init(fba.allocator(), capacity, first) catch unreachable;
            defer b.deinit(fba.allocator());
            valid(&b, &words);
            p.equal("initial membership", j >= first, member(words, j));
            if (first == 0) return .all;
            if (first == capacity) return .empty;
            if (has_parent and first == 64) return .boundary;
            return .partial;
        }

        fn outOfMemory() void {
            const first = p.symbol("first_free", u32);
            const bytes = p.symbol("bytes", u32);
            p.assume(first <= capacity and bytes < @sizeOf(Words));
            var storage: [@sizeOf(Words)]u8 align(@alignOf(u64)) = undefined;
            var fba = std.heap.FixedBufferAllocator.init(storage[0..bytes]);
            if (Bitmap.init(fba.allocator(), capacity, first)) |bitmap| {
                var b = bitmap;
                defer b.deinit(fba.allocator());
                p.expect("allocation must fail", false);
            } else |err| {
                p.equal("allocation error", error.OutOfMemory, err);
                p.equal("unconsumed buffer", 0, fba.end_index);
            }
        }

        fn arbitrary(allocator: std.mem.Allocator) Bitmap {
            const words = p.array("words", u64, word_count);
            p.assume(leafPadding(words) == 0);
            if (has_parent) p.assume(words[2] == summary(words));
            const b = Bitmap.init(allocator, capacity, capacity) catch unreachable;
            @memcpy(b.words, &words);
            return b;
        }

        fn lowest() if (has_parent) enum { empty, low, high } else enum { empty, low } {
            var words: Words = undefined;
            var fba = std.heap.FixedBufferAllocator.init(std.mem.asBytes(&words));
            var b = arbitrary(fba.allocator());
            defer b.deinit(fba.allocator());
            const j = p.symbol("j", u32);
            p.assume(j < capacity);
            const before = words;
            const found = b.lowest();
            valid(&b, &words);
            inline for (before, words, 0..) |old, new, i| {
                p.equal(std.fmt.comptimePrint("unchanged word {d}", .{i}), old, new);
            }
            p.expect("index or sentinel", found <= capacity);
            if (j < found) p.expect("no earlier free slot", !member(before, j));
            if (found == capacity) return .empty;
            p.expect("free result", member(before, found));
            if (has_parent and found == 64) return .high;
            return .low;
        }

        const Change = if (has_parent) enum { propagated, stopped, high } else enum { propagated, stopped };

        fn insert() Change {
            return change(true);
        }

        fn remove() Change {
            return change(false);
        }

        fn change(comptime inserting: bool) Change {
            var words: Words = undefined;
            var fba = std.heap.FixedBufferAllocator.init(std.mem.asBytes(&words));
            var b = arbitrary(fba.allocator());
            defer b.deinit(fba.allocator());
            const slot = p.symbol("slot", u32);
            const j = p.symbol("j", u32);
            p.assume(slot < capacity and j < capacity and j != slot);
            const before = words;
            p.assume(member(before, slot) != inserting);
            if (inserting) b.insert(slot) else b.remove(slot);
            valid(&b, &words);
            p.equal("changed slot", inserting, member(words, slot));
            p.equal("other slot", member(before, j), member(words, j));
            if (has_parent and slot == 64) return .high;
            return if (before[0] == 0 or words[0] == 0) .propagated else .stopped;
        }
    };
}
