# Build environment for the Anthropic OSS Scanner (https://github.com/anthropics/oss-scanner).
# The scanner builds this with the repository as context, then analyses the image offline,
# so everything the tests need is fetched here.
FROM node:26-slim

# The scan VM has 8 GiB total. Leave room for native allocations and scanner tools.
ENV DEBIAN_FRONTEND=noninteractive \
    CI=true \
    NODE_OPTIONS="--max-old-space-size=6144 --max-semi-space-size=64"

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates git g++ make python3 python3-setuptools curl xz-utils \
    && rm -rf /var/lib/apt/lists/*

ARG TARGETARCH
ARG ZIG_VERSION=0.17.1
RUN case "${TARGETARCH}" in \
      amd64) ZIG_ARCH=x86_64; ZIG_SHA256=3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a ;; \
      arm64) ZIG_ARCH=aarch64; ZIG_SHA256=a1546d5646eb184437918d6635ca6b762a0e889eac09cef720ee7a1ed3fe7795 ;; \
      *) echo "unsupported TARGETARCH=${TARGETARCH}" >&2; exit 1 ;; \
    esac \
    && curl -fsSL "https://ziglang.org/download/${ZIG_VERSION}/zig-${ZIG_ARCH}-linux-${ZIG_VERSION}.tar.xz" -o /tmp/zig.tar.xz \
    && echo "${ZIG_SHA256}  /tmp/zig.tar.xz" | sha256sum -c - \
    && tar -xJf /tmp/zig.tar.xz -C /opt \
    && ln -s "/opt/zig-${ZIG_ARCH}-linux-${ZIG_VERSION}/zig" /usr/local/bin/zig \
    && rm /tmp/zig.tar.xz \
    && zig version

COPY . /src
WORKDIR /src

RUN npm install -g corepack@0.36.0 && corepack enable && corepack prepare --activate \
    && pnpm install --frozen-lockfile \
    && pnpm build

# `all` includes lazy dependencies, so Zig tests build offline.
RUN zig build --fetch=all \
    && zig build run:download_spec_tests run:download_era_files run:download_ere_fixtures \
    && zig build run:write_spec_tests run:write_ssz_generic_spec_tests run:write_ssz_static_spec_tests run:write_bls_spec_tests

# Our Vitest config allows zero matches. Require this suite to run offline so
# the build catches tests or fixtures excluded by .dockerignore.
RUN --network=none pnpm vitest run --project unit --passWithNoTests=false \
    packages/reqresp/test/unit/encodingStrategies/sszSnappy/decode.test.ts

CMD ["bash"]
