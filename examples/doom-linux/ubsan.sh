#!/bin/sh
# Runs the engine of doomgeneric with doom.c under UndefinedBehaviorSanitizer:
# the four timedemos of Freedoom 1 and every map (-warp, 15 seconds each). Needs
# the build volume (build.sh) and the output folder with freedoom1.wad.gzip.
# Writes the reports to $UBSAN_RESULTS (default target/doom-linux/ubsan) and
# prints the number of distinct places (file, line, column).
#
#   examples/doom-linux/ubsan.sh
set -eu
here=$(cd "$(dirname "$0")" && pwd)
repo=$here/../..
out=${DOOM_LINUX_OUT:-$repo/target/doom-web/assets}
volume=${DOOM_LINUX_VOLUME:-doom-linux-work}
results=${UBSAN_RESULTS:-$repo/target/doom-linux/ubsan}
platform=linux/arm64

docker build --platform "$platform" -t doom-linux-build "$here"
rm -rf "$results" && mkdir -p "$results/wad"
gzip -dc "$out/freedoom1.wad.gzip" >"$results/wad/freedoom1.wad"
docker run --rm --platform "$platform" --name "doom-linux-ubsan-$$" \
	-v "$volume:/work:ro" \
	-v "$here:/doom-linux:ro" \
	-v "$repo/examples/doom-pty:/doom-pty:ro" \
	-v "$results:/out" \
	-v "$results/wad:/wad:ro" \
	doom-linux-build sh /doom-linux/ubsan-container.sh

reports=$(cat "$results"/ubsan-* 2>/dev/null | grep -a 'runtime error' | sed 's/: runtime error.*//' | sort -u | wc -l | tr -d ' ')
echo "distinct report places: $reports (status in $results/status)"
