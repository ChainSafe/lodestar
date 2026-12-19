const std = @import("std");
const Node = @import("persistent_merkle_tree").Node;
const State = Node.State;
const Kind = Node.NodeKind;
const p = @import("proof");

const prefix = "persistent_merkle_tree.node_state.";
const domain = "all in-use NodeKind values, every u28 count";
const max_count = std.math.maxInt(u28);

pub const properties = .{
    p.property(
        prefix ++ "initInUse",
        "Packing preserves the node kind and reference count and keeps live states distinct from the free marker.",
        domain ++ " and the free sentinel",
        initInUse,
    ),
    p.property(
        prefix ++ "setKind",
        "Changing the node kind preserves the reference count.",
        domain ++ ", all in-use replacements",
        setKind,
    ),
    p.property(
        prefix ++ "incRefCount",
        "Incrementing adds one and preserves the kind. At the maximum it reports overflow without changing any bit.",
        domain ++ ", including overflow",
        incRefCount,
    ),
    p.property(
        prefix ++ "decRefCount",
        "Decrementing subtracts one, stops at zero and preserves the node kind.",
        domain ++ ", including zero",
        decRefCount,
    ),
};

fn nodeKind(comptime name: []const u8) Kind {
    const kind = std.enums.fromInt(Kind, p.symbol(name, u32));
    p.assume(kind != null);
    return kind.?;
}

fn inUseKind(comptime name: []const u8) Kind {
    const kind = nodeKind(name);
    p.assume(kind != .free);
    return kind;
}

fn refCount() u32 {
    const count = p.symbol("count", u32);
    p.assume(count <= max_count);
    return count;
}

fn expectKind(state: State, kind: Kind) void {
    p.equal("free sentinel", kind == .free, state == .free);
    p.equal("free flag", kind == .free, state.isFree());
    p.equal("decoded kind", kind, state.kind());
    p.equal("zero", kind == .zero, state.isZero());
    p.equal("leaf", kind == .leaf, state.isLeaf());
    p.equal("branch", kind == .branch, state.isBranch());
    p.equal("chunked leaf", kind == .chunked_leaf, state.isChunkedLeaf());
    p.equal("container struct", kind == .container_struct, state.isContainerStruct());
}

fn initInUse() Kind {
    const kind = nodeKind("kind");
    if (kind == .free) {
        p.equal("free encoding", 0x8000_0000, @backingInt(State.free));
        expectKind(.free, kind);
        return .free;
    }
    const count = refCount();
    p.equal("count limit", max_count, Node.max_ref_count);
    const state = State.initInUse(kind, count);
    expectKind(state, kind);
    p.equal("decoded count", count, state.refCount());
    p.equal("stored count", count, @backingInt(state) & max_count);
    p.equal("stored kind", @backingInt(kind) - 1, @backingInt(state) >> @bitSizeOf(u28));
    return kind;
}

fn expectState(state: State, kind: Kind, count: u32) void {
    p.equal("kind", kind, state.kind());
    p.equal("reference count", count, state.refCount());
    p.equal("canonical state", State.initInUse(kind, count), state);
}

fn setKind() enum { unchanged, changed } {
    const kind = inUseKind("kind");
    const count = refCount();
    const new_kind = inUseKind("new_kind");
    var state = State.initInUse(kind, count);
    state.setKind(new_kind);
    expectState(state, new_kind, count);
    return if (kind == new_kind) .unchanged else .changed;
}

fn incRefCount() enum { from_zero, regular, to_max, overflow } {
    const kind = inUseKind("kind");
    const count = refCount();
    var state = State.initInUse(kind, count);
    const before = state;
    if (state.incRefCount()) |result| {
        p.expect("increment must fail at max", count < max_count);
        p.equal("increment result", count + 1, result);
        expectState(state, kind, count + 1);
        if (count == 0) return .from_zero;
        return if (count + 1 == max_count) .to_max else .regular;
    } else |err| {
        p.equal("overflow only at max", max_count, count);
        p.equal("overflow error", error.RefCountOverflow, err);
        p.equal("overflow preserves every bit", before, state);
        return .overflow;
    }
}

fn decRefCount() enum { zero, to_zero, positive, from_max } {
    const kind = inUseKind("kind");
    const count = refCount();
    var state = State.initInUse(kind, count);
    const expected = count -| 1;
    p.equal("decrement result", expected, state.decRefCount());
    expectState(state, kind, expected);
    if (count == 0) return .zero;
    if (expected == 0) return .to_zero;
    return if (count == max_count) .from_max else .positive;
}
