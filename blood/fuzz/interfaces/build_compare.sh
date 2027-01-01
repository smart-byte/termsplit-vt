#!/bin/bash
# Builds the comparison with libghostty-vt.
#
#   build_compare.sh LIBRARY_DIR GHOSTTY_PREFIX OUT_BINARY
#
# LIBRARY_DIR holds libtsvt.a and tsvt.h from capi/c/build.sh. GHOSTTY_PREFIX is the folder that
# build_ghostty.sh installed to.
set -euo pipefail
if [ $# -ne 3 ]; then
    echo "usage: build_compare.sh LIBRARY_DIR GHOSTTY_PREFIX OUT_BINARY" >&2
    exit 2
fi
here=$(cd "$(dirname "$0")" && pwd)
lib=$(cd "$1" && pwd)
ghostty=$(cd "$2" && pwd)
clang -std=c11 -g -O2 -Wall -Wextra -Werror -I "$lib" -I "$ghostty/include" "$here/c/compare.c" \
    "$lib/libtsvt.a" "$ghostty/lib/libghostty-vt.a" -lpthread -lm -o "$3"
echo "built $3"
