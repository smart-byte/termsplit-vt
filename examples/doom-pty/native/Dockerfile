# The native variant of the PTY demo: Doom and wall built for a Linux container.
# Build context: examples/doom-pty. native.sh runs the build and passes the pins
# of examples/doom-linux/sources.env as build arguments:
#
#   docker build -f native/Dockerfile -t doom-pty-native \
#     --build-arg DOOMGENERIC_REPO=... --build-arg DOOMGENERIC_COMMIT=... \
#     --build-arg FREEDOOM_URL=... --build-arg FREEDOOM_ZIP_SHA256=... \
#     --build-arg FREEDOOM_WAD_SHA256=... examples/doom-pty
#
# The base image is pinned by digest.
FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979

ARG DOOMGENERIC_REPO
ARG DOOMGENERIC_COMMIT
ARG FREEDOOM_URL
ARG FREEDOOM_ZIP_SHA256
ARG FREEDOOM_WAD_SHA256

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl gcc git libc6-dev python3 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /build
RUN git init -q doomgeneric \
    && cd doomgeneric \
    && git remote add origin "$DOOMGENERIC_REPO" \
    && git fetch -q --depth 1 origin "$DOOMGENERIC_COMMIT" \
    && git checkout -q FETCH_HEAD

RUN mkdir -p /game \
    && curl -fsSL -o freedoom.zip \
        "$FREEDOOM_URL" \
    && echo "$FREEDOOM_ZIP_SHA256  freedoom.zip" | sha256sum -c - \
    && python3 -I -c 'import sys, zipfile; open(sys.argv[2], "wb").write(zipfile.ZipFile(sys.argv[1]).read("freedoom-0.13.0/freedoom1.wad"))' \
        freedoom.zip /game/freedoom1.wad \
    && echo "$FREEDOOM_WAD_SHA256  /game/freedoom1.wad" | sha256sum -c -

COPY . /pty

# The engine without doomgeneric's platform adapters (X11 and the like).
RUN sources=$(sed -n 's/^SRC_DOOM = //p' doomgeneric/doomgeneric/Makefile | tr -d '\r' | tr -s ' \t' '\n' \
        | sed '/^doomgeneric_.*\.o$/d; /\.o$/!d; s|\.o$|.c|' | sed 's|^|/build/doomgeneric/doomgeneric/|') \
    && gcc -O2 -std=gnu99 -D_DEFAULT_SOURCE -DDOOMGENERIC_RESX=320 -DDOOMGENERIC_RESY=200 -Wno-everything \
        -I /build/doomgeneric/doomgeneric -I /pty $sources /pty/doom.c -o /usr/local/bin/doom

RUN gcc -std=gnu11 -O2 -Wall -Wextra -I /pty -o /usr/local/bin/wall /pty/wall.c -lpthread

WORKDIR /
