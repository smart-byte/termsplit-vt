#!/usr/bin/env bash
# Checks one release archive the way a user gets it: unpacks it into an empty directory, compiles the
# first example with the static library, with the shared library and through pkg-config (when it is
# installed), runs each program and compares its output with the expected output. Needs a C compiler and tar.
# Usage: release-check.sh ARCHIVE EMPTY_DIR EXPECTED_OUTPUT
# Environment: CC (default cc).
set -euo pipefail

if [ "$#" -ne 3 ]; then
    echo "usage: release-check.sh ARCHIVE EMPTY_DIR EXPECTED_OUTPUT" >&2
    exit 2
fi
ARCHIVE="$(cd -- "$(dirname -- "$1")" && pwd)/$(basename -- "$1")"
WORK="$(mkdir -p "$2" && cd -- "$2" && pwd)"
EXPECTED="$(cd -- "$(dirname -- "$3")" && pwd)/$(basename -- "$3")"
CC="${CC:-cc}"
if [ -n "$(ls -A "$WORK")" ]; then
    echo "$WORK is not empty" >&2
    exit 2
fi
tar -xzf "$ARCHIVE" -C "$WORK"
ROOT="$(cd -- "$WORK"/tsvt-* && pwd)"
cd "$ROOT"

case "$(uname -s)" in
    Darwin) SYSTEM_LIBS=(-lpthread) ;;
    *) SYSTEM_LIBS=(-lpthread -ldl -lm) ;;
esac

check() { # NAME OUTPUT_FILE
    if ! cmp -s "$2" "$EXPECTED"; then
        echo "$1: output differs from the expected output" >&2
        diff "$EXPECTED" "$2" >&2 || true
        exit 1
    fi
    echo "$1: ok"
}

"$CC" -std=c11 -O2 -Wall -Werror -Iinclude examples/first_steps.c lib/libtsvt.a "${SYSTEM_LIBS[@]}" -o first_static
./first_static > static.out
check static static.out

"$CC" -std=c11 -O2 -Wall -Werror -Iinclude examples/first_steps.c -Llib -ltsvt -Wl,-rpath,"$ROOT/lib" "${SYSTEM_LIBS[@]}" -o first_shared
./first_shared > shared.out
check shared shared.out

if command -v pkg-config > /dev/null 2>&1; then
    export PKG_CONFIG_PATH="$ROOT/lib/pkgconfig"
    PKG_FLAGS="$(pkg-config --cflags --libs tsvt)"
    # shellcheck disable=SC2086
    "$CC" -std=c11 -O2 -Wall -Werror examples/first_steps.c $PKG_FLAGS -Wl,-rpath,"$ROOT/lib" -o first_pkgconfig
    ./first_pkgconfig > pkgconfig.out
    check pkgconfig pkgconfig.out
else
    echo "pkgconfig: skipped, pkg-config is not installed here"
fi

if [ "$(uname -s)" != Darwin ] && command -v objdump > /dev/null 2>&1; then
    max="$(objdump -T lib/libtsvt.so.* | grep -o 'GLIBC_[0-9.]*' | sort -uV 2> /dev/null | tail -1 || true)"
    case "$ARCHIVE" in *-linux-gnu.tar.gz)
        [ -n "$max" ] || { echo "objdump finds no glibc symbols in the shared library" >&2; exit 1; } ;;
    esac
    if [ -n "$max" ]; then
        echo "highest glibc symbol version in the shared library: ${max#GLIBC_}"
        [ "$(printf '%s\n' "$max" GLIBC_2.17 | sort -V | tail -1)" = GLIBC_2.17 ] || {
            echo "the library has to run with glibc 2.17" >&2
            exit 1
        }
    fi
fi
