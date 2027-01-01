#!/usr/bin/env bash
# Print the executable path on stdout. No installation outside the verifier cache.
set -euo pipefail

version=0.2-1794-ge63029a
revision=e63029a45e66768ab53a98509784a5031d3f3530
image=kumikode/owi-ci@sha256:7538a5856fe47e3b8ba7b8253c89fbc8af33b411b2a919d91018666d7f890c40

check() {
  echo "$1  $2" | sha256sum --check --status || { echo "Invalid checksum for $2" >&2; exit 1; }
}

check_binary() {
  case $(sha256sum "$1" | cut -d' ' -f1) in
    a97a2533b784022ca37845b52a2a38bacc2bb8389bd09fd8d69f5ac6e300d876) ;; # asset
    ecb9ac24bd6d4c0f9102d7f1f22aa0ebc313ca04f6786f0d5ce8634cbc9ac2b2) ;; # source
    *) echo "Unexpected Owi binary in $1" >&2; exit 1 ;;
  esac
}

build_source() {
  command -v docker >/dev/null || { echo "Owi asset unavailable. Install Docker or set OWI to a local build." >&2; exit 1; }
  echo "Building Owi $revision with the pinned upstream Docker toolchain" >&2
  curl -fsSL --retry 2 --max-time 120 "https://codeload.github.com/OCamlPro/owi/tar.gz/$revision" -o "$tmp/src.tgz"
  check c2f321aa1d8c7b1e63debe1dcc3198389d115c498ae1d5de15bec763220fa625 "$tmp/src.tgz"
  # Source archives omit .git, so provide Dune the version from git describe.
  docker run --rm -i --network=none --entrypoint sh "$image" -ec '
    mkdir /tmp/owi
    cd /tmp/owi
    tar -xzf - --strip-components=1
    echo "(version $1)" >> dune-project
    dune build -j 4 --profile staticlink @install >&2
    dune install --relocatable --prefix dist/owi --profile staticlink >&2
    cat dist/owi/bin/owi
  ' sh "$version" < "$tmp/src.tgz" > "$tmp/owi"
}

if [[ -n ${OWI:-} ]]; then
  bin=$(command -v -- "$OWI") || { echo "Cannot find OWI=$OWI" >&2; exit 1; }
else
  if [[ $(uname -sm) != 'Linux x86_64' ]]; then
    echo "Set OWI to an Owi $version binary with Z3 on this platform" >&2
    exit 1
  fi
  cache="${OWI_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/lodestar/owi}"
  bin="$cache/$revision"
  if [[ -f $bin ]]; then
    check_binary "$bin"
  else
    mkdir -p "$cache"
    tmp=$(mktemp -d "$cache/.build-XXXXXX")
    trap 'rm -rf "$tmp"' EXIT
    # GitHub never retargets an asset ID, but upstream deletes old assets.
    if curl -fsSL --retry 2 --max-time 120 -H 'Accept: application/octet-stream' \
      https://api.github.com/repos/OCamlPro/owi/releases/assets/893204358 -o "$tmp/owi.tgz"; then
      check 0b0b5e85b4891a74e6b65387bc849b9d29d85982b1a1a9869f4f12c46b443fb2 "$tmp/owi.tgz"
      tar -xOzf "$tmp/owi.tgz" ./bin/owi > "$tmp/owi"
    else
      build_source
    fi
    check_binary "$tmp/owi"
    chmod +x "$tmp/owi"
    mv "$tmp/owi" "$bin"
  fi
fi
if ! actual=$("$bin" --version) || [[ $actual != "owi version $version" ]]; then
  echo "Expected Owi $version at $bin" >&2
  exit 1
fi
echo "$bin"
