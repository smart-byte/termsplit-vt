#!/bin/bash
# Builds the plan runner against a C library built by capi/c/build.sh.
#
#   build_c.sh LIBRARY_DIR OUT_BINARY
#
# LIBRARY_DIR holds the archives and tsvt.h. The runner and the C side of the library have address and
# undefined behavior sanitizers unless CC_SANITIZE is set to none.
set -euo pipefail
if [ $# -ne 2 ]; then
    echo "usage: build_c.sh LIBRARY_DIR OUT_BINARY" >&2
    exit 2
fi
here=$(cd "$(dirname "$0")" && pwd)
lib=$(cd "$1" && pwd)
san=${CC_SANITIZE-address,undefined}
archive=libtsvt.a
flags=(-std=c11 -g -O1 -Wall -Wextra -Werror -pthread)
if [ "$san" != none ]; then
    archive=libtsvt_check.a
    flags+=(-fsanitize="$san" -fno-sanitize-recover=undefined)
fi
clang "${flags[@]}" -I "$lib" "$here/c/plan_runner.c" "$lib/$archive" -lpthread -o "$2"
echo "built $2"
