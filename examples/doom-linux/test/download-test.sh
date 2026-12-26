#!/bin/sh
# Tests of download in ../download.sh: an answer that does not have the expected SHA-256 is not
# kept as the file, and a file that does not match says how to get it again. Runs on a host with
# curl, sha256sum and python3, or in the image doom-linux-build:
#   sh examples/doom-linux/test/download-test.sh
set -eu
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/download-test.XXXXXX")
server=
cleanup() {
	[ -z "$server" ] || kill "$server" 2>/dev/null || true
	rm -rf "$tmp"
}
trap cleanup EXIT
fail() {
	echo "FAIL: $*" >&2
	exit 1
}

port=4503
mkdir -p "$tmp/www" "$tmp/out"
printf 'the file the page needs\n' >"$tmp/www/good.bin"
printf '<!doctype html><title>Not found</title>\n' >"$tmp/www/html.bin"
good=$(sha256sum "$tmp/www/good.bin" | cut -d' ' -f1)
python3 -I -m http.server "$port" --bind 127.0.0.1 --directory "$tmp/www" >"$tmp/server.log" 2>&1 &
server=$!
i=0
until curl -s -o /dev/null "http://127.0.0.1:$port/good.bin"; do
	i=$((i + 1))
	[ "$i" -lt 100 ] || fail "test server did not answer"
	sleep 0.1
done
base="http://127.0.0.1:$port"
. "$here/../download.sh"

# A file that arrives with the expected hash is kept.
download "$base/good.bin" "$good" "$tmp/out/good" >/dev/null 2>&1 || fail "the expected file was not downloaded"
[ -f "$tmp/out/good" ] || fail "the expected file is not in place"

# An HTML answer (HTTP 200, wrong content) is not kept, and a second run fetches the file again.
if download "$base/html.bin" "$good" "$tmp/out/page" >/dev/null 2>&1; then
	fail "a wrong answer was accepted"
fi
[ ! -e "$tmp/out/page" ] || fail "a wrong answer is kept as the file"
[ ! -e "$tmp/out/page.part" ] || fail "a wrong answer left its .part file"
download "$base/good.bin" "$good" "$tmp/out/page" >/dev/null 2>&1 ||
	fail "after a wrong answer the expected file cannot be downloaded"

# A file already in place with the wrong content: the message says how to get it again.
printf 'wrong\n' >"$tmp/out/stale"
if msg=$(download "$base/good.bin" "$good" "$tmp/out/stale" 2>&1); then
	fail "a file with the wrong hash was accepted"
fi
case $msg in
*remove*) ;;
*) fail "a file with the wrong hash said '$msg', want a hint to remove it" ;;
esac
echo "download tests passed"
