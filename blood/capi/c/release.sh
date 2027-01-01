#!/usr/bin/env bash
# Builds the release archives of the C library: one archive per target, each unpacking into a folder
# of its own name. Usage: release.sh OUT_DIR [compile | link TARGET... | pack]
#
# Without a step the script does all of them, on macOS with Docker. The steps can also run on different
# machines that pass WORK on, with its links and modes:
#   compile  on macOS: compiles the engine for every target and builds the macOS libraries. Needs the
#            Blood compiler and its LLVM archiver (BLOOD_LLVM_BIN, as blood documents it).
#   link     with Docker: links and tests the Linux libraries of the TARGETs, such as x86_64-linux-gnu, in
#            containers: glibc in Debian bullseye (glibc 2.31, so they run on any newer glibc) and musl in
#            Alpine 3. The containers pull their images from the public registry.
#   pack     on macOS, for its date, tar and shasum: writes the archives and SHA256SUMS. Needs python3.
#
# Environment:
#   WORK               scratch directory of the builds (default OUT_DIR/work); the containers mount
#                      it and the package, so both must be on a volume that Docker shares
#   KEEP_WORK          set to 1 to keep WORK after a run without a step
#   SOURCE_DATE_EPOCH  modification time of every file in an archive (default 1767225600)
#   MACOSX_DEPLOYMENT_TARGET  as for build.sh
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PACKAGE_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"
REPO_DIR="$(cd -- "$PACKAGE_DIR/.." && pwd)"
step="${2:-all}"
case "$#:$step" in
    1:all | 2:compile | 2:pack | [3-9]:link) ;;
    *) echo "usage: release.sh OUT_DIR [compile | link TARGET... | pack]" >&2; exit 2 ;;
esac
OUT_DIR="$(mkdir -p "$1" && cd -- "$1" && pwd)"
WORK="${WORK:-$OUT_DIR/work}"
mkdir -p "$WORK"
WORK="$(cd -- "$WORK" && pwd)"
EPOCH="${SOURCE_DATE_EPOCH:-1767225600}"

HEADER="$SCRIPT_DIR/tsvt.h"
VERSION="$(sed -n 's/^#define TSVT_VERSION_MAJOR \([0-9]*\).*/\1/p' "$HEADER").$(sed -n 's/^#define TSVT_VERSION_MINOR \([0-9]*\).*/\1/p' "$HEADER").$(sed -n 's/^#define TSVT_VERSION_PATCH \([0-9]*\).*/\1/p' "$HEADER")"

LINUX_TARGETS=(x86_64-linux-gnu aarch64-linux-gnu x86_64-linux-musl aarch64-linux-musl)

# The bullseye image's security mirror has moved on, so the packages come from a dated snapshot.
# Each platform has a digest of its own: Docker's classic image store cannot hold two platforms of one digest.
GNU_X86_64=debian:bullseye-slim@sha256:70509c95d1857a3704c0a5d92ee2e0adac95f612a9386889d70760bfd7c1ebba
GNU_AARCH64=debian:bullseye-slim@sha256:29e60bc6b8355ce47307cecadb843f25c9a1ee332ed8458039cc435262677bdc
MUSL_X86_64=alpine:3@sha256:4982316723c1242097cdb63f1362899011d8f95168da8a619a774453b7d9e1c1
MUSL_AARCH64=alpine:3@sha256:b5ac4df5e99669dffdfe70f57cf3002dc86c84de66424814811c8c035428ed4a
GNU_PACKAGES='printf "%s\n" "deb http://snapshot.debian.org/archive/debian/20260824T000000Z bullseye main" "deb http://snapshot.debian.org/archive/debian-security/20260824T000000Z bullseye-security main" "deb http://snapshot.debian.org/archive/debian/20260824T000000Z bullseye-updates main" > /etc/apt/sources.list && rm -f /etc/apt/sources.list.d/* && printf "Acquire::Check-Valid-Until \"false\";\n" > /etc/apt/apt.conf.d/99snapshot && apt-get update -qq >/dev/null && apt-get install -y -qq gcc libc6-dev cmake pkg-config >/dev/null'
MUSL_PACKAGES="apk add --no-cache bash binutils libgcc make clang compiler-rt lld cmake pkgconf musl-dev >/dev/null && ln -sf /usr/lib/libgcc_s.so.1 /usr/lib/libgcc_s.so && ln -sf /usr/bin/ld.lld /usr/bin/ld"

compile_linux() { # TARGET
    local dir="$WORK/$1"
    mkdir -p "$dir"
    (cd "$PACKAGE_DIR" && blood build --target "${1/-linux-/-unknown-linux-}" --emit staticlib --lto full \
        --emit-header "$dir/blood_gen.h" -o "$dir/libtsvt_blood.a") > "$dir/blood.log" 2>&1 \
        || { tail -n 20 "$dir/blood.log" >&2; return 1; }
}

link_linux() { # TARGET
    local dir="$WORK/$1" image platform packages cc
    case "$1" in
        x86_64-linux-gnu) image=$GNU_X86_64 platform=linux/amd64 packages=$GNU_PACKAGES cc=gcc ;;
        aarch64-linux-gnu) image=$GNU_AARCH64 platform=linux/arm64 packages=$GNU_PACKAGES cc=gcc ;;
        x86_64-linux-musl) image=$MUSL_X86_64 platform=linux/amd64 packages=$MUSL_PACKAGES cc=clang ;;
        aarch64-linux-musl) image=$MUSL_AARCH64 platform=linux/arm64 packages=$MUSL_PACKAGES cc=clang ;;
        *) echo "no Linux target: $1" >&2; return 2 ;;
    esac
    docker run --rm --platform "$platform" --cap-add SYS_PTRACE \
        -v "$PACKAGE_DIR:$PACKAGE_DIR" -v "$WORK:$WORK" "$image" sh -c \
        "$packages && cd '$PACKAGE_DIR' && TSVT_PREBUILT_BLOOD='$dir/libtsvt_blood.a' CC=$cc bash c/build.sh '$dir/out'" \
        > "$dir/container.log" 2>&1 || { tail -n 20 "$dir/container.log" >&2; return 1; }
}

build_macos() {
    export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-14.4}"
    local dir="$WORK/aarch64-macos"
    mkdir -p "$dir"
    (cd "$PACKAGE_DIR" && blood build --emit staticlib --lto full --emit-header "$dir/blood_gen.h" \
        -o "$dir/libtsvt_blood.a") > "$dir/blood.log" 2>&1 || { tail -n 20 "$dir/blood.log" >&2; return 1; }
    TSVT_PREBUILT_BLOOD="$dir/libtsvt_blood.a" bash "$SCRIPT_DIR/build.sh" "$dir/out" > "$dir/build.log" 2>&1 \
        || { tail -n 20 "$dir/build.log" >&2; return 1; }
}

# Packs the outputs of one build into an archive: the static and shared libraries with their links,
# the header, a relocatable pkg-config file, the first example, the notices and the licenses.
pack() { # SUFFIX
    local suffix=$1
    local base="tsvt-$VERSION-$suffix"
    local dir="$WORK/$suffix"
    local out="$dir/out"
    local stage="$WORK/stage/$base"
    rm -rf "$stage"
    mkdir -p "$stage/include" "$stage/lib/pkgconfig" "$stage/examples"
    cp "$HEADER" "$stage/include/tsvt.h"
    cp "$out/libtsvt.a" "$stage/lib/libtsvt.a"
    python3 "$SCRIPT_DIR/normalize-ar.py" "$stage/lib/libtsvt.a"
    for f in "$out"/libtsvt.so* "$out"/libtsvt.*dylib; do
        [ -e "$f" ] || [ -L "$f" ] || continue
        cp -P "$f" "$stage/lib/"
    done
    local note=""
    if [ "$suffix" = aarch64-macos ]; then
        note="
The library needs macOS 14.4 or newer. A browser marks the archive as downloaded, and macOS then holds back a
program that loads the shared library. \`xattr -dr com.apple.quarantine .\` in this folder removes the mark.
"
    fi
    local libs
    libs="$(sed -n 's/^Libs.private: //p' "$out/tsvt.pc")"
    cat > "$stage/lib/pkgconfig/tsvt.pc" <<PC
prefix=\${pcfiledir}/../..
includedir=\${prefix}/include
libdir=\${prefix}/lib

Name: tsvt
Description: Terminal engine: the C interface of the tsvt terminal
Version: $VERSION
Cflags: -I\${includedir}
Libs: -L\${libdir} -ltsvt
Libs.private: $libs
PC
    cp "$PACKAGE_DIR/c/examples/first_steps.c" "$stage/examples/first_steps.c"
    cp "$REPO_DIR/LICENSE" "$stage/LICENSE"
    cp "$REPO_DIR/THIRD_PARTY_NOTICES.md" "$stage/THIRD_PARTY_NOTICES.md"
    cp -R "$REPO_DIR/licenses" "$stage/licenses"
    cat > "$stage/README.md" <<README
# tsvt $VERSION for $suffix

A terminal engine as a C library. \`include/tsvt.h\` is the interface; \`lib/\` has the libraries.

Static: \`cc examples/first_steps.c -Iinclude lib/libtsvt.a -lpthread -ldl -lm -o first_steps\`.
Shared: \`cc examples/first_steps.c -Iinclude -Llib -ltsvt -Wl,-rpath,"\$PWD/lib" -lpthread -o first_steps\`.
pkg-config: \`cc examples/first_steps.c \$(PKG_CONFIG_PATH=lib/pkgconfig pkg-config --cflags --libs tsvt) -Wl,-rpath,"\$PWD/lib" -o first_steps\`.
Run \`./first_steps\`; it prints the screen of a terminal that it was fed with styled text.
Every function is documented in \`include/tsvt.h\`.
$note
Licenses: \`LICENSE\` and \`THIRD_PARTY_NOTICES.md\`, with the license texts in \`licenses/\`.
README
    find "$stage" -exec touch -h -t "$STAMP" {} +
    (cd "$WORK/stage" && find "$base" | LC_ALL=C sort > "$WORK/list-$base.txt" && \
        COPYFILE_DISABLE=1 tar --format ustar --no-recursion --no-xattrs --no-acls \
            --uid 0 --gid 0 --uname "" --gname "" -cf - -T "$WORK/list-$base.txt") \
        | gzip -n -9 > "$OUT_DIR/$base.tar.gz"
    echo "$base.tar.gz"
}

if [ "$step" = all ] || [ "$step" = compile ]; then
    for target in "${LINUX_TARGETS[@]}"; do compile_linux "$target"; done
    build_macos
fi
if [ "$step" = link ]; then LINUX_TARGETS=("${@:3}"); fi
if [ "$step" = all ] || [ "$step" = link ]; then
    for target in "${LINUX_TARGETS[@]}"; do link_linux "$target"; done
fi
if [ "$step" = all ] || [ "$step" = pack ]; then
    STAMP="$(date -u -r "$EPOCH" +%Y%m%d%H%M.%S)"
    for target in aarch64-macos "${LINUX_TARGETS[@]}"; do pack "$target"; done
    (cd "$OUT_DIR" && shasum -a 256 tsvt-"$VERSION"-*.tar.gz > SHA256SUMS)
    ls -l "$OUT_DIR"
fi
if [ "$step" = all ] && [ "${KEEP_WORK:-0}" != 1 ]; then
    rm -rf "$WORK"
fi
