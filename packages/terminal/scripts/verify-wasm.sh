#!/usr/bin/env bash
# Builds the browser module from blood/wasm and checks that the packaged files are that build.
# blood/wasm/build.sh checks the tools first (Blood, LLVM 22 and Binaryen 132) and names what is
# missing or different.
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
package_dir="$(dirname -- "$script_dir")"
repo_dir="$(cd -- "$package_dir/../.." && pwd)"

out="$(mktemp -d "${TMPDIR:-/tmp}/termsplit-vt-wasm.XXXXXXXX")"
trap 'rm -rf -- "$out"' EXIT

"$repo_dir/blood/wasm/build.sh" "$out"

for name in termsplit_vt_wasm.js termsplit_vt_wasm.d.ts termsplit_vt_wasm_bg.wasm; do
  [[ -f "$package_dir/lib/generated/$name" ]] || {
    echo "error: lib/generated/$name is missing (run pnpm build:wasm)" >&2
    exit 1
  }
  cmp -s "$out/$name" "$package_dir/lib/generated/$name" || {
    echo "error: lib/generated/$name differs from the build of blood/wasm (run pnpm build:wasm)" >&2
    exit 1
  }
done
echo "All three WASM artifacts match the sources."
