# Toolchain for the Linux/WebAssembly build of the Doom page. The base image is
# pinned by digest. Its Debian packages come from the image's own sources when
# the image is built; the package list is written into the image (see below)
# and copied to the build output, so a result can be tied to the exact packages.
#
#   docker build --platform linux/arm64 -t doom-linux-build examples/doom-linux
#
# build.sh runs it with the same platform; other platforms were not tried.
FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        bc \
        binutils \
        bison \
        bzip2 \
        ca-certificates \
        clang-19 \
        cpio \
        curl \
        flex \
        gcc \
        git \
        libc6-dev \
        libclang-rt-19-dev-wasm32 \
        libelf-dev \
        libssl-dev \
        lld-19 \
        llvm-19 \
        make \
        perl \
        python3 \
        rsync \
        xz-utils \
    && rm -rf /var/lib/apt/lists/*

# Binaryen runs Asyncify on the user programs, which fork() needs. Its
# release archives are pinned by SHA-256 for both host architectures.
ARG BINARYEN_VERSION=133
ARG BINARYEN_SHA256_x86_64=2dc9c7813f5375db93d96ead4b78222fcc3e2677bbb832297af4797782a37489
ARG BINARYEN_SHA256_aarch64=89c07ea56faf38d0fbecf36ca8ec0721756716185f265b568e133d427f299bf8
RUN arch="$(uname -m)" \
    && eval "sum=\$BINARYEN_SHA256_$arch" \
    && curl_archive=/tmp/binaryen.tar.gz \
    && curl -fsSL -o "$curl_archive" \
        "https://github.com/WebAssembly/binaryen/releases/download/version_${BINARYEN_VERSION}/binaryen-version_${BINARYEN_VERSION}-${arch}-linux.tar.gz" \
    && echo "$sum  $curl_archive" | sha256sum -c - \
    && tar -xzf "$curl_archive" -C /opt \
    && ln -s "/opt/binaryen-version_${BINARYEN_VERSION}/bin/wasm-opt" /usr/local/bin/wasm-opt \
    && rm "$curl_archive" \
    && rm -rf /var/lib/apt/lists/*

# The compiler driver used for user space (see toolchain/wasm-cc).
COPY toolchain/wasm-cc /usr/local/bin/wasm-cc
RUN chmod 755 /usr/local/bin/wasm-cc

# Records the exact tool versions in the build log.
RUN printf '%s\n' '#!/bin/sh' 'set -e' \
        '. /etc/os-release; echo "os:       $PRETTY_NAME"' \
        'echo "clang:    $(clang-19 --version | head -1)"' \
        'echo "wasm-ld:  $(wasm-ld-19 --version)"' \
        'echo "llvm-ar:  $(llvm-ar-19 --version | sed -n 2p | xargs)"' \
        'echo "binaryen: $(wasm-opt --version)"' \
        'echo "make:     $(make --version | head -1)"' \
        'echo "gcc:      $(gcc --version | head -1)"' \
        'echo "python3:  $(python3 --version)"' \
        > /usr/local/bin/toolchain-versions \
    && chmod 755 /usr/local/bin/toolchain-versions

WORKDIR /work

RUN dpkg-query -W -f '${Package}=${Version}\n' > /usr/local/share/packages.txt
