#!/usr/bin/env bash
# Builds the library as a static and a shared library with the header and tsvt.pc, then the C tests,
# the fuzzer and the examples, runs them, and checks that both libraries offer exactly the tsvt_*
# functions of the header.
#
# Usage: build.sh OUT_DIR
#   OUT_DIR  receives every output. The shared library is libtsvt.<major>.dylib on macOS and
#            libtsvt.so.<major> on Linux, with the full version in the file name. The library is built
#            for the machine that runs the script; release.sh builds the other targets in containers.
# Environment:
#   CC                 the C compiler (default clang)
#   FUZZ_ITERATIONS    steps of the fuzzer in the default run (default 20000)
#   TSVT_SANITIZE      sanitizers for the test and the fuzzer (default address,undefined; none for none)
#   TSVT_PREBUILT_BLOOD a Blood staticlib built elsewhere, used instead of running blood. Its
#                      blood_gen.h must sit next to it.
#   MACOSX_DEPLOYMENT_TARGET  the oldest macOS that the library runs on (default 14.4, the oldest
#                      that Blood supports)
# Needs blood unless TSVT_PREBUILT_BLOOD is set; blood needs the LLVM archiver, see README.md.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PACKAGE_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"
if [ "$#" -ne 1 ]; then
    echo "usage: build.sh OUT_DIR" >&2
    exit 2
fi
OUT_DIR="$(mkdir -p "$1" && cd -- "$1" && pwd)"
CC="${CC:-clang}"
FUZZ_ITERATIONS="${FUZZ_ITERATIONS:-20000}"

HEADER="$SCRIPT_DIR/tsvt.h"
MAJOR="$(sed -n 's/^#define TSVT_VERSION_MAJOR \([0-9]*\).*/\1/p' "$HEADER")"
MINOR="$(sed -n 's/^#define TSVT_VERSION_MINOR \([0-9]*\).*/\1/p' "$HEADER")"
PATCH="$(sed -n 's/^#define TSVT_VERSION_PATCH \([0-9]*\).*/\1/p' "$HEADER")"
VERSION="$MAJOR.$MINOR.$PATCH"

case "$(uname -s)" in
    Darwin)
        SHARED_NAME="libtsvt.$MAJOR.dylib"
        SHARED_FULL="libtsvt.$VERSION.dylib"
        SHARED_LINKS=("libtsvt.dylib")
        SHARED_FLAGS=(-dynamiclib -Wl,-install_name,@rpath/$SHARED_NAME
                      -current_version "$VERSION" -compatibility_version "$MAJOR"
                      -Wl,-exported_symbols_list,"$OUT_DIR/exports.list" -Wl,-dead_strip)
        SHARED_NAMES=-g
        NAME_PREFIX=_
        SYSTEM_LIBS=(-lpthread)
        export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-14.4}" ;;
    *)
        SHARED_NAME="libtsvt.so.$MAJOR"
        SHARED_FULL="libtsvt.so.$VERSION"
        SHARED_LINKS=("libtsvt.so")
        SHARED_FLAGS=(-shared -fPIC -Wl,-soname,"$SHARED_NAME" -Wl,--version-script="$OUT_DIR/exports.map"
                      -Wl,--gc-sections -Wl,-z,relro,-z,now -Wl,--strip-debug)
        SHARED_NAMES=-D
        NAME_PREFIX=
        SYSTEM_LIBS=(-lpthread -ldl -lm) ;;
esac

# The Blood staticlib, the header, and the C side that is compiled with CC.
if [ -n "${TSVT_PREBUILT_BLOOD:-}" ]; then
    cp "$TSVT_PREBUILT_BLOOD" "$OUT_DIR/libtsvt_blood.a"
    cp "$(dirname "$TSVT_PREBUILT_BLOOD")/blood_gen.h" "$OUT_DIR/blood_gen.h"
else
    (cd "$PACKAGE_DIR" && blood build --emit staticlib --lto full \
        --emit-header "$OUT_DIR/blood_gen.h" -o "$OUT_DIR/libtsvt_blood.a")
fi
cp "$HEADER" "$OUT_DIR/tsvt.h"

"$CC" -std=c11 -O2 -Wall -Wextra -Werror -fPIC -I "$SCRIPT_DIR" -I "$OUT_DIR" \
    -c "$SCRIPT_DIR/shim.c" -o "$OUT_DIR/shim.o"

# The shim, the engine and the Blood runtime in one object. Only the declared functions keep a global
# name, so a program can use every other name itself.
grep -o 'tsvt_[a-z0-9_]*(' "$OUT_DIR/tsvt.h" | tr -d '(' | sort -u > "$OUT_DIR/declared.txt"
case "$(uname -s)" in
    Darwin)
        sed 's/^/_/' "$OUT_DIR/declared.txt" > "$OUT_DIR/exports.list"
        "$CC" -r -nostdlib -Wl,-exported_symbols_list,"$OUT_DIR/exports.list" \
            "$OUT_DIR/shim.o" -Wl,-force_load,"$OUT_DIR/libtsvt_blood.a" -o "$OUT_DIR/tsvt.o" ;;
    *)
        { echo "{ global:"; sed 's/$/;/; s/^/  /' "$OUT_DIR/declared.txt"; echo "  local: *; };"; } > "$OUT_DIR/exports.map"
        "$CC" -r -nostdlib "$OUT_DIR/shim.o" \
            -Wl,--whole-archive "$OUT_DIR/libtsvt_blood.a" -Wl,--no-whole-archive -o "$OUT_DIR/tsvt.o"
        objcopy --keep-global-symbols="$OUT_DIR/declared.txt" "$OUT_DIR/tsvt.o" ;;
esac
rm -f "$OUT_DIR/libtsvt.a"
ar rcs "$OUT_DIR/libtsvt.a" "$OUT_DIR/tsvt.o"

# Shared library with the version in its name, and the names that link to it.
"$CC" "${SHARED_FLAGS[@]}" -o "$OUT_DIR/$SHARED_FULL" "$OUT_DIR/tsvt.o" "${SYSTEM_LIBS[@]}"
(cd "$OUT_DIR" && ln -sf "$SHARED_FULL" "$SHARED_NAME")
for link in "${SHARED_LINKS[@]}"; do
    (cd "$OUT_DIR" && ln -sf "$SHARED_NAME" "$link")
done

cat > "$OUT_DIR/tsvt.pc" <<PC
prefix=\${pcfiledir}
includedir=\${prefix}
libdir=\${prefix}

Name: tsvt
Description: Terminal engine: the C interface of the tsvt terminal
Version: $VERSION
Cflags: -I\${includedir}
Libs: -L\${libdir} -ltsvt
Libs.private: ${SYSTEM_LIBS[*]:-}
PC

# The global names of both libraries must be exactly the declared functions.
check_names() { # LIBRARY OPTION
    if ! nm "$2" --defined-only "$1" | awk 'NF > 1 { print $NF }' | sed "s/^$NAME_PREFIX//" | sort -u \
        | diff -u "$OUT_DIR/declared.txt" - >&2; then
        echo "the global names of $1 differ from the header" >&2
        exit 1
    fi
}
check_names "$OUT_DIR/$SHARED_FULL" "$SHARED_NAMES"
check_names "$OUT_DIR/libtsvt.a" -g

# The README copies the first program and the CMake project from files that this script compiles.
README="$PACKAGE_DIR/README.md"
awk '/^```c$/ { on = 1; next } /^```$/ { if (on) exit } on' "$README" > "$OUT_DIR/readme_first_steps.c"
awk '/^```cmake$/ { on = 1; next } /^```$/ { if (on) exit } on' "$README" > "$OUT_DIR/readme_cmake.txt"
diff -u "$SCRIPT_DIR/examples/first_steps.c" "$OUT_DIR/readme_first_steps.c" > /dev/null || {
    echo "README first program differs from examples/first_steps.c" >&2; exit 1; }
diff -u "$SCRIPT_DIR/cmake/CMakeLists.txt" "$OUT_DIR/readme_cmake.txt" > /dev/null || {
    echo "README CMake project differs from cmake/CMakeLists.txt" >&2; exit 1; }

# TSVT_SANITIZE sets the sanitizers for the test and the fuzzer; "none" builds them without any.
SANITIZE="${TSVT_SANITIZE-address,undefined}"
TEST_FLAGS=(-std=c11 -g -O1 -Wall -Wextra -Werror -pthread)
CHECK_LIB="$OUT_DIR/libtsvt.a"
if [ "$SANITIZE" != none ]; then
    TEST_FLAGS+=(-fsanitize="$SANITIZE" -fno-sanitize-recover=undefined)
    # The checks link a copy of the archive whose C side has the sanitizers too, so they see the shim.
    "$CC" "${TEST_FLAGS[@]}" -I "$SCRIPT_DIR" -I "$OUT_DIR" -c "$SCRIPT_DIR/shim.c" -o "$OUT_DIR/shim_check.o"
    cp "$OUT_DIR/libtsvt_blood.a" "$OUT_DIR/libtsvt_check.a"
    ar rcs "$OUT_DIR/libtsvt_check.a" "$OUT_DIR/shim_check.o"
    CHECK_LIB="$OUT_DIR/libtsvt_check.a"
fi
"$CC" "${TEST_FLAGS[@]}" -I "$SCRIPT_DIR" -I "$OUT_DIR" "$SCRIPT_DIR/test.c" "$CHECK_LIB" "${SYSTEM_LIBS[@]}" -o "$OUT_DIR/tsvt_test"
"$CC" "${TEST_FLAGS[@]}" -I "$SCRIPT_DIR" -I "$OUT_DIR" "$SCRIPT_DIR/fuzz.c" "$CHECK_LIB" "${SYSTEM_LIBS[@]}" -o "$OUT_DIR/tsvt_fuzz"

for example in "$SCRIPT_DIR"/examples/*.c; do
    name="$(basename "$example" .c)"
    "$CC" "${TEST_FLAGS[@]}" -I "$SCRIPT_DIR" -I "$OUT_DIR" "$example" "$CHECK_LIB" \
        "${SYSTEM_LIBS[@]}" -o "$OUT_DIR/example_$name"
done

# The static library itself, linked as the README says: the checks use a copy of it with the sanitizers.
"$CC" -I "$OUT_DIR" "$SCRIPT_DIR/examples/first_steps.c" "$OUT_DIR/libtsvt.a" -lpthread -ldl -lm -o "$OUT_DIR/static_first_steps"
"$OUT_DIR/static_first_steps" > /dev/null

"$OUT_DIR/tsvt_test"
"$OUT_DIR/tsvt_fuzz" 1 "$FUZZ_ITERATIONS"
for example in "$OUT_DIR"/example_*; do
    [ -f "$example" ] || continue
    "$example" > /dev/null
done

# The CMake snippet of the README, built against the shared library with first_steps as app.c.
if command -v cmake > /dev/null 2>&1; then
    CMAKE_APP="$OUT_DIR/cmake-app"
    mkdir -p "$CMAKE_APP"
    cp "$SCRIPT_DIR/cmake/CMakeLists.txt" "$CMAKE_APP/CMakeLists.txt"
    cp "$SCRIPT_DIR/examples/first_steps.c" "$CMAKE_APP/app.c"
    cmake -S "$CMAKE_APP" -B "$CMAKE_APP/build" -DTSVT_DIR="$OUT_DIR" > /dev/null
    cmake --build "$CMAKE_APP/build" > /dev/null
    "$CMAKE_APP/build/app" > /dev/null
else
    echo "cmake not found: the CMake snippet of the README was not built" >&2
fi
