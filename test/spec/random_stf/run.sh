#!/usr/bin/env bash
# Builds Lodestar's side and starts run.py with the pyspec release that the spec tests use. Needs zig and uv.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
version=$(grep -A2 '\.spec_test_version = ' "$root/build.zig.zon" | grep '\.default' | sed 's/.*"v\(.*\)".*/\1/')
(cd "$root" && zig build build-exe:random_stf_server -Dpreset=minimal)
exec uv run --no-project --python 3.12 --with "eth-consensus-specs[test]==$version" "$here/run.py" "$@"
