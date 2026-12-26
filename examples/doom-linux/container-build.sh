#!/bin/sh
# Runs inside the toolchain image as root, with this folder at /doom-linux and
# the C programs of doom-pty at /doom-pty (both read only). build.sh starts it
# and passes the user ids of the person who started the build. The results go
# to /out.
#
# Everything is downloaded, fetched and built on the volume /work, a Linux
# file system. The kernel tree has names that differ only in case
# (xt_connmark.h and xt_CONNMARK.h), which a case-insensitive file system
# keeps only one of.
set -eu
. /doom-linux/sources.env

export PATH=/usr/local/bin:/usr/lib/llvm-19/bin:$PATH
LLVM=/usr/lib/llvm-19/bin
W=/work
JOBS="$(nproc)"
export HOME=/tmp GIT_TERMINAL_PROMPT=0
# Kbuild and the initramfs tool take their time stamps and the build number from these.
export KBUILD_BUILD_USER=wasm KBUILD_BUILD_HOST=builder KBUILD_BUILD_VERSION=1 \
	KBUILD_BUILD_TIMESTAMP="Thu Jan  1 00:00:00 UTC 1970" SOURCE_DATE_EPOCH=0

toolchain-versions > /out/toolchain-versions.txt
cp /usr/local/share/packages.txt /out/packages.txt

# fetch NAME URL COMMIT: the commit's tree at $W/src/NAME, checked out by ID.
# With /sources mounted (build.sh --from-archives), the tree is unpacked from
# /sources/NAME-source.tar.xz instead, which holds the same tree without .git.
fetch() {
	dir="$W/src/$1"
	if [ -d /sources ]; then
		rm -rf "$dir" && mkdir -p "$W/src" && tar -xJf "/sources/$1-source.tar.xz" -C "$W/src"
		return
	fi
	# A run that stopped after git init or during the fetch leaves a repository without this HEAD.
	if [ "$(git -C "$dir" rev-parse -q --verify HEAD 2>/dev/null)" != "$3" ]; then
		rm -rf "$dir" && mkdir -p "$dir" && cd "$dir"
		git init -q && git remote add origin "$2"
		git fetch -q --depth 1 origin "$3"
		git checkout -q FETCH_HEAD
	fi
	[ "$(git -C "$dir" rev-parse HEAD)" = "$3" ] || { echo "$1: not at $3" >&2; exit 1; }
}
. /doom-linux/download.sh

mkdir -p "$W/src" "$W/cache"
fetch linux "$KERNEL_REPO" "$KERNEL_COMMIT"
fetch musl "$MUSL_REPO" "$MUSL_COMMIT"
fetch ports "$PORTS_REPO" "$PORTS_COMMIT"
fetch doomgeneric "$DOOMGENERIC_REPO" "$DOOMGENERIC_COMMIT"

# The kernel patches, once each.
for patch in /doom-linux/patches/*.patch; do
	git -C "$W/src/linux" apply --reverse --check "$patch" >/dev/null 2>&1 && continue
	git -C "$W/src/linux" apply "$patch"
done

# Freedoom: the WAD is packed for the page; the archive is checked first.
download "$FREEDOOM_URL" "$FREEDOOM_ZIP_SHA256" "$W/cache/freedoom-0.13.0.zip"
python3 -I -c '
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    open(sys.argv[2], "wb").write(z.read("freedoom-0.13.0/freedoom1.wad"))
' "$W/cache/freedoom-0.13.0.zip" "$W/cache/freedoom1.wad"
echo "$FREEDOOM_WAD_SHA256  $W/cache/freedoom1.wad" | sha256sum -c --quiet -
gzip -9 -n -c "$W/cache/freedoom1.wad" > /out/freedoom1.wad.gzip
python3 -I -c '
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    for name, target in (("CREDITS.txt", "Freedoom-CREDITS.txt"), ("CREDITS-MUSIC.txt", "Freedoom-CREDITS-MUSIC.txt")):
        open(sys.argv[2] + "/" + target, "wb").write(z.read("freedoom-0.13.0/" + name))
' "$W/cache/freedoom-0.13.0.zip" "$W/cache"

# musl: the libc of the programs, installed into the sysroot.
mkdir -p "$W/build/musl" "$W/sysroot/include"
(
	cd "$W/build/musl"
	CC="$LLVM/clang --target=wasm32-unknown-unknown" AR=$LLVM/llvm-ar RANLIB=$LLVM/llvm-ranlib \
		CFLAGS="-fPIC -matomics -mbulk-memory -mexception-handling -O2" LIBCC=" " \
		"$W/src/musl/configure" --target=wasm32 --prefix=/ --disable-shared --srcdir="$W/src/musl"
	make -s -j"$JOBS"
	make -s install DESTDIR="$W/sysroot"
)

# Kernel headers for user space, next to musl's. LOCALVERSION is set (empty) so
# that the release string does not depend on the git state of the tree.
kmake() { make -s -C "$W/src/linux" O="$W/build/kernel" ARCH=wasm LLVM="$LLVM/" LOCALVERSION= "$@"; }
mkdir -p "$W/build/kernel"
kmake tinyconfig
kmake headers_install INSTALL_HDR_PATH="$W/build/headers"
cp -R "$W/build/headers/include/." "$W/sysroot/include/"

# BusyBox, with the recipe and build library of the pinned ports commit. The
# library works in /pwork, /ports and /toolchain, so those names are links.
eval "$(sed -n 's/^\(VERSION\|URL\|SHA256\)=/\1=/p' "$W/src/ports/packages/busybox/recipe.sh")"
mkdir -p "$W/ports/src" "$W/ports/out"
download "$URL" "$SHA256" "$W/cache/$(basename "$URL")"
cp "$W/cache/$(basename "$URL")" "$W/ports/src/"
ln -sfn "$W/src/ports" /ports
ln -sfn "$W/ports" /pwork
ln -sfn /doom-linux/toolchain /toolchain
sh /ports/lib/build-package.sh busybox "$(basename "$URL")"
BUSYBOX="$W/ports/out/busybox-$VERSION.tar.gz"

# The programs: user/ptys.c of this folder, and the C programs of doom-pty with
# doomgeneric's sources. They do not fork, so Asyncify is left out.
mkdir -p "$W/build/user" "$W/build/root"
cc() { WASM_CC_NO_ASYNCIFY=1 /toolchain/wasm-cc "$@"; }
cc -O2 -Wall /doom-linux/user/ptys.c -o "$W/build/user/ptys.wasm"
cc -O2 -std=gnu11 -Wall -Wextra -I /doom-pty /doom-pty/tab.c -o "$W/build/user/tab.wasm"
cc -O2 -std=gnu11 -Wall -Wextra -I /doom-pty /doom-pty/relay.c -o "$W/build/user/relay.wasm"
# The engine without doomgeneric's platform adapters (X11 and the like).
doom_sources=$(sed -n 's/^SRC_DOOM = //p' "$W/src/doomgeneric/doomgeneric/Makefile" | tr -d '\r' |
	tr -s ' \t' '\n' | sed '/^doomgeneric_.*\.o$/d; /\.o$/!d; s|\.o$|.c|' |
	sed "s|^|$W/src/doomgeneric/doomgeneric/|")
# shellcheck disable=SC2086
cc -O2 -std=gnu99 -DNORMALUNIX -DLINUX -D_DEFAULT_SOURCE -DDOOMGENERIC_RESX=320 \
	-DDOOMGENERIC_RESY=200 -Wno-everything -I "$W/src/doomgeneric/doomgeneric" -I /doom-pty \
	$doom_sources /doom-pty/doom.c -o "$W/build/user/doom.wasm"

# The root file system of the kernel's initial RAM disk.
mkdir -p "$W/build/root"
tar -xzf "$BUSYBOX" -C "$W/build/root"
{
	echo "dir /dev 0755 0 0"
	echo "nod /dev/console 0600 0 0 c 5 1"
	for d in proc sys tmp bin sbin usr usr/bin usr/sbin; do echo "dir /$d 0755 0 0"; done
	echo "dir /root 0700 0 0"
	for p in ptys tab doom relay; do echo "file /bin/$p $W/build/user/$p.wasm 0755 0 0"; done
	(
		cd "$W/build/root"
		find . -type f | sort | sed "s|^\./\(.*\)|file /\1 $W/build/root/\1 0755 0 0|"
		find . -type l | sort | while read -r l; do echo "slink ${l#.} $(readlink "$l") 0777 0 0"; done
	)
} > "$W/initramfs.list"

# The kernel: kernel.config on top of tinyconfig, with the initial RAM disk.
"$W/src/linux/scripts/config" --file "$W/build/kernel/.config" --set-str INITRAMFS_SOURCE "$W/initramfs.list" \
	$(grep -v '^#' /doom-linux/kernel.config | sed '/^$/d')
kmake olddefconfig
kmake -j"$JOBS"
cp "$W/build/kernel/vmlinux.wasm" /out/linux.wasm
gzip -9 -n -c /out/linux.wasm > /out/linux.wasm.gzip

# The sources of the built files, for the archive that the page links to: the
# files of this folder and of doom-pty, the BusyBox archive it was built from,
# and the doomgeneric tree.
src="$W/sources/doom-linux"
rm -rf "$src" && mkdir -p "$src/patches" "$src/toolchain" "$src/user" "$src/doom-pty"
cp /doom-linux/LICENSES.md /doom-linux/README.md /doom-linux/sources.env /doom-linux/Dockerfile \
	/doom-linux/build.sh /doom-linux/container-build.sh /doom-linux/ubsan.sh /doom-linux/ubsan-container.sh \
	/doom-linux/kernel.config /doom-linux/_headers /doom-linux/download.sh \
	"$src/"
cp -R /doom-linux/test "$src/"
cp /doom-linux/patches/*.patch "$src/patches/"
cp /doom-linux/toolchain/wasm-cc "$src/toolchain/"
cp /doom-linux/user/ptys.c "$src/user/"
cp /doom-pty/tab.c /doom-pty/relay.c /doom-pty/doom.c /doom-pty/wall.c /doom-pty/pixels.h /doom-pty/frames.h "$src/doom-pty/"
cp -R /doom-pty/test "$src/doom-pty/"
cp -R /doom-linux/licenses "$src/"
cp "$W/cache/Freedoom-CREDITS.txt" "$W/cache/Freedoom-CREDITS-MUSIC.txt" "$src/licenses/"
mkdir -p "$src/doom-web"
cp /doom-web/build.sh /doom-web/doomgeneric_web.c "$src/doom-web/"
cp /out/packages.txt "$src/"
mkdir -p "$src/ports/busybox"
cp "$W/src/ports/LICENSE" "$W/src/ports/lib/build-package.sh" "$src/ports/"
cp "$W/src/ports/packages/busybox/recipe.sh" "$W/src/ports/packages/busybox/config" "$src/ports/busybox/"
cp "$W/cache/$(basename "$URL")" "$src/"
find "$src" -exec touch -h -d @0 {} +
tar -C "$W/sources" --sort=name --owner=0 --group=0 --numeric-owner -cf - doom-linux |
	xz -9e -c > /out/sources.tar.xz

# The source archives of the pinned trees, unless they were the input (then
# the archive is already in /sources). A tree is the commit's files without
# .git; the kernel archive has only the files that the build reads, the files
# that the patches change, the Kconfig, Kbuild, Makefile and scripts files of
# the tree, and whole directories: arch/wasm (Kconfig runs its tools/wasm-ld.sh
# probe), the headers, the core kernel and the libraries. The directories are
# a superset of what kbuild reads (make also reads files it finds by name, such
# as kernel/time/timeconst.bc). Its build needs the patches (sources.tar.xz has them).
if [ ! -d /sources ]; then
	git -C "$W/src/linux" ls-tree -r --name-only HEAD | sort > "$W/build/tracked.txt"
	{
		python3 -I - "$W/build/kernel" "$W/src/linux" <<'PY'
import os, re, sys
objdir, tree = sys.argv[1], sys.argv[2]
found = set()
for root, dirs, files in os.walk(objdir):
    for name in files:
        if not name.endswith(".cmd"):
            continue
        with open(os.path.join(root, name), errors="replace") as f:
            text = f.read()
        for m in re.finditer(r"^source_\S+ := (.+)$", text, re.M):
            found.add(m.group(1).strip())
        for m in re.finditer(r"^deps_\S+ := \\\n((?:.*\\\n)*.*)$", text, re.M):
            for item in m.group(1).replace("\\", " ").split():
                wild = re.fullmatch(r"\$\(wildcard (.+)\)", item)
                found.add(wild.group(1) if wild else item)
        for m in re.finditer(r"^savedcmd_\S+ := (.+)$", text, re.M):
            found.update(t for t in m.group(1).split()
                         if t.startswith(("scripts/", "arch/", "include/", "tools/", "drivers/", "kernel/", "lib/", "usr/")))
for path in sorted(found):
    path = path[len(tree) + 1:] if path.startswith(tree + "/") else path
    path = os.path.normpath(path)
    if "$" not in path and os.path.isfile(os.path.join(tree, path)):
        print(path)
PY
		grep -h '^--- a/' /doom-linux/patches/*.patch | sed 's|^--- a/||'
		grep -E '(^|/)(Kconfig[^/]*|Kbuild|Makefile[^/]*|[^/]*\.mk)$' "$W/build/tracked.txt"
		grep -E '^scripts/' "$W/build/tracked.txt" | grep -v '^scripts/coccinelle/'
		grep -E '^(arch/wasm|include|init|kernel|lib|mm|usr|ipc|block|certs|io_uring|LICENSES)/' "$W/build/tracked.txt"
	} | sort -u > "$W/build/kernel-list.txt"
	comm -12 "$W/build/kernel-list.txt" "$W/build/tracked.txt" > "$W/build/kernel-want.txt"
	# shellcheck disable=SC2046 # one pathspec per file, literally
	git -C "$W/src/linux" --literal-pathspecs archive --format=tar --prefix=linux/ HEAD -- \
		$(cat "$W/build/kernel-want.txt") | xz -9e -c > /out/linux-source.tar.xz
	git -C "$W/src/musl" archive --format=tar --prefix=musl/ HEAD | xz -9e -c > /out/musl-source.tar.xz
	git -C "$W/src/ports" archive --format=tar --prefix=ports/ HEAD | xz -9e -c > /out/ports-source.tar.xz
	git -C "$W/src/doomgeneric" archive --format=tar --prefix=doomgeneric/ HEAD | xz -9e -c > /out/doomgeneric-source.tar.xz
fi

chown -R "$HOST_UID:$HOST_GID" /out
echo "linux.wasm $(wc -c < /out/linux.wasm) bytes, $(wc -c < /out/linux.wasm.gzip) packed"
echo "done"
