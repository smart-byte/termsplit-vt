#!/bin/sh
# Tests of build.sh that need no Docker: the arguments are checked before the volume is removed,
# and a build is refused while another one holds the lock of its volume. docker is replaced by a
# program that records its calls. Run it with sh examples/doom-linux/test/build-test.sh.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
folder=$(dirname "$here")
repo=$(cd "$folder/../.." && pwd)
volume=doom-linux-test-$$
tmp=$(mktemp -d "${TMPDIR:-/tmp}/build-test.XXXXXX")
lock="$repo/target/$volume.lock"
cleanup() {
	rmdir "$lock" 2>/dev/null || true
	rm -rf "$tmp"
}
trap cleanup EXIT
fail() {
	echo "FAIL: $*" >&2
	exit 1
}

mkdir "$tmp/bin"
printf '#!/bin/sh\necho "$*" >>"%s/docker-calls"\n' "$tmp" >"$tmp/bin/docker"
chmod +x "$tmp/bin/docker"
run() {
	PATH="$tmp/bin:$PATH" DOOM_LINUX_VOLUME=$volume sh "$folder/build.sh" "$@"
}

# A folder of archives that does not exist is refused before the volume is removed.
status=0
run --fresh --from-archives "$tmp/missing" >"$tmp/out" 2>"$tmp/err" || status=$?
[ "$status" = 2 ] || fail "--from-archives with a missing folder exited with $status, want 2"
grep -q "is not a folder" "$tmp/err" || fail "a missing folder said '$(cat "$tmp/err")'"
[ ! -e "$tmp/docker-calls" ] || fail "docker ran before the arguments were checked: $(cat "$tmp/docker-calls")"

# While another build holds the lock of the volume, a build is refused and leaves the lock alone.
mkdir -p "$repo/target"
mkdir "$lock"
status=0
run >"$tmp/out" 2>"$tmp/err" || status=$?
[ -d "$lock" ] || fail "a refused build removed the lock of the other one"
rmdir "$lock"
[ "$status" = 1 ] || fail "a build on a locked volume exited with $status, want 1"
grep -q "another build uses the volume" "$tmp/err" || fail "a locked volume said '$(cat "$tmp/err")'"
[ ! -e "$tmp/docker-calls" ] || fail "docker ran on a locked volume"
echo "build tests passed"
