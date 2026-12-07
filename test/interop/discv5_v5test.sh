#!/usr/bin/env bash
# Runs go-ethereum's discv5 conformance suite (`devp2p discv5 test`) against discv5_interop_node
# and compares every verdict with discv5_v5test_expected.tsv.
#
# Each case gets a fresh node. All cases send from one IP and so share the node's per-source
# WHOAREYOU quota, which makes verdicts in a single suite run depend on the cases before them.
#
# Usage: discv5_v5test.sh <devp2p> <discv5_interop_node> <output-dir> [discv5tests.go]
# Needs two local IPv4 addresses, 127.0.0.1 and 127.0.0.2 by default. Linux has both.
set -euo pipefail

if [ "$#" -lt 3 ] || [ "$#" -gt 4 ]; then
  echo "usage: $0 <devp2p> <discv5_interop_node> <output-dir> [discv5tests.go]" >&2
  exit 2
fi
devp2p=$1
node=$2
out=$3
suite_source=${4:-}
expected=${V5TEST_EXPECTED:-$(dirname "$0")/discv5_v5test_expected.tsv}
expected_name=$(basename "$expected")
node_ip=${V5TEST_NODE_IP:-127.0.0.1}
listen1=${V5TEST_LISTEN1:-127.0.0.1}
listen2=${V5TEST_LISTEN2:-127.0.0.2}

mkdir -p "$out"
node_pid=
stop_node() {
  if [ -n "$node_pid" ]; then
    kill "$node_pid" 2>/dev/null || true
    wait "$node_pid" 2>/dev/null || true
    node_pid=
  fi
}
trap stop_node EXIT

problems=0
problem() {
  echo "PROBLEM  $*"
  problems=$((problems + 1))
}

if [ -n "$suite_source" ]; then
  # The list must name every case of the pinned suite, so a new case cannot go unjudged.
  listed=$(grep -v '^#' "$expected" | cut -f1 | sort)
  defined=$(sed -n 's/.*{Name: "\([A-Za-z0-9]*\)", Fn: .*/\1/p' "$suite_source" | sort)
  if [ "$listed" != "$defined" ]; then
    problem "case list differs from $suite_source"
    diff <(echo "$listed") <(echo "$defined") || true
  fi
fi

while IFS=$'\t' read -r -u 3 name verdict pattern reason; do
  case "$name" in '' | '#'*) continue ;; esac
  "$node" "$node_ip" 0 >"$out/$name.enr" 2>"$out/$name.node.log" &
  node_pid=$!
  for _ in $(seq 1 50); do
    [ -s "$out/$name.enr" ] && break
    sleep 0.1
  done
  enr=$(head -n 1 "$out/$name.enr")
  if [ -z "$enr" ]; then
    problem "$name: node printed no ENR"
    stop_node
    continue
  fi

  "$devp2p" discv5 test --listen1 "$listen1" --listen2 "$listen2" --run "^$name\$" "$enr" >"$out/$name.txt" 2>&1 || true
  if ! kill -0 "$node_pid" 2>/dev/null; then
    problem "$name: node exited during the case, see $out/$name.node.log"
  fi
  stop_node

  if grep -q "^-- OK $name " "$out/$name.txt"; then
    actual=pass
  elif grep -q "^-- FAIL $name " "$out/$name.txt"; then
    actual=fail
  else
    problem "$name: case did not run, see $out/$name.txt"
    continue
  fi

  case "$verdict:$actual" in
    pass:pass) echo "PASS     $name" ;;
    pass:fail) problem "$name: failed, expected to pass" ;;
    fail:pass) problem "$name: passed, remove it from $expected_name" ;;
    fail:fail)
      if grep -Eq -- "$pattern" "$out/$name.txt"; then
        echo "XFAIL    $name ($reason)"
      else
        problem "$name: failed differently, expected /$pattern/"
      fi
      ;;
    either:pass) echo "PASS     $name (either verdict accepted: $reason)" ;;
    either:fail)
      if grep -Eq -- "$pattern" "$out/$name.txt"; then
        echo "XFAIL    $name ($reason)"
      else
        problem "$name: failed differently, expected /$pattern/"
      fi
      ;;
    *) problem "$name: unknown expected verdict '$verdict'" ;;
  esac
done 3<"$expected"

if [ "$problems" -ne 0 ]; then
  echo "$problems problem(s)"
  exit 1
fi
echo "all verdicts as expected"
