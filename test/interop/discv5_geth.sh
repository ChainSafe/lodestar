#!/usr/bin/env bash
# Runs discv5_interop_node next to go-ethereum discv5 nodes and checks both directions:
# the node pings a geth bootnode and looks up the two geth nodes behind it, and geth pings,
# resolves and crawls the node.
#
# Usage: discv5_geth.sh <devp2p> <discv5_interop_node> <output-dir>
# Everything stays on 127.0.0.1. Every devp2p command gets an explicit --bootnodes, because
# without one it bootstraps from the public mainnet list.
set -euo pipefail

if [ "$#" -ne 3 ]; then
  echo "usage: $0 <devp2p> <discv5_interop_node> <output-dir>" >&2
  exit 2
fi
devp2p=$1
node=$2
out=$3
mkdir -p "$out"

# Throwaway keys whose node IDs put B and C at log distance 256 from A, so a FINDNODE to A
# for almost any target covers their bucket.
key_a=0000000000000000000000000000000000000000000000000000000000000001
key_b=0000000000000000000000000000000000000000000000000000000000000003
key_c=0000000000000000000000000000000000000000000000000000000000000006
id_a=c0a6c424ac7157ae
id_b=75bf18e34f9add02
id_c=43e51637a9b51e7b

pids=()
stop_all() {
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
}
trap stop_all EXIT

problems=0
check() {
  local what=$1
  shift
  if "$@"; then
    echo "PASS     $what"
  else
    echo "PROBLEM  $what"
    problems=$((problems + 1))
  fi
}

wait_for() {
  local seconds=$1 pattern=$2 file=$3
  for _ in $(seq 1 $((seconds * 5))); do
    grep -Eq -- "$pattern" "$file" 2>/dev/null && return 0
    sleep 0.2
  done
  return 1
}

first_line() {
  if ! wait_for 5 . "$1"; then
    echo "nothing printed to $1" >&2
    return 1
  fi
  head -n 1 "$1"
}

geth_listen() {
  local name=$1 key=$2 bootnodes=$3
  "$devp2p" --verbosity 5 discv5 listen --addr 127.0.0.1:0 --nodekey "$key" --bootnodes "$bootnodes" \
    >"$out/$name.enr" 2>"$out/$name.log" &
  pids+=($!)
}

geth_listen geth-a "$key_a" ""
enr_a=$(first_line "$out/geth-a.enr")
geth_listen geth-b "$key_b" "$enr_a"
geth_listen geth-c "$key_c" "$enr_a"
check "geth A marks geth B live" wait_for 30 "Node revalidated .*id=$id_b" "$out/geth-a.log"
check "geth A marks geth C live" wait_for 30 "Node revalidated .*id=$id_c" "$out/geth-a.log"

"$node" 127.0.0.1 0 "$enr_a" >"$out/node.enr" 2>"$out/node.log" &
node_pid=$!
pids+=("$node_pid")
enr=$(first_line "$out/node.enr")
wait_for 5 "listening .*node_id=" "$out/node.log" || true
id=$(sed -n 's/.*listening .*node_id=\([0-9a-f]\{16\}\).*/\1/p' "$out/node.log")
if [ -z "$id" ]; then
  echo "node logged no node_id, see $out/node.log" >&2
  exit 1
fi

check "node PING answered by geth A" wait_for 15 "response .*peer=$id_a kind=pong .*owner=revalidation" "$out/node.log"
check "node lookup finds and queries all three geth nodes" wait_for 60 "lookup_finished .*succeeded=3" "$out/node.log"
check "node FINDNODE answered by geth B" grep -Eq "response .*peer=$id_b kind=nodes .*owner=lookup" "$out/node.log"
check "node FINDNODE answered by geth C" grep -Eq "response .*peer=$id_c kind=nodes .*owner=lookup" "$out/node.log"
check "geth A PING answered by node" wait_for 30 "Node revalidated .*id=$id" "$out/geth-a.log"

"$devp2p" --verbosity 5 discv5 ping --addr 127.0.0.1:0 --bootnodes "" "$enr" >"$out/ping.txt" 2>"$out/ping.log" || true
check "devp2p discv5 ping reports no error" grep -qx "<nil>" "$out/ping.txt"
check "devp2p discv5 ping got PONG from node" grep -Eq "<< PONG/v5 .*id=$id" "$out/ping.log"

"$devp2p" --verbosity 5 discv5 resolve --addr 127.0.0.1:0 --bootnodes "" "$enr" >"$out/resolve.txt" 2>"$out/resolve.log" || true
check "devp2p discv5 resolve prints the node record" grep -qxF "$enr" "$out/resolve.txt"
check "devp2p discv5 resolve got NODES from node" grep -Eq "<< NODES/v5 .*id=$id .*n=1" "$out/resolve.log"

"$devp2p" --verbosity 5 discv5 crawl --addr 127.0.0.1:0 --bootnodes "$enr" --timeout 10s "$out/crawl.json" >"$out/crawl.txt" 2>"$out/crawl.log" || true
for peer in "$id_a" "$id_b" "$id_c"; do
  check "devp2p discv5 crawl learns $peer through node" grep -q "\"$peer" "$out/crawl.json"
done

check "node still running" kill -0 "$node_pid"

if [ "$problems" -ne 0 ]; then
  echo "$problems problem(s)"
  exit 1
fi
echo "all checks passed"
