#!/usr/bin/env bash
# Builds the browser module. Usage: build.sh OUTPUT_DIR
# Writes termsplit_vt_wasm_bg.wasm, termsplit_vt_wasm.js and termsplit_vt_wasm.d.ts there. Needs the
# Blood toolchain pinned in blood/workspace.blood, clang and wasm-ld of LLVM 22 (BLOOD_CC,
# BLOOD_WASM_LD) and Binaryen 132 (WASM_OPT, or node_modules/.bin/wasm-opt). Stops at the first
# missing or different tool, before it builds anything.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd -- "$SCRIPT_DIR/../.." && pwd)"
PACKAGE_DIR="$REPO_DIR/packages/terminal"
OUTPUT_DIR="$(mkdir -p "$1" && cd "$1" && pwd)"

fail() {
  echo "error: $1" >&2
  exit 1
}

pinned_blood="$(sed -n 's/.*toolchain: *"\([^"]*\)".*/\1/p' "$SCRIPT_DIR/../workspace.blood" | head -1)"
[[ -n "$pinned_blood" ]] || fail "no toolchain pin in blood/workspace.blood"
command -v blood >/dev/null 2>&1 || fail "blood $pinned_blood is not on PATH"
blood_version="$(cd "$SCRIPT_DIR" && blood --version | awk '{print $2}')"
[[ "$blood_version" == "$pinned_blood" ]] ||
  fail "blood $pinned_blood required (blood/workspace.blood), found $blood_version"

: "${BLOOD_CC:?set BLOOD_CC to clang 22 (Homebrew: /opt/homebrew/opt/llvm@22/bin/clang)}"
: "${BLOOD_WASM_LD:?set BLOOD_WASM_LD to wasm-ld 22 (Homebrew: /opt/homebrew/opt/lld@22/bin/wasm-ld)}"
clang_major="$("$BLOOD_CC" --version | sed -n 's/.*version \([0-9][0-9]*\)\..*/\1/p' | head -1)"
[[ "$clang_major" == "22" ]] || fail "clang 22 required in BLOOD_CC, found major version $clang_major"
"$BLOOD_WASM_LD" --version | grep -q 'LLD 22\.' || fail "wasm-ld 22 required in BLOOD_WASM_LD"

# WASM_OPT wins; otherwise the Binaryen of the package, of the repository, or the PATH.
if [[ -z "${WASM_OPT:-}" ]]; then
  for candidate in "$PACKAGE_DIR/node_modules/.bin/wasm-opt" "$REPO_DIR/node_modules/.bin/wasm-opt"; do
    if [[ -x "$candidate" ]]; then WASM_OPT="$candidate"; break; fi
  done
fi
WASM_OPT="${WASM_OPT:-$(command -v wasm-opt || true)}"
[[ -n "$WASM_OPT" && -x "$WASM_OPT" ]] || fail "Binaryen 132 is missing (run pnpm install, or set WASM_OPT)"
wasm_opt_version="$("$WASM_OPT" --version 2>&1 || true)"
grep -q 'version 132 ' <<< "$wasm_opt_version" || fail "Binaryen 132 required, found: ${wasm_opt_version:-nothing}"

RAW="$(mktemp -d)"
trap 'rm -rf -- "$RAW"' EXIT

(cd "$SCRIPT_DIR" && blood build --target wasm32-unknown-unknown --emit cdylib --lto full -o "$RAW/raw.wasm")
"$WASM_OPT" "$RAW/raw.wasm" -O3 --const-hoisting --vacuum --optimize-stack-ir \
  --enable-bulk-memory --enable-nontrapping-float-to-int --enable-simd --enable-sign-ext \
  --enable-mutable-globals --enable-multivalue --enable-reference-types \
  --strip-debug --strip-producers -o "$OUTPUT_DIR/termsplit_vt_wasm_bg.wasm"
cp "$SCRIPT_DIR/js/termsplit_vt_wasm.js" "$SCRIPT_DIR/js/termsplit_vt_wasm.d.ts" "$OUTPUT_DIR/"
