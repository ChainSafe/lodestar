#!/usr/bin/env bash
# Runs discv5_interop_node against sigp/discv5 nodes (test/interop/sigp) in both directions.
#
# Usage: discv5_sigp.sh <discv5_sigp_node> <discv5_interop_node> <output-dir> [scenario...]
# Scenarios: responder refresh swarm restart dual. Default: all, each with fresh nodes.
# DISCV5_SIGP_FLAGS=--lighthouse runs the sigp nodes with Lighthouse's discovery settings.
#
# Linux only: every node gets its own loopback /24, because the Zig node rate-limits WHOAREYOU
# challenges per source IP and limits routing-table entries per /24, and sigp's ip_limit is per
# /24. `dual` also needs ::1.
# Nothing here sleeps for an outcome. Every wait is for a log line or a command answer, with a
# limit far above the time the step needs, so a slow machine changes the duration, not a verdict.
set -euo pipefail

if [ "$#" -lt 3 ]; then
  echo "usage: $0 <discv5_sigp_node> <discv5_interop_node> <output-dir> [scenario...]" >&2
  exit 2
fi
sigp=$1
zig=$2
out=$3
shift 3
for binary in "$sigp" "$zig"; do
  if [ ! -x "$binary" ]; then
    echo "not executable: $binary" >&2
    exit 2
  fi
done
if [ "$#" -eq 0 ]; then set -- responder refresh swarm restart dual; fi

# Throwaway keys. Node IDs relative to the Zig node's: key_a at log distance 255, key_l at 253,
# all others at 256. Regenerate with `discv5_sigp_node grind <zig-node-id> <distance> <count>`.
zig_key=00000000000000000000000000000000000000000000000000000000000000a1
zig_port=39000
key_a=0000000000000000000000000000000000000000000000000000000000000001
key_l=0000000000000000000000000000000000000000000000000000000000000015
key_b=0000000000000000000000000000000000000000000000000000000000000021
key_c=000000000000000000000000000000000000000000000000000000000000001e
key_d=000000000000000000000000000000000000000000000000000000000000001f
swarm_keys=(03 06 07 0c 0d 0e 11 12 14 18 19 1a 1b 1c 1d)
wait_limit=90

declare -A pids inputs runs enr_of id_of
dir=
zig_pid=
zig_log=
zig_enr=
zig_id=
zig_runs=0
tag=0
answer=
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

# For a check that fails for a reason on record. It turns red when the check starts passing.
known_failure() {
  local what=$1 reason=$2
  shift 2
  if "$@"; then
    echo "PROBLEM  $what: passed, drop its known_failure"
    problems=$((problems + 1))
  else
    echo "XFAIL    $what ($reason)"
  fi
}

wait_for() {
  local pattern=$1 file=$2
  for _ in $(seq 1 $((wait_limit * 5))); do
    grep -Eq -- "$pattern" "$file" 2>/dev/null && return 0
    sleep 0.2
  done
  return 1
}

# Waits for a started process to log its first line and stops the run if it exits instead.
started() {
  local pid=$1 pattern=$2 file=$3
  for _ in $(seq 1 $((wait_limit * 5))); do
    grep -Eq -- "$pattern" "$file" 2>/dev/null && return 0
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.2
  done
  echo "process did not start, see ${file%.*}.log" >&2
  exit 1
}

stop_all() {
  local name fd
  for name in "${!pids[@]}"; do
    kill "${pids[$name]}" 2>/dev/null || true
    fd=${inputs[$name]}
    exec {fd}>&-
  done
  [ -n "$zig_pid" ] && kill "$zig_pid" 2>/dev/null || true
  wait 2>/dev/null || true
  pids=()
  inputs=()
  runs=()
  zig_pid=
}
trap stop_all EXIT

start_sigp() {
  local process=$1 fd name id enr
  shift
  mkfifo "$dir/$process.in"
  # shellcheck disable=SC2086 # the flags are words
  RUST_LOG=${RUST_LOG:-discv5=debug} "$sigp" run --cl ${DISCV5_SIGP_FLAGS:-} "$@" \
    <"$dir/$process.in" >"$dir/$process.out" 2>"$dir/$process.log" &
  pids[$process]=$!
  exec {fd}>"$dir/$process.in"
  inputs[$process]=$fd
  # Both ends are open now. Without its name the pipe cannot be left behind in the output.
  rm "$dir/$process.in"
  started "${pids[$process]}" '^ready ' "$dir/$process.out"
  while read -r _ name id enr; do
    id_of[$name]=$id
    enr_of[$name]=$enr
  done < <(grep '^enr ' "$dir/$process.out")
}

stop_sigp() {
  local process=$1 fd=${inputs[$1]}
  kill "${pids[$process]}" 2>/dev/null || true
  wait "${pids[$process]}" 2>/dev/null || true
  exec {fd}>&-
  unset "pids[$process]" "inputs[$process]"
  runs[$process]=$((${runs[$process]:-0} + 1))
  mv "$dir/$process.out" "$dir/$process.run${runs[$process]}.out"
  mv "$dir/$process.log" "$dir/$process.run${runs[$process]}.log"
}

# Sends one command and leaves its answer line, without the tag, in $answer.
ask() {
  local process=$1 fd=${inputs[$1]}
  shift
  tag=$((tag + 1))
  echo "q$tag $*" >&"$fd"
  if wait_for "^q$tag " "$dir/$process.out"; then
    answer=$(grep -m 1 "^q$tag " "$dir/$process.out")
    answer=${answer#q"$tag" }
  else
    answer="err no answer"
  fi
}

answered() {
  ask "$@"
  [ "${answer%% *}" = ok ]
}

# For setup steps: a refusal there says nothing about the node under test.
must() {
  if ! answered "$@"; then
    echo "setup step failed: ${*:1:3}: $answer" >&2
    exit 1
  fi
}

start_zig() {
  zig_runs=$((zig_runs + 1))
  zig_log=$dir/zig-$zig_runs.log
  "$zig" "$1" "$zig_port" "$zig_key" "${@:2}" >"$dir/zig-$zig_runs.enr" 2>"$zig_log" &
  zig_pid=$!
  started "$zig_pid" 'listening .*node_id=' "$zig_log"
  zig_enr=$(head -n 1 "$dir/zig-$zig_runs.enr")
  zig_id=$(sed -n 's/.*listening .*node_id=\([0-9a-f]\{64\}\).*/\1/p' "$zig_log")
}

stop_zig() {
  kill "$zig_pid" 2>/dev/null || true
  wait "$zig_pid" 2>/dev/null || true
  zig_pid=
}

# The Zig node logs the first 8 bytes of a peer's node ID.
peer() {
  echo "peer=${id_of[$1]:0:16}"
}

zig_logged() {
  wait_for "$1" "$zig_log"
}

zig_logged_times() {
  local times=$1 pattern=$2
  for _ in $(seq 1 $((wait_limit * 5))); do
    [ "$(grep -Ec -- "$pattern" "$zig_log")" -ge "$times" ] && return 0
    sleep 0.2
  done
  return 1
}

# True when the last answer lists the given word.
answer_has() {
  [[ " $answer " == *" $1 "* ]]
}

table_has() {
  answered "$1" "$2" table && answer_has "$3"
}

# Prints "<records> <packets>" for every completed NODES call the Zig node made to a peer.
nodes_calls() {
  awk -v peer="$(peer "$1") " '
    / response / && index($0, peer) && / kind=nodes / && / owner=lookup/ {
      match($0, /records=[0-9]+/)
      records += substr($0, RSTART + 8, RLENGTH - 8)
      packets += 1
      if (/ terminal=true /) { print records, packets; records = 0; packets = 0 }
    }' "$zig_log"
}

zig_got_nodes() {
  local name=$1 records=$2
  for _ in $(seq 1 $((wait_limit * 5))); do
    nodes_calls "$name" | awk -v records="$records" '$1 == records && $2 > 1 { found = 1 } END { exit !found }' && return 0
    sleep 0.2
  done
  return 1
}

not() {
  ! "$@"
}

# True only when grep ran and matched nothing. It prints what it matched.
absent() {
  local status=0
  grep "$@" || status=$?
  [ "$status" -eq 1 ]
}

# Rejections a late or repeated packet can cause are left out: they follow a protocol timeout.
quiet() {
  local name
  check "node still running" kill -0 "$zig_pid"
  check "node refused no sigp packet, record or handshake" absent -hE \
    " rejected .*reason=(admission_limited|invalid_record|invalid_handshake|invalid_response|malformed_packet|malformed_message|oversized_datagram)" \
    "$dir"/zig-*.log
  check "no sigp node banned a peer" absent -lE "Blacklisting|Banning|banned" "$dir"/*.log
  check "no sigp node changed its ENR socket or refused the node's record" absent -hE "socket_updated|unverifiable_enr" "$dir"/*.out
  for name in "${!pids[@]}"; do
    check "sigp process $name still running" kill -0 "${pids[$name]}"
  done
}

scenario_responder() {
  start_zig 127.0.0.1
  start_sigp probes "c,$key_c,127.0.1.1:39001" "d,$key_d,127.0.2.1:39002"

  ask probes c ping "$zig_enr"
  check "sigp PING answered, PONG names the sigp socket" [ "$answer" = "ok enr_seq=1 recipient=127.0.1.1:39001" ]
  ask probes c findnode "$zig_enr" 0
  check "sigp FINDNODE [0] returns the node's record" [ "$answer" = "ok n=1 $zig_enr" ]
  ask probes c talk "$zig_enr" eth2 0102
  check "sigp TALKREQ answered with an empty TALKRESP" [ "$answer" = "ok response=" ]
  check "sigp table has the node as connected, outgoing" table_has probes c "$zig_id:Connected:Outgoing:seq=1"
  check "node PING answered by sigp, which verifies the contact" zig_logged "response .*$(peer c) kind=pong .*owner=revalidation"

  ask probes d findnode "$zig_enr" 256
  check "node relays the consensus-layer record unchanged" [ "$answer" = "ok n=1 ${enr_of[c]}" ]

  ask probes c set attnets ff00000000000000
  local updated=${answer#ok seq=2 }
  check "sigp record sequence is now 2" [ "$updated" != "$answer" ]
  check "sigp PING with the new sequence answered" answered probes c ping "$zig_enr"
  check "node refetches the record after its next PONG" zig_logged "response .*$(peer c) kind=nodes records=1 .*owner=revalidation"
  ask probes d findnode "$zig_enr" 256
  check "node relays the updated record unchanged" answer_has "$updated"
  check "node no longer relays the old record" not answer_has "${enr_of[c]}"
  quiet
}

# The responder scenario raises the sequence while the sigp node is already a member. Here the
# sequence is raised before the node starts, so the first PONG it gets already carries it.
scenario_refresh() {
  local updated
  start_sigp probes "c,$key_c,127.0.1.1:39001" "d,$key_d,127.0.2.1:39002"
  ask probes c set attnets ff00000000000000
  updated=${answer#ok seq=2 }
  check "sigp record sequence is 2 before the node starts" [ "$updated" != "$answer" ]
  start_zig 127.0.0.1 "${enr_of[c]}"

  check "node PING answered by sigp with the newer sequence" zig_logged "response .*$(peer c) kind=pong .*owner=revalidation"
  check "node refetches the record after the PONG" zig_logged "response .*$(peer c) kind=nodes records=1 .*owner=revalidation"
  ask probes d findnode "$zig_enr" 256
  check "node relays the updated record unchanged" answer_has "$updated"
  check "node no longer relays the bootnode record it started with" not answer_has "${enr_of[c]}"
  quiet
}

scenario_swarm() {
  local specs=() index target discovered expected
  for index in "${!swarm_keys[@]}"; do
    specs+=("s$index,00000000000000000000000000000000000000000000000000000000000000${swarm_keys[$index]},127.0.$((100 + index)).1:$((39100 + index))")
  done
  start_sigp swarm "${specs[@]}"
  start_sigp boot "a,$key_a,127.0.10.1:39010"
  for index in "${!swarm_keys[@]}"; do
    must boot a add "${enr_of[s$index]}"
  done
  start_zig 127.0.0.1 "${enr_of[a]}"

  check "node PING answered by the sigp bootnode" zig_logged "response .*$(peer a) kind=pong .*owner=revalidation"
  check "node accepts 15 records from the bootnode over several NODES packets" zig_got_nodes a 15
  for index in "${!swarm_keys[@]}"; do
    check "node FINDNODE answered by s$index" zig_logged "response .*$(peer "s$index") kind=nodes .*owner=lookup"
  done
  check "bootnode table has the node as connected, incoming" table_has boot a "$zig_id:Connected:Incoming:seq=1"
  for index in "${!swarm_keys[@]}"; do
    check "s$index table has the node as connected, incoming" table_has swarm "s$index" "$zig_id:Connected:Incoming:seq=1"
  done

  # A lookup target at distance 256 from the node makes sigp ask it for distances 256, 255, 254.
  target=$(printf '%02x' $((0x${zig_id:0:2} ^ 0x80)))${zig_id:2}
  start_sigp lookup "l,$key_l,127.0.20.1:39020"
  must lookup l add "$zig_enr"
  check "sigp lookup seeded only with the node completes" answered lookup l lookup "$target"
  check "sigp received 16 records from the node over several NODES packets" \
    grep -Eq "Received a nodes response len=16 total=([2-9]|1[0-6]) from=.*127\.0\.0\.1:$zig_port" "$dir/lookup.log"
  # Until its first session with another node, everything sigp discovered came from the node.
  discovered=$(awk -v zig="$zig_id" '
    $1 == "event" && $3 == "session" && $4 != zig { exit }
    $1 == "event" && $3 == "discovered" { print $5 }' "$dir/lookup.out" | sort)
  expected=$({
    echo "${enr_of[a]}"
    for index in "${!swarm_keys[@]}"; do echo "${enr_of[s$index]}"; done
  } | sort)
  check "the 16 records the node relayed are unchanged" [ "$discovered" = "$expected" ]

  ask lookup l findnode "$zig_enr" 256,255,254
  # TODO: make this a plain check once https://github.com/sigp/discv5/issues/322 is fixed and the sigp pin is bumped.
  known_failure "sigp find_node_designated_peer returns all 16 records" \
    "sigp answers its caller after the first NODES packet, service.rs:740" [ "${answer%% enr:*}" = "ok n=16" ]
  quiet
}

scenario_restart() {
  local spec="b,$key_b,127.0.3.1:39003"

  # Without a bootnode the node does not run lookups and only slow-revalidates a verified peer (up to
  # 9 s), so each immediate restart-and-ping recovery below starts from sigp.
  start_zig 127.0.0.1
  start_sigp restarted "$spec"
  check "sigp PING answered" answered restarted b ping "$zig_enr"
  check "node verifies the sigp node" zig_logged "response .*$(peer b) kind=pong .*owner=revalidation"
  stop_sigp restarted
  start_sigp restarted "$spec"
  ask restarted b ping "$zig_enr"
  check "restarted sigp PING answered through a new handshake" [ "$answer" = "ok enr_seq=1 recipient=127.0.3.1:39003" ]
  stop_zig
  start_zig 127.0.0.1
  ask restarted b ping "$zig_enr"
  check "sigp PING to the restarted node answered through a new handshake" [ "$answer" = "ok enr_seq=1 recipient=127.0.3.1:39003" ]
  stop_zig

  # With the sigp node as bootnode the node queries it every few seconds, so recovery starts
  # from the node.
  start_zig 127.0.0.1 "${enr_of[b]}"
  check "node lookup answered by sigp" zig_logged "response .*$(peer b) kind=nodes .*owner=lookup"
  stop_sigp restarted
  local answered_before
  answered_before=$(grep -c "response .*$(peer b) kind=nodes .*owner=lookup" "$zig_log")
  start_sigp restarted "$spec"
  check "node lookup answered by the restarted sigp node" \
    zig_logged_times $((answered_before + 1)) "response .*$(peer b) kind=nodes .*owner=lookup"
  check "restarted sigp node challenged the node's old session" grep -q "Sending WHOAREYOU" "$dir/restarted.log"
  stop_zig
  start_zig 127.0.0.1 "${enr_of[b]}"
  check "restarted node PING answered by sigp" zig_logged "response .*$(peer b) kind=pong .*owner=revalidation"
  check "sigp challenged the restarted node instead of using its old session" \
    grep -q "not encrypted with known session keys" "$dir/restarted.log"
  check "restarted node lookup answered by sigp" zig_logged "response .*$(peer b) kind=nodes .*owner=lookup"
  quiet
}

scenario_dual() {
  local unverified_before
  start_sigp probes "e,$key_c,127.0.4.1:39004,[::1]:39104" "f,$key_d,127.0.5.1:39005,[::1]:39105"
  start_sigp ip4 "g,$key_b,127.0.6.1:39006"
  start_zig 127.0.0.1,::1 "${enr_of[e]}"

  check "node PING over IPv4 answered by the dual-stack sigp node" zig_logged "response .*$(peer e) kind=pong .*owner=revalidation"
  check "sigp saw the node at its IPv4 socket" wait_for "^event e session $zig_id 127\.0\.0\.1:$zig_port\$" "$dir/probes.out"
  unverified_before=$(grep -c "routing .* verified=0" "$zig_log")
  ask probes e ping "$zig_enr"
  check "sigp PING over IPv6 answered, PONG names the sigp IPv6 socket" [ "$answer" = "ok enr_seq=1 recipient=[::1]:39104" ]
  ask probes e findnode "$zig_enr" 0
  check "sigp FINDNODE [0] returns the node's dual-stack record" [ "$answer" = "ok n=1 $zig_enr" ]
  # The node logs a routing change before it reads the next datagram, so the answer above
  # means the log already shows what the PING did. Until here the sigp node is its only peer.
  check "node keeps a verified dual-stack peer verified when it calls from its other address family" \
    [ "$(grep -c "routing .* verified=0" "$zig_log")" -eq "$unverified_before" ]
  check "node relays the dual-stack record unchanged to a requester of the family it is stored under" dual_record_relayed
  quiet
}

# Loopback records are relayed only within their own address family, so one IPv6 and one IPv4
# requester ask in turn until the node has verified the sigp node at either endpoint.
dual_record_relayed() {
  for _ in $(seq 1 "$wait_limit"); do
    ask probes f findnode "$zig_enr" 256
    answer_has "${enr_of[e]}" && return 0
    ask ip4 g findnode "$zig_enr" 256
    answer_has "${enr_of[e]}" && return 0
    sleep 1
  done
  return 1
}

for scenario in "$@"; do
  case "$scenario" in
    responder | refresh | swarm | restart | dual) ;;
    *)
      echo "unknown scenario $scenario" >&2
      exit 2
      ;;
  esac
  echo "== $scenario"
  dir=$out/$scenario
  rm -rf "$dir"
  mkdir -p "$dir"
  zig_runs=0
  "scenario_$scenario"
  stop_all
done

if [ "$problems" -ne 0 ]; then
  echo "$problems problem(s)"
  exit 1
fi
echo "all checks as expected"
