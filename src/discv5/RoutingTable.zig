//! Kademlia routing table implementation.
//!
//! Every node keeps a k-bucket for nodes of 'logdistance(self, n) == i'.
//!
//! Each bucket is ordered coldest-to-freshest:
//! 1) unverified contacts (bootnodes, inbound-only, or moved peers),
//! 2) verified peers from oldest to newest.
//!
//! # How nodes are added
//!
//! A newcomer to a full bucket waits on that bucket's replacement list, newest first. Replacements
//! count toward the subnet limits like members, and one seen again keeps its place, so a single
//! public subnet cannot fill the list. Each member keeps a liveness count that revalidation
//! increases on a pass and divides by 3 on a miss. A member whose count reaches zero is evicted,
//! and a random replacement within the incoming limit takes its seat. Replacement admission and
//! the random seat follow geth:
//! https://github.com/ethereum/go-ethereum/blob/0498c4c35bee32d7c3ed87a3d383fbd9845e5f7e/p2p/discover/table.go#L598-L665
//!
//! [spec]: https://github.com/ethereum/devp2p/blob/master/discv5/discv5-theory.md#node-table

const std = @import("std");
const enr = @import("identity/enr.zig");
const types = @import("types.zig");

/// Number of nodes per bucket. Defined by spec: https://github.com/ethereum/devp2p/blob/277ceb399c15df86efb17d51eb58200c26879784/discv5/discv5-theory.md?plain=1#L220
pub const bucket_size: usize = 16;
// The below consts follow geth:
// https://github.com/ethereum/go-ethereum/blob/849a9dfaabc9875c506b10bde7d0c64a3bfa26af/p2p/discover/table.go#L45-L60
pub const bucket_count: usize = 17;
pub const table_capacity: usize = bucket_size * bucket_count;
pub const bucket_subnet_limit: usize = 2;
pub const table_subnet_limit: usize = 10;
// Number of replacement nodes waiting to enter a bucket. Follows geth.
// https://github.com/ethereum/go-ethereum/blob/0498c4c35bee32d7c3ed87a3d383fbd9845e5f7e/p2p/discover/table.go#L47
pub const replacements_max: usize = 10;

local_id: types.NodeId,

nodes: []Node,
num_nodes: [bucket_count]u8,

replacements: []Node,
/// Number of replacement nodes
num_replacements: [bucket_count]u8,
total: u16,

pub const InitError = std.mem.Allocator.Error;

pub const Error = error{
    AddressLimit,
    IncomingLimit,
    InvalidDistance,
    InvalidRemoteRecord,
    SelfNode,
    TooManyDistances,
};

pub const Direction = enum { incoming, outgoing };

/// The revalidation schedule a member is on. New, moved, and missed members are on the fast list.
pub const List = enum { fast, slow };

pub const Node = struct {
    direction: Direction,
    peer: types.Endpoint,
    record: enr.Record,
    last_verified_ms: ?u64,
    liveness_checks: u32 = 0,
    list: List = .fast,
};

pub const PutResult = union(enum) {
    inserted,
    refreshed,
    updated,
    /// The bucket is full, so the contact waits on its replacement list.
    replacement,
};

pub const Iterator = struct {
    table: *const RoutingTable,
    cursor: *usize,
    remaining: usize = table_capacity,

    pub fn next(self: *Iterator) ?*const Node {
        while (self.remaining > 0) {
            self.remaining -= 1;
            const offset = self.cursor.*;
            self.cursor.* = (offset + 1) % table_capacity;
            if (offset % bucket_size >= self.table.num_nodes[offset / bucket_size]) continue;
            return &self.table.nodes[offset];
        }
        return null;
    }
};

const RoutingTable = @This();

pub fn init(
    self: *RoutingTable,
    allocator: std.mem.Allocator,
    local_id: types.NodeId,
) InitError!void {
    const nodes = try allocator.alloc(Node, table_capacity);
    errdefer allocator.free(nodes);
    const replacements = try allocator.alloc(Node, bucket_count * replacements_max);
    self.* = .{
        .local_id = local_id,
        .nodes = nodes,
        .replacements = replacements,
        .num_nodes = @as([bucket_count]u8, @splat(0)),
        .num_replacements = @as([bucket_count]u8, @splat(0)),
        .total = 0,
    };
}

pub fn deinit(self: *RoutingTable, allocator: std.mem.Allocator) void {
    allocator.free(self.replacements);
    allocator.free(self.nodes);
    self.* = undefined;
}

pub fn count(self: *const RoutingTable) usize {
    std.debug.assert(self.total <= table_capacity);
    return self.total;
}

pub fn contains(self: *const RoutingTable, node_id: *const types.NodeId) bool {
    const index = bucketIndex(types.logDistance(&self.local_id, node_id));
    return self.findInBucket(index, node_id) != null;
}

pub fn get(self: *const RoutingTable, node_id: *const types.NodeId) ?Node {
    const index = bucketIndex(types.logDistance(&self.local_id, node_id));
    const position = self.findInBucket(index, node_id) orelse return null;
    return self.bucketnodes(index)[position];
}

/// Visits each slot at most once, starting at and advancing `cursor`.
///
/// The iterator and returned pointers are invalidated if the table is modified.
pub fn iterator(self: *const RoutingTable, cursor: *usize) Iterator {
    std.debug.assert(cursor.* < table_capacity);
    return .{ .table = self, .cursor = cursor };
}

/// Counts a revalidation pass. A member whose endpoint moved since `peer` was pinged stays on
/// the fast list until its new endpoint passes.
pub fn passed(self: *RoutingTable, peer: *const types.Endpoint) void {
    const node = self.find(&peer.node_id) orelse return;
    node.liveness_checks +|= 1;
    node.list = if (node.peer.eql(peer)) .slow else .fast;
}

// https://github.com/ethereum/go-ethereum/blob/0498c4c35bee32d7c3ed87a3d383fbd9845e5f7e/p2p/discover/table_reval.go#L160-L182
/// Counts a revalidation miss and evicts the member once its liveness count reaches zero.
pub fn failed(self: *RoutingTable, node_id: *const types.NodeId, random: std.Random) void {
    const index = bucketIndex(types.logDistance(&self.local_id, node_id));
    const position = self.findInBucket(index, node_id) orelse return;
    const node = &self.bucketnodesMut(index)[position];
    node.liveness_checks /= 3;
    node.list = .fast;
    if (node.liveness_checks == 0) self.evict(index, position, random);
}

/// Adds an operator-supplied contact for lookups. Existing nodes retain their state and record.
/// A contact that has never responded is evicted on its first missed PING, so the host must keep
/// its bootnodes and add them again when the table is empty.
pub fn addKnown(self: *RoutingTable, peer: *const types.Endpoint, record: *const enr.Record) Error!bool {
    try validateNode(&self.local_id, peer, record);
    const index = bucketIndex(types.logDistance(&self.local_id, &peer.node_id));
    if (self.findInBucket(index, &peer.node_id) != null) return false;
    if (self.num_nodes[index] == bucket_size) return false;
    try self.requireAddressCapacity(index, peer.address, &peer.node_id);
    if (self.findReplacement(index, &peer.node_id)) |position| self.removeReplacement(index, position);
    self.insert(index, &makeNode(peer, record, null, .outgoing));
    return true;
}

/// Retains authenticated inbound contact/record updates without claiming a response.
pub fn upsertContact(
    self: *RoutingTable,
    peer: *const types.Endpoint,
    record: *const enr.Record,
) Error!PutResult {
    return self.upsert(peer, record, null);
}

/// Admits or refreshes a matched responder. Selection origin is immutable: probing an
/// incoming contact does not make it an independently selected outgoing contact.
pub fn upsertVerified(
    self: *RoutingTable,
    peer: *const types.Endpoint,
    record: *const enr.Record,
    now_ms: u64,
) Error!PutResult {
    return self.upsert(peer, record, now_ms);
}

// `record` must have a verified signature and `peer` must have authenticated from an address in
// it. An update whose new address has no quota left changes nothing, as in geth:
// https://github.com/ethereum/go-ethereum/blob/0498c4c35bee32d7c3ed87a3d383fbd9845e5f7e/p2p/discover/table.go#L692-L698
fn upsert(
    self: *RoutingTable,
    peer: *const types.Endpoint,
    record: *const enr.Record,
    verified_ms: ?u64,
) Error!PutResult {
    try validateNode(&self.local_id, peer, record);
    const direction: Direction = if (verified_ms == null) .incoming else .outgoing;
    const index = bucketIndex(types.logDistance(&self.local_id, &peer.node_id));
    if (self.findInBucket(index, &peer.node_id)) |position| {
        const node = &self.nodes[bucketOffset(index) + position];
        const responsive = node.last_verified_ms != null;
        const updated = try self.refreshNode(index, node, peer, record, verified_ms != null);
        if (verified_ms) |now_ms| {
            if (node.peer.eql(peer)) self.touch(index, position, now_ms);
        } else if (responsive and node.last_verified_ms == null) {
            self.moveToFront(index, position);
        }
        return if (updated) .updated else .refreshed;
    }
    const waiting = self.findReplacement(index, &peer.node_id);
    if (self.num_nodes[index] == bucket_size) {
        if (waiting) |position| {
            const node = &self.bucketReplacements(index)[position];
            _ = try self.refreshNode(index, node, peer, record, verified_ms != null);
            if (verified_ms) |now_ms| {
                if (node.peer.eql(peer)) node.last_verified_ms = now_ms;
            }
        } else {
            try self.requireAddressCapacity(index, peer.address, &peer.node_id);
            self.pushReplacement(index, &makeNode(peer, record, verified_ms, direction));
        }
        return .replacement;
    }
    try self.requireCapacity(index, peer, direction);
    if (waiting) |position| self.removeReplacement(index, position);
    self.insert(index, &makeNode(peer, record, verified_ms, direction));
    return .inserted;
}

/// Removes a member and seats a random replacement that fits, if any.
fn evict(self: *RoutingTable, index: usize, position: usize, random: std.Random) void {
    self.removeAt(index, position);
    var eligible: usize = 0;
    for (self.bucketReplacements(index)) |*candidate| eligible += @intFromBool(self.fits(index, candidate));
    if (eligible == 0) return;
    var chosen = random.uintLessThan(usize, eligible);
    for (self.bucketReplacements(index), 0..) |*candidate, waiting| {
        if (!self.fits(index, candidate)) continue;
        if (chosen > 0) {
            chosen -= 1;
            continue;
        }
        var seated = candidate.*;
        seated.list = .fast;
        self.removeReplacement(index, waiting);
        self.insert(index, &seated);
        return;
    }
    unreachable;
}

fn fits(self: *const RoutingTable, index: usize, candidate: *const Node) bool {
    self.requireCapacity(index, &candidate.peer, candidate.direction) catch return false;
    return true;
}

fn pushReplacement(self: *RoutingTable, index: usize, node: *const Node) void {
    const offset = index * replacements_max;
    const length = @min(self.num_replacements[index] + 1, replacements_max);
    const list = self.replacements[offset .. offset + length];
    @memmove(list[1..], list[0 .. length - 1]);
    list[0] = node.*;
    self.num_replacements[index] = @intCast(length);
}

fn removeReplacement(self: *RoutingTable, index: usize, position: usize) void {
    const list = self.bucketReplacements(index);
    std.debug.assert(position < list.len);
    @memmove(list[position .. list.len - 1], list[position + 1 ..]);
    self.num_replacements[index] -= 1;
}

fn findReplacement(self: *RoutingTable, index: usize, node_id: *const types.NodeId) ?usize {
    for (self.bucketReplacements(index), 0..) |node, position| {
        if (std.mem.eql(u8, &node.peer.node_id, node_id)) return position;
    }
    return null;
}

fn bucketReplacements(self: *const RoutingTable, index: usize) []Node {
    const offset = index * replacements_max;
    return self.replacements[offset .. offset + self.num_replacements[index]];
}

fn insert(self: *RoutingTable, index: usize, node: *const Node) void {
    const bucket_length: usize = self.num_nodes[index];
    std.debug.assert(bucket_length < bucket_size);
    const offset = bucketOffset(index);
    const insertion = if (node.last_verified_ms == null) 0 else bucket_length;
    const nodes = self.nodes[offset .. offset + bucket_length + 1];
    @memmove(nodes[insertion + 1 ..], nodes[insertion..bucket_length]);
    nodes[insertion] = node.*;
    self.num_nodes[index] += 1;
    self.total += 1;
    std.debug.assert(self.total <= table_capacity);
}

/// Returns responsive records at the requested distances, most recently verified first, with the local
/// record standing in for distance 0. The folded bucket is filtered by exact distance, and every
/// record is filtered by relay scope against `requester`.
pub fn findNodes(
    self: *const RoutingTable,
    local_record: *const enr.Record,
    requester: ?types.Address,
    distances: []const u16,
    out: []enr.Record,
) Error![]enr.Record {
    std.debug.assert(std.mem.eql(u8, &local_record.node_id, &self.local_id));
    if (distances.len > types.distance_count) return error.TooManyDistances;
    var requested = @as([types.distance_count]bool, @splat(false));
    for (distances) |distance| {
        if (distance > types.distance_max) return error.InvalidDistance;
        requested[distance] = true;
    }

    const limit = @min(out.len, types.findnode_result_max);
    var result_length: usize = 0;
    const local_has_address = local_record.ip4 != null or local_record.ip6 != null;
    if (requested[0] and result_length < limit and
        (!local_has_address or recordRelayAllowed(local_record, requester)))
    {
        out[result_length] = local_record.*;
        result_length += 1;
    }
    for (distances) |distance| {
        if (result_length == limit) break;
        if (distance == 0 or !requested[distance]) continue;
        requested[distance] = false;
        const index = bucketIndex(distance);
        const nodes = self.bucketnodes(index);
        var position = nodes.len;
        while (position > 0 and result_length < limit) {
            position -= 1;
            const node = &nodes[position];
            if (node.last_verified_ms == null) continue;
            if (types.logDistance(&self.local_id, &node.peer.node_id) != distance)
                continue;
            if (requester) |source| {
                if (!source.relayAllowed(node.peer.address)) continue;
            }
            out[result_length] = node.record;
            result_length += 1;
        }
    }
    return out[0..result_length];
}

pub fn closest(
    self: *const RoutingTable,
    target: *const types.NodeId,
    out: []Node,
) []Node {
    const bounded = out[0..@min(out.len, bucket_size)];
    var length: usize = 0;
    for (0..bucket_count) |index| {
        for (self.bucketnodes(index)) |node| {
            length = types.insertClosest(Node, nodeNodeId, bounded, length, node, target);
        }
    }
    return bounded[0..length];
}

fn refreshNode(
    self: *RoutingTable,
    bucket_index: usize,
    node: *Node,
    peer: *const types.Endpoint,
    record: *const enr.Record,
    responded: bool,
) Error!bool {
    const updated = record.sequence > node.record.sequence;
    const retained = if (updated) record else &node.record;
    // Signed revisions govern membership; authenticated traffic selects the live endpoint.
    // A request from another listed address says nothing about the verified one, so only a
    // response or a revision that drops it moves a verified node.
    const anchored = !responded and node.last_verified_ms != null and recordHasAddress(retained, node.peer.address);
    if (!anchored and recordHasAddress(retained, peer.address) and !node.peer.address.eql(peer.address)) {
        try self.requireAddressCapacity(bucket_index, peer.address, &peer.node_id);
        node.peer = peer.*;
        // Liveness belongs to the endpoint that answered; a move must earn it again.
        node.last_verified_ms = null;
        node.list = .fast;
    }
    if (updated) node.record = record.*;
    return updated;
}

fn touch(
    self: *RoutingTable,
    bucket_index: usize,
    position: usize,
    now_ms: u64,
) void {
    const nodes = self.bucketnodesMut(bucket_index);
    std.debug.assert(position < nodes.len);
    var node = nodes[position];
    node.last_verified_ms = now_ms;
    @memmove(nodes[position .. nodes.len - 1], nodes[position + 1 ..]);
    nodes[nodes.len - 1] = node;
}

fn moveToFront(self: *RoutingTable, bucket_index: usize, position: usize) void {
    const nodes = self.bucketnodesMut(bucket_index);
    std.debug.assert(position < nodes.len);
    const node = nodes[position];
    @memmove(nodes[1 .. position + 1], nodes[0..position]);
    nodes[0] = node;
}

fn removeAt(self: *RoutingTable, bucket_index: usize, position: usize) void {
    const nodes = self.bucketnodesMut(bucket_index);
    std.debug.assert(position < nodes.len);
    @memmove(nodes[position .. nodes.len - 1], nodes[position + 1 ..]);
    self.num_nodes[bucket_index] -= 1;
    self.total -= 1;
}

fn requireCapacity(
    self: *const RoutingTable,
    bucket_index: usize,
    peer: *const types.Endpoint,
    direction: Direction,
) Error!void {
    if (direction == .incoming) {
        var incoming: usize = 0;
        for (self.bucketnodes(bucket_index)) |node| incoming += @intFromBool(node.direction == .incoming);
        if (incoming >= bucket_size / 2) return error.IncomingLimit;
    }
    try self.requireAddressCapacity(bucket_index, peer.address, &peer.node_id);
}

fn requireAddressCapacity(
    self: *const RoutingTable,
    bucket_index: usize,
    address: types.Address,
    exclude_id: *const types.NodeId,
) Error!void {
    if (address.isLan()) return;
    var bucket_matches: usize = 0;
    var table_matches: usize = 0;
    for (0..bucket_count) |index| {
        for ([_][]const Node{ self.bucketnodes(index), self.bucketReplacements(index) }) |nodes| for (nodes) |node| {
            if (std.mem.eql(u8, &node.peer.node_id, exclude_id)) continue;
            if (!node.peer.address.sameRoutedSubnet(address)) continue;
            table_matches += 1;
            if (index == bucket_index) bucket_matches += 1;
        };
    }
    if (bucket_matches >= bucket_subnet_limit or table_matches >= table_subnet_limit)
        return error.AddressLimit;
}

fn find(self: *RoutingTable, node_id: *const types.NodeId) ?*Node {
    const index = bucketIndex(types.logDistance(&self.local_id, node_id));
    const position = self.findInBucket(index, node_id) orelse return null;
    return &self.bucketnodesMut(index)[position];
}

fn findInBucket(
    self: *const RoutingTable,
    bucket_index: usize,
    node_id: *const types.NodeId,
) ?usize {
    for (self.bucketnodes(bucket_index), 0..) |node, position| {
        if (std.mem.eql(u8, &node.peer.node_id, node_id)) return position;
    }
    return null;
}

fn bucketnodes(self: *const RoutingTable, bucket_index: usize) []const Node {
    const offset = bucketOffset(bucket_index);
    return self.nodes[offset .. offset + self.num_nodes[bucket_index]];
}

fn bucketnodesMut(self: *RoutingTable, bucket_index: usize) []Node {
    const offset = bucketOffset(bucket_index);
    return self.nodes[offset .. offset + self.num_nodes[bucket_index]];
}

fn makeNode(
    peer: *const types.Endpoint,
    record: *const enr.Record,
    now_ms: ?u64,
    direction: Direction,
) Node {
    return .{
        .direction = direction,
        .peer = peer.*,
        .record = record.*,
        .last_verified_ms = now_ms,
        .liveness_checks = @intFromBool(now_ms != null),
    };
}

fn validateNode(
    local_id: *const types.NodeId,
    peer: *const types.Endpoint,
    record: *const enr.Record,
) Error!void {
    if (std.mem.eql(u8, local_id, &peer.node_id)) return error.SelfNode;
    if (!std.mem.eql(u8, &peer.node_id, &record.node_id))
        return error.InvalidRemoteRecord;
    std.debug.assert(record.length <= record.bytes.len);
    if (!recordHasAddress(record, peer.address)) return error.InvalidRemoteRecord;
    if (!peer.address.isUsable()) return error.InvalidRemoteRecord;
}

fn nodeNodeId(node: *const Node) *const types.NodeId {
    return &node.peer.node_id;
}

fn recordHasAddress(record: *const enr.Record, address: types.Address) bool {
    return switch (address) {
        .ip4 => |value| if (record.ip4) |ip|
            record.udp == value.port and std.mem.eql(u8, &ip, &value.octets)
        else
            false,
        .ip6 => |value| if (record.ip6) |ip|
            (record.udp6 orelse record.udp) == value.port and
                std.mem.eql(u8, &ip, &value.octets)
        else
            false,
    };
}

fn recordRelayAllowed(record: *const enr.Record, requester: ?types.Address) bool {
    const source = requester orelse return true;
    for (record.endpoints()) |candidate| if (candidate) |address| {
        if (source.relayAllowed(address)) return true;
    };
    return false;
}

// Bucket 0 folds distances 1 through 240 together and every remaining distance gets its own
// bucket. Random node IDs are almost never that close, so the fold loses nothing in practice.
fn bucketIndex(distance: u16) usize {
    const bucket_min_distance = types.distance_max - bucket_count;
    if (distance <= bucket_min_distance) return 0;
    return @intCast(distance - bucket_min_distance - 1);
}

fn bucketOffset(index: usize) usize {
    std.debug.assert(index < bucket_count);
    return index * bucket_size;
}

comptime {
    std.debug.assert(bucket_count == types.distance_max / 15);
    std.debug.assert(bucket_subnet_limit <= bucket_size);
    std.debug.assert(table_subnet_limit <= table_capacity);
}

test {
    _ = @import("routing_table_test.zig");
}
