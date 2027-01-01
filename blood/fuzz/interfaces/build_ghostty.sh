#!/bin/bash
# Builds the libghostty-vt that TermSplit VT is compared with.
#
#   build_ghostty.sh SOURCE_DIR PREFIX_DIR
#
# SOURCE_DIR is created, or reused when it is a clean checkout. ZIG is the path of Zig when it is not on
# the PATH; the version must be the one below.
set -euo pipefail
REVISION=44d45fd828674ec65077366c9aa725a7e4741c71
ZIG_VERSION=0.17.0
if [ $# -ne 2 ]; then
    echo "usage: build_ghostty.sh SOURCE_DIR PREFIX_DIR" >&2
    exit 2
fi
zig=${ZIG:-zig}
mkdir -p "$1" "$2"
source=$(cd "$1" && pwd)
prefix=$(cd "$2" && pwd)
if [ "$("$zig" version)" != "$ZIG_VERSION" ]; then
    echo "Zig $ZIG_VERSION is needed, found $("$zig" version)" >&2
    exit 2
fi
[ -d "$source/.git" ] || git -C "$source" init -q
git -C "$source" fetch -q --depth 1 https://github.com/ghostty-org/ghostty "$REVISION"
git -C "$source" checkout -q --detach "$REVISION"
if [ -n "$(git -C "$source" status --porcelain)" ]; then
    echo "$source has changes of its own" >&2
    exit 2
fi
cd "$source"
"$zig" build -Demit-lib-vt=true -Demit-xcframework=false -Doptimize=ReleaseSafe -Dcpu=baseline --prefix "$prefix"
echo "built $prefix"
