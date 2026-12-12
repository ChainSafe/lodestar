#!/usr/bin/env bash

# Downloads the general, minimal and mainnet spec test artifacts of a consensus-specs `tests.yml`
# run and points the TypeScript spec tests at them through `nightly.txt`.
#
# Usage: scripts/download_nightly_spec_tests.sh [latest|YYYY-MM-DD] [owner/repo] [branch]
#
# Needs `gh`, logged in or with GH_TOKEN set.

set -euo pipefail

date_arg="${1:-latest}"
repo="${2:-ethereum/consensus-specs}"
branch="${3:-}"
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"
# Same rule as build.zig and packages/spec-test-util/src/fixtures.ts.
if [[ -n "${LODESTAR_TEST_DATA_DIR:-}" ]]; then
  out_dir="$LODESTAR_TEST_DATA_DIR/spec_tests"
else
  out_dir="test/spec/spec_tests"
fi

# The Zig downloaders hold this lock while they write to an out_dir that checkouts share.
if [[ -z "${SPEC_TEST_OUT_DIR_LOCKED:-}" ]]; then
  export SPEC_TEST_OUT_DIR_LOCKED=1
  mkdir -p "$out_dir"
  if command -v flock >/dev/null; then exec flock "$out_dir/.lock" "$repo_root/scripts/download_nightly_spec_tests.sh" "$@"; fi
  if command -v lockf >/dev/null; then exec lockf -k "$out_dir/.lock" "$repo_root/scripts/download_nightly_spec_tests.sh" "$@"; fi
fi

if [[ "$date_arg" == latest ]]; then
  day="$(date -u +%F)"
elif [[ "$date_arg" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
  day="$date_arg"
else
  echo "invalid date \"$date_arg\": expected \"latest\" or YYYY-MM-DD" >&2
  exit 1
fi

retry() {
  local attempt
  for attempt in 1 2 3; do
    "$@" && return 0
    echo "attempt $attempt/3 failed: $*" >&2
    sleep 2
  done
  return 1
}

# Without a branch or an explicit date, only scheduled runs qualify so that a pull request's
# successful run on consensus-specs cannot outrank the master nightly. With a date, manual reruns
# on that day count too.
lookup_run() {
  local filter=(-f status=success -f per_page=1 -f "created=$day")
  if [[ -n "$branch" ]]; then
    filter+=(-f "branch=$branch")
  elif [[ "$date_arg" == latest ]]; then
    filter+=(-f event=schedule)
  fi
  local run
  run="$(gh api -X GET "repos/$repo/actions/workflows/tests.yml/runs" "${filter[@]}" \
    --jq '.workflow_runs[0] // empty | [.id, .created_at, .head_sha] | @tsv')"
  # GitHub's run listing can return weeks-old results even with a `created` filter.
  [[ "$(cut -f2 <<<"$run")" == "$day"* ]] && echo "$run"
}

fetch() {
  local name="$1" url="$2" dest="$3"
  local staging="$dest.extracting" archive="$dest.extracting/$name.tar.gz"
  rm -rf "$staging" && mkdir -p "$staging" && gh api "$url" >"$archive" || return 1
  # A run that uploads without `archive: false` wraps the tarball in a zip.
  if ! gzip -t "$archive" 2>/dev/null; then
    mv "$archive" "$staging/artifact.zip" && unzip -q "$staging/artifact.zip" -d "$staging" &&
      rm "$staging/artifact.zip" || return 1
  fi
  tar -xzf "$archive" -C "$staging" && rm "$archive" && mv "$staging" "$dest"
}

if ! run="$(retry lookup_run)"; then
  echo "no successful run created on $day in $repo${branch:+ ($branch)}" >&2
  exit 1
fi
IFS=$'\t' read -r run_id created_at head_sha <<<"$run"
echo "resolved nightly $day to run $run_id (created_at=$created_at, head_sha=$head_sha)"

artifacts="$(gh api "repos/$repo/actions/runs/$run_id/artifacts" \
  --jq '.artifacts[] | select(.expired | not) | [.name, .archive_download_url] | @tsv')"

version="nightly-$run_id"
found=0
for name in general minimal mainnet; do
  url="$(awk -F'\t' -v artifact="$name.tar.gz" '$1 == artifact { print $2; exit }' <<<"$artifacts")"
  if [[ -z "$url" ]]; then
    echo "skipping $name: not found in run $run_id"
    continue
  fi
  found=$((found + 1))
  dest="$out_dir/$version/$name"
  if [[ -d "$dest" ]]; then
    echo "already downloaded $dest"
    continue
  fi
  if ! retry fetch "$name" "$url" "$dest"; then
    rm -rf "$dest.extracting"
    exit 1
  fi
  echo "extracted $dest"
done

if [[ "$found" == 0 ]]; then
  echo "no matching artifacts found in run $run_id" >&2
  exit 1
fi

# In the checkout, not in out_dir, so checkouts sharing out_dir choose independently.
printf '%s' "$version" >test/spec/nightly.txt
echo "consensus spec tests now use $version; run \`zig build run:download_spec_tests\` to return to the pinned release"
