#!/bin/sh
# Builds the Linux/WebAssembly kernel and its programs for the Doom page from
# the pinned sources in sources.env, with the toolchain in Dockerfile.
#
#   examples/doom-linux/build.sh           reuse the build volume
#   examples/doom-linux/build.sh --fresh   empty build volume: fetch and build everything
#
# Writes into $DOOM_LINUX_OUT (default target/doom-web/assets, the page's
# public folder): linux.wasm.gzip, freedoom1.wad.gzip, files.json (sizes and
# SHA-256 of the unpacked files), _headers, LICENSES.md, sources.tar.xz and the
# source archives linux-source.tar.xz, musl-source.tar.xz, ports-source.tar.xz
# and doomgeneric-source.tar.xz. Needs Docker. The sources and the build tree
# live in the volume doom-linux-work (or $DOOM_LINUX_VOLUME); $DOOM_LINUX_RESULTS (default
# target/doom-linux) gets the raw kernel image and the container's log copies.
#
# --from-archives DIR unpacks the source trees from the *-source archives in DIR
# instead of fetching them from git. An archive made by a git build gives the
# same kernel image; this is how the archives are checked.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
repo=$here/../..
out=${DOOM_LINUX_OUT:-$repo/target/doom-web/assets}
results=${DOOM_LINUX_RESULTS:-$repo/target/doom-linux}
volume=${DOOM_LINUX_VOLUME:-doom-linux-work}
platform=linux/arm64
image=doom-linux-build
archives=
fresh=

usage() {
	echo "usage: $0 [--fresh] [--from-archives DIR]" >&2
	exit 2
}
while [ $# -gt 0 ]; do
	case $1 in
	--fresh) fresh=1 ;;
	--from-archives)
		[ $# -ge 2 ] || usage
		archives=$(cd "$2" 2>/dev/null && pwd) || { echo "--from-archives: $2 is not a folder" >&2; exit 2; }
		shift
		;;
	*) usage ;;
	esac
	shift
done

if [ -n "$archives" ]; then
	# The archives must be the ones that sources.env names, or the build would describe another tree.
	. "$here/sources.env"
	for name in linux musl ports doomgeneric; do
		eval "want=\$ARCHIVE_SHA256_$name"
		got=$(python3 -I -c 'import hashlib, sys; print(hashlib.sha256(open(sys.argv[1], "rb").read()).hexdigest())' "$archives/$name-source.tar.xz") ||
			{ echo "$name-source.tar.xz is missing in $archives" >&2; exit 2; }
		[ "$got" = "$want" ] || { echo "$name-source.tar.xz: SHA-256 $got, sources.env says $want" >&2; exit 2; }
	done
fi

# Two builds on one volume would overwrite each other's sources and objects, so a build holds a lock
# directory until it ends.
lock="$repo/target/$volume.lock"
mkdir -p "$repo/target"
mkdir "$lock" 2>/dev/null || {
	echo "another build uses the volume $volume: wait for it, or remove $lock if no build runs" >&2
	exit 1
}
trap 'rmdir "$lock" 2>/dev/null || true' EXIT
if [ -n "$fresh" ]; then
	docker volume rm -f "$volume" >/dev/null 2>&1 || true
fi

docker build --platform "$platform" -t "$image" "$here"
rm -rf "$results" && mkdir -p "$results"
set --
if [ -n "$archives" ]; then
	set -- -v "$archives:/sources:ro"
fi
docker run --rm --platform "$platform" --name "doom-linux-build-$$" \
	-e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
	-v "$volume:/work" \
	-v "$here:/doom-linux:ro" \
	-v "$repo/examples/doom-pty:/doom-pty:ro" \
	-v "$repo/examples/doom-web/doom:/doom-web:ro" \
	-v "$results:/out" \
	"$@" \
	"$image" sh /doom-linux/container-build.sh
if [ -n "$archives" ]; then
	cp "$archives"/*-source.tar.xz "$results/"
fi

python3 -I - "$results" "$here" "$repo" <<'PY'
import gzip, hashlib, json, os, sys
folder, here, repo = sys.argv[1], sys.argv[2], sys.argv[3]

def describe(packed):
    with open(os.path.join(folder, packed), "rb") as f:
        data = gzip.decompress(f.read())
    return {"size": len(data), "sha256": hashlib.sha256(data).hexdigest(),
            "packedBytes": os.path.getsize(os.path.join(folder, packed))}

files = {name: describe(name) for name in ("linux.wasm.gzip", "freedoom1.wad.gzip")}
with open(os.path.join(folder, "files.json"), "w") as f:
    json.dump(files, f, indent=2, sort_keys=True)
    f.write("\n")
print(json.dumps(files, indent=2, sort_keys=True))

# LICENSES.md: the table of this folder, the license texts of the parts that the page ships,
# then the size and SHA-256 of every archive that the page links to.
texts = [
    ("Licenses of the Linux machine and of Doom", [
        (name, os.path.join(here, "licenses", name)) for name in (
            "GPL-2.0.txt", "musl-COPYRIGHT.txt", "linux-wasm-MIT.txt")
    ]),
    ("Notices of the terminal engine", [
        ("packages/terminal/LICENSE", os.path.join(repo, "packages/terminal/LICENSE")),
        ("packages/terminal/NOTICE", os.path.join(repo, "packages/terminal/NOTICE")),
    ]),
    ("Font license", [
        ("LICENSE-Geist.txt", os.path.join(repo, "examples/doom-web/fonts/LICENSE-Geist.txt")),
    ]),
    ("zig library and runtime of doom.wasm", [
        (name, os.path.join(here, "licenses", name)) for name in (
            "zig-LICENSE.txt", "wasi-libc-LICENSE.txt", "wasi-libc-LICENSE-MIT.txt",
            "wasi-libc-LICENSE-APACHE.txt", "wasi-libc-LICENSE-APACHE-LLVM.txt",
            "cloudlibc-LICENSE.txt")
    ]),
]
with open(os.path.join(here, "LICENSES.md")) as f:
    text = f.read()
lines = [text.rstrip("\n")]
for title, files in texts:
    lines += ["", "## " + title]
    for name, path in files:
        with open(path) as f:
            body = f.read().rstrip("\n")
        lines += ["", "### " + name, "", "```text", body, "```"]
archives = ["sources.tar.xz", "linux-source.tar.xz", "musl-source.tar.xz",
            "ports-source.tar.xz", "doomgeneric-source.tar.xz"]
lines += ["", "## Source archives", "", "| archive | bytes | SHA-256 |", "|---|---|---|"]
for name in archives:
    with open(os.path.join(folder, name), "rb") as f:
        data = f.read()
    lines.append("| `%s` | %d | `%s` |" % (name, len(data), hashlib.sha256(data).hexdigest()))
with open(os.path.join(folder, "LICENSES.md"), "w") as f:
    f.write("\n".join(lines) + "\n")
PY

mkdir -p "$out"
if [ ! -f "$out/doom.wasm" ]; then
	echo "note: doom.wasm is not in $out: the page's pane demo (widgets.html) needs it, see README.md" >&2
fi
for name in linux.wasm.gzip freedoom1.wad.gzip files.json sources.tar.xz linux-source.tar.xz musl-source.tar.xz ports-source.tar.xz doomgeneric-source.tar.xz; do
	cp "$results/$name" "$out/"
done
cp "$here/_headers" "$results/LICENSES.md" "$out/"
echo "written to $out"
