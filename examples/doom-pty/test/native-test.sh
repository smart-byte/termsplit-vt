#!/bin/sh
# Tests of native.sh that need no Docker: its preflight counts the PTYs that are in use, not only
# the limit, and a run starts when enough are free. docker is replaced by a program that prints the
# kernel's numbers and records the run. Run it with sh examples/doom-pty/test/native-test.sh.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
folder=$(dirname "$here")
tmp=$(mktemp -d "${TMPDIR:-/tmp}/native-test.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
fail() {
	echo "FAIL: $*" >&2
	exit 1
}

mkdir "$tmp/bin" "$tmp/page"
: >"$tmp/page/index.html"
# Stand-in numbers of a kernel: limit 4096, reserve 1024, 1001 PTYs in use.
cat >"$tmp/bin/docker" <<'SHDOCKER'
#!/bin/sh
case "$1" in
info | build | rm) exit 0 ;;
run)
	case "$*" in
	*cat*) printf '4096\n1024\n%s\n' "${IN_USE:-1001}"; exit 0 ;;
	esac
	echo "$*" >>"$TMP_DIR/run"
	exit 0
	;;
esac
exit 0
SHDOCKER
chmod +x "$tmp/bin/docker"
export TMP_DIR=$tmp

# 64x40 is 2560 terminals: 3072 - 1001 = 2071 are free, so the preflight refuses and says how many.
status=0
PATH="$tmp/bin:$PATH" PAGE="$tmp/page" GRID=64x40 sh "$folder/native.sh" >"$tmp/out" 2>"$tmp/err" || status=$?
[ "$status" = 1 ] || fail "64x40 with 1001 PTYs in use exited with $status, want 1"
grep -q "2071" "$tmp/err" || fail "the refusal does not give the free count 2071: $(cat "$tmp/err")"
[ ! -e "$tmp/run" ] || fail "the run started although the PTYs do not fit"

# With nothing in use, the same grid fits and the run starts.
status=0
IN_USE=0 PATH="$tmp/bin:$PATH" PAGE="$tmp/page" GRID=64x40 sh "$folder/native.sh" >"$tmp/out" 2>"$tmp/err" || status=$?
[ "$status" = 0 ] || fail "64x40 with no PTY in use exited with $status: $(cat "$tmp/err")"
[ -e "$tmp/run" ] || fail "the run did not start"
echo "native tests passed"
