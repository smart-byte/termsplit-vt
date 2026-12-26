#!/usr/bin/env bash
# Build Doom for the browser demo. Neither game code nor game data is committed:
# the pinned doomgeneric (GPL-2.0) and Freedoom (BSD) are fetched into the work
# directory. Needs git, curl, unzip and zig (`zig cc` ships a WASI libc).
set -euo pipefail
here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
work="${DOOM_WEB_WORK:-$here/../../../target/doom-web}"
assets="$work/assets"
revision=dcb7a8dbc7a16ce3dda29382ac9aae9d77d21284
freedoom=0.13.0
freedoom_sha256=3f9b264f3e3ce503b4fb7f6bdcb1f419d93c7b546f4df3e874dd878db9688f59
mkdir -p "$work" "$assets"

src="$work/doomgeneric"
if [[ ! -d "$src/.git" ]]; then
    git clone --quiet https://github.com/ozkl/doomgeneric.git "$src"
fi
git -C "$src" checkout --quiet --detach "$revision"

# The pinned project's source list, minus its native platform adapters.
sources=()
while IFS= read -r object; do
    [[ "$object" == doomgeneric_*.o ]] && continue
    sources+=("$src/doomgeneric/${object%.o}.c")
done < <(sed -n 's/^SRC_DOOM = //p' "$src/doomgeneric/Makefile" | tr ' ' '\n')
[[ ${#sources[@]} -gt 50 ]] || { echo "Missing upstream source list" >&2; exit 1; }

zig cc -target wasm32-wasi -mexec-model=reactor -O2 -std=gnu99 \
    -DNORMALUNIX -DLINUX -D_DEFAULT_SOURCE -DCMAP256 \
    -DDOOMGENERIC_RESX=320 -DDOOMGENERIC_RESY=200 \
    -D_WASI_EMULATED_SIGNAL -lwasi-emulated-signal \
    -Wno-everything -I "$src/doomgeneric" \
    -g0 -Wl,--strip-all -ffile-prefix-map="$work"=build -ffile-prefix-map="$here"=source \
    "${sources[@]}" "$here/doomgeneric_web.c" -o "$assets/doom.wasm"

# The compiler's own library (its C sources) and debug data would carry paths of this machine.
zig_lib="$(zig env | sed -n 's/.*\.lib_dir = "\(.*\)",/\1/p')"
[[ -n "$zig_lib" ]] || { echo "zig env reports no library folder" >&2; exit 1; }
repo="$(cd -- "$here/../../.." && pwd)"
for path in "$repo" "$HOME" "$zig_lib"; do
    if grep -a -q -F -- "$path" "$assets/doom.wasm"; then
        echo "doom.wasm still holds the path $path" >&2
        exit 1
    fi
done

# The license of the game data is copied beside it. The packed data is made by
# examples/doom-linux/build.sh, which pins its size and hash; it is not made here.
if [[ ! -f "$assets/FREEDOOM-COPYING.txt" ]]; then
    zip="$work/freedoom-$freedoom.zip"
    curl -fsSL -o "$zip" \
        "https://github.com/freedoom/freedoom/releases/download/v$freedoom/freedoom-$freedoom.zip"
    echo "$freedoom_sha256  $zip" | shasum -a 256 -c - >/dev/null
    unzip -o -q -j "$zip" "freedoom-$freedoom/COPYING.txt" -d "$work"
    mv "$work/COPYING.txt" "$assets/FREEDOOM-COPYING.txt"
fi
if [[ ! -f "$assets/freedoom1.wad.gzip" ]]; then
    echo "note: freedoom1.wad.gzip is not in $assets: run examples/doom-linux/build.sh for it" >&2
fi
ls -la "$assets"
