#!/bin/sh
# Doom on the pseudo-terminals of a Linux container: one terminal per tile of the
# picture (a pixel each with GRID=320x200), shown by the page in the browser at
# http://127.0.0.1:$PORT/ (default port 4500).
#
#   examples/doom-pty/native.sh                 40x25: 1,000 terminals of 8 x 8 pixels
#   GRID=320x200 examples/doom-pty/native.sh    64,000 terminals of one pixel
#
# GRID is columns x rows, and the columns must divide 320 and the rows 200.
# Needs: Docker running; the page built into $PAGE (default target/doom-web/dist,
# with index.html); for more terminals than the Docker VM allows, a larger
# kernel.pty.max there (it is 4096 by default). Ends with Ctrl-C; the container
# is removed on exit.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
repo=$here/../..
grid=${GRID:-40x25}
port=${PORT:-4500}
page=${PAGE:-$repo/target/doom-web/dist}
image=doom-pty-native
name="doom-pty-$$"

# The pins of the Linux build: the same values as the kernel build uses.
. "$repo/examples/doom-linux/sources.env"

printf '%s\n' "$grid" | grep -Eq '^[1-9][0-9]*x[1-9][0-9]*$' || { echo "GRID must look like 40x25" >&2; exit 2; }
cols=${grid%x*}
rows=${grid#*x}
[ $((320 % cols)) -eq 0 ] && [ $((200 % rows)) -eq 0 ] || {
	echo "GRID $grid: the columns must divide 320 and the rows 200 (for example 40x25 or 320x200)" >&2
	exit 2
}
terminals=$((cols * rows))

docker info >/dev/null 2>&1 || { echo "Docker is not running: start it and run this again." >&2; exit 1; }
[ -f "$page/index.html" ] || { echo "No page in $page: build examples/doom-web first (or set PAGE=folder with index.html)." >&2; exit 1; }
docker build -q -f "$here/native/Dockerfile" -t "$image" \
	--build-arg "DOOMGENERIC_REPO=$DOOMGENERIC_REPO" \
	--build-arg "DOOMGENERIC_COMMIT=$DOOMGENERIC_COMMIT" \
	--build-arg "FREEDOOM_URL=$FREEDOOM_URL" \
	--build-arg "FREEDOOM_ZIP_SHA256=$FREEDOOM_ZIP_SHA256" \
	--build-arg "FREEDOOM_WAD_SHA256=$FREEDOOM_WAD_SHA256" \
	"$here" >/dev/null

# The PTYs of devpts are kernel.pty.max minus kernel.pty.reserve, which the kernel keeps for
# the initial namespace, and the PTYs in use (of all the VM) are taken from that.
set -- $(docker run --rm "$image" cat /proc/sys/kernel/pty/max /proc/sys/kernel/pty/reserve /proc/sys/kernel/pty/nr)
limit=$1
reserve=$2
in_use=$3
free=$((limit - reserve - in_use))
if [ "$free" -lt "$terminals" ]; then
	echo "$terminals terminals need $terminals free PTYs; the Docker VM has $free (kernel.pty.max $limit, reserve $reserve, $in_use in use)." >&2
	echo "Use a smaller GRID, or raise the limit in the VM (until Docker restarts):" >&2
	echo "  docker run --rm --privileged $image sh -c 'echo $((terminals + reserve + in_use)) > /proc/sys/kernel/pty/max'" >&2
	exit 1
fi

trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT
trap 'exit 130' INT TERM HUP
echo "Open http://127.0.0.1:$port/ (Ctrl-C stops it)"
# Run in the background and wait, so that the signal traps run while the container runs.
docker run --rm --name "$name" \
	--ulimit nofile=1048576:1048576 \
	-e WALL_LISTEN_ALL=1 \
	-p "127.0.0.1:$port:4500" \
	-v "$page:/web:ro" \
	"$image" \
	sh -c "(doom -frames /run/frames -iwad /game/freedoom1.wad >/dev/null 2>&1; echo \"doom ended with status \$?; the page keeps the last picture\" >&2) & exec wall -frames /run/frames -web /web -port 4500 -grid $grid" &
wait $!
