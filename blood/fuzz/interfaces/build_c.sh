#!/bin/bash
# Builds the plan runner against a C library built by capi/c/build.sh.
#
#   build_c.sh LIBRARY_DIR OUT_BINARY
#
# LIBRARY_DIR holds libtsvt.a and tsvt.h. The runner is built with address and undefined behavior
# sanitizers unless CC_SANITIZE is set to none.
set -euo pipefail
if [ $# -ne 2 ]; then
    echo "usage: build_c.sh LIBRARY_DIR OUT_BINARY" >&2
    exit 2
fi
here=$(cd "$(dirname "$0")" && pwd)
lib=$(cd "$1" && pwd)
san=${CC_SANITIZE-address,undefined}
flags=(-std=c11 -g -O1 -Wall -Wextra -Werror -pthread)
if [ "$san" != none ]; then flags+=(-fsanitize="$san" -fno-sanitize-recover=undefined); fi
clang "${flags[@]}" -I "$lib" "$here/c/plan_runner.c" "$lib/libtsvt.a" -lpthread -o "$2"
echo "built $2"
