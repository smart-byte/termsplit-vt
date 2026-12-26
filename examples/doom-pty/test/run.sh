#!/bin/sh
# Tests of relay, tab, wall, doom's key input and the ptys benchmark: relay's handling of a frame
# file without a period, tab's input and its end of input, wall's answers to oversized requests
# and run commands, its redirect from / to the page in server mode, its wait for a frame file,
# doom.c's key ring with doomgeneric's engine, and ptys' arguments. wall, tab and ptys need PTYs
# and run on Linux only, so the tests run in a Linux container with the folders named below:
#
#   docker run --rm -v "$PWD/examples/doom-pty:/src:ro" -v "$PWD/examples/doom-linux:/doom-linux:ro" \
#     -v doom-linux-work:/work:ro -e DOOMGENERIC=/work/src/doomgeneric/doomgeneric \
#     doom-linux-build sh /src/test/run.sh
#
# Programs are built with AddressSanitizer and UBSan; a sanitizer report fails the test.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
src=$(dirname "$here")
tmp=$(mktemp -d "${TMPDIR:-/tmp}/doom-pty-test.XXXXXX")
pid=
cleanup() {
	[ -z "$pid" ] || kill "$pid" 2>/dev/null || true
	rm -rf "$tmp"
}
trap cleanup EXIT
cc="${CC:-cc} -std=gnu11 -g -O1 -Wall -Wextra -Werror -fsanitize=address,undefined -fno-sanitize-recover=all -I $src"

$cc -D_DEFAULT_SOURCE "$src/relay.c" -o "$tmp/relay"
$cc "$here/mkframes.c" -o "$tmp/mkframes"
$cc "$src/wall.c" -o "$tmp/wall" -lpthread
$cc "$here/tab-test.c" -o "$tmp/tab-test"

fail() {
	echo "FAIL: $*" >&2
	exit 1
}

# relay: a frame file whose period is zero is not used, so relay prints nothing.
"$tmp/mkframes" "$tmp/no-period" 0 1
status=0
timeout 2 "$tmp/relay" "$tmp/no-period" 4 4 0 0 4 4 >"$tmp/out" 2>"$tmp/err" || status=$?
[ "$status" = 124 ] || fail "relay with a zero period exited with $status"
[ ! -s "$tmp/err" ] || fail "relay with a zero period reported: $(cat "$tmp/err")"
[ ! -s "$tmp/out" ] || fail "relay with a zero period drew a picture"

# relay: with a period it draws the picture.
"$tmp/mkframes" "$tmp/frame" 28571428 1
status=0
timeout 2 "$tmp/relay" "$tmp/frame" 4 4 0 0 4 4 >"$tmp/out" 2>"$tmp/err" || status=$?
[ "$status" = 124 ] || fail "relay with a period exited with $status: $(cat "$tmp/err")"
[ -s "$tmp/out" ] || fail "relay with a period drew nothing"

# relay: a frame published an hour ahead does not hold back the next frame (the title sequence
# carries the frame number), and a frame published now is drawn at once as the control.
"$tmp/mkframes" "$tmp/ahead" 28571428 1 future
( sleep 1; "$tmp/mkframes" "$tmp/ahead" 28571428 2 future ) &
bumper=$!
status=0
timeout 4 "$tmp/relay" "$tmp/ahead" 4 4 0 0 4 4 >"$tmp/ahead.out" 2>"$tmp/ahead.err" || status=$?
wait "$bumper"
[ "$status" = 124 ] || fail "relay with a frame an hour ahead exited with $status: $(cat "$tmp/ahead.err")"
grep -aq ']2;2:' "$tmp/ahead.out" || fail "relay with a frame an hour ahead did not draw frame 2"
"$tmp/mkframes" "$tmp/now" 28571428 1
( sleep 1; "$tmp/mkframes" "$tmp/now" 28571428 2 ) &
bumper=$!
status=0
timeout 4 "$tmp/relay" "$tmp/now" 4 4 0 0 4 4 >"$tmp/now.out" 2>"$tmp/now.err" || status=$?
wait "$bumper"
[ "$status" = 124 ] || fail "relay with a current frame exited with $status: $(cat "$tmp/now.err")"
grep -aq ']2;2:' "$tmp/now.out" || fail "relay with a current frame did not draw frame 2"

# tab: input that cannot be a command fails with a message, a complete command
# that arrives in two reads is kept, and the end of the input ends the process.
tab_case() {
	name=$1
	status=0
	timeout 5 "$tmp/tab-test" "$name" >"$tmp/tab.out" 2>"$tmp/tab.err" </dev/null || status=$?
	[ "$status" != 124 ] || fail "tab $name did not end (spins)"
	[ "$status" = "$2" ] || fail "tab $name exited with $status, want $2: $(cat "$tmp/tab.err")"
	if [ "$2" = 0 ]; then
		[ "$(tail -n 1 "$tmp/tab.out")" = ok ] || fail "tab $name printed '$(tail -n 1 "$tmp/tab.out")', want ok"
	else
		grep -q "^tab: $3" "$tmp/tab.err" || fail "tab $name said '$(cat "$tmp/tab.err")', want 'tab: $3'"
	fi
}
tab_case play-eof 1 "input ended"
tab_case input-eof 1 "input ended"
tab_case run-too-long 1 "invalid command 114"
tab_case typed-too-big 1 "command 116 does not fit"
tab_case typed-in-two-reads 0
tab_case typed-whole 0
tab_case typed-full 0
tab_case typed-burst 0
tab_case cycle-bound 0

# relay: a tile that does not fit the image is refused, also when the sum of its origin and width
# would overflow.
status=0
timeout 2 "$tmp/relay" "$tmp/frame" 320 200 1 0 2147483647 1 >/dev/null 2>"$tmp/err" || status=$?
[ "$status" = 2 ] || fail "relay with an overflowing width exited with $status, want 2"

# relay: a frame file that never appears is an error after the wait, not a wait without end.
$cc -DRELAY_WAIT_NS=1000000000ull -D_DEFAULT_SOURCE "$src/relay.c" -o "$tmp/relay-short"
status=0
timeout 5 "$tmp/relay-short" "$tmp/missing" 4 4 0 0 4 4 >/dev/null 2>"$tmp/err" || status=$?
[ "$status" = 1 ] || fail "relay without a frame file exited with $status, want 1 (124 = waited)"
grep -q "^relay: " "$tmp/err" || fail "relay without a frame file said '$(cat "$tmp/err")'"

# doom: the key input, with doomgeneric's engine from the pinned tree (DOOMGENERIC is its folder
# with the Makefile; the build volume holds it at /work/src/doomgeneric/doomgeneric).
: "${DOOMGENERIC:?set DOOMGENERIC to the doomgeneric folder with its Makefile}"
dg_sources=$(sed -n 's/^SRC_DOOM = //p' "$DOOMGENERIC/Makefile" | tr -d '\r' | tr -s ' \t' '\n' |
	sed '/^doomgeneric_.*\.o$/d; /\.o$/!d; s|\.o$|.c|' | sed "s|^|$DOOMGENERIC/|")
dg_defines="-std=gnu99 -DNORMALUNIX -DLINUX -D_DEFAULT_SOURCE -DDOOMGENERIC_RESX=320 -DDOOMGENERIC_RESY=200"
objects=
for f in $dg_sources; do
	o="$tmp/$(basename "$f").o"
	${CC:-cc} $dg_defines -w -g -O1 -fsanitize=address,undefined -fno-sanitize-recover=all -c "$f" -o "$o"
	objects="$objects $o"
done
# shellcheck disable=SC2086
$cc $dg_defines -I "$DOOMGENERIC" "$here/doom-test.c" $objects -o "$tmp/doom-test"
[ "$(timeout 10 "$tmp/doom-test")" = ok ] || fail "doom key input: status $? (3: a far writer kept it going, 4/5: wrong key, 7-10: mouse)"

# ptys: its arguments are checked, and a short run completes. Needs doom-linux mounted at /doom-linux.
ptys_src=/doom-linux/user/ptys.c
[ -f "$ptys_src" ] || fail "mount examples/doom-linux at /doom-linux for the ptys test"
$cc "$ptys_src" -o "$tmp/ptys"
for args in "0 1 8" "4 1 0" "1000001 1 8"; do
	status=0
	timeout 20 "$tmp/ptys" $args >"$tmp/ptys.out" 2>&1 </dev/null || status=$?
	[ "$status" = 2 ] || fail "ptys $args exited with $status, want 2 (124 = did not end)"
done
# The buffers of ptys are freed by the exit of the process, so leaks are not checked for this run.
status=0
ASAN_OPTIONS=detect_leaks=0 NORMAL=1 timeout 60 "$tmp/ptys" 16 1 8 >"$tmp/ptys.out" 2>&1 </dev/null || status=$?
[ "$status" = 0 ] || fail "ptys 16 1 8 exited with $status: $(cat "$tmp/ptys.out")"
grep -q "^round 0:" "$tmp/ptys.out" || fail "ptys 16 1 8 printed no round"

# wall: a frame file without Doom's header is an error after a while, not a wait without end.
head -c 1000000 /dev/zero >"$tmp/no-header"
status=0
timeout 20 "$tmp/wall" -frames "$tmp/no-header" -web "$tmp/web" -port 4501 -grid 1x1 -lanes 1 >"$tmp/nh.out" 2>"$tmp/nh.err" </dev/null || status=$?
[ "$status" = 1 ] || fail "wall without a header exited with $status, want 1 (124 = waited)"
grep -q "wall: .*no header from Doom" "$tmp/nh.err" || fail "wall without a header said '$(cat "$tmp/nh.err")'"

# wall: a Content-Length beyond the buffer is refused before anything is read,
# and a request whose body is short waits for the rest.
"$tmp/mkframes" "$tmp/wall-frames" 28571428 1
mkdir -p "$tmp/web"
printf '<!doctype html><title>test</title>\n' >"$tmp/web/index.html"
port=4500
"$tmp/wall" -frames "$tmp/wall-frames" -web "$tmp/web" -port "$port" -grid 1x1 -lanes 1 >"$tmp/wall.log" 2>&1 &
pid=$!
i=0
until curl -s -o /dev/null "http://localhost:$port/" 2>/dev/null; do
	i=$((i + 1))
	[ "$i" -lt 100 ] || fail "wall did not answer: $(cat "$tmp/wall.log")"
	sleep 0.1
done
keys() { "$tmp/mkframes" keys "$tmp/wall-frames" | cut -d' ' -f1; }
turned() { "$tmp/mkframes" keys "$tmp/wall-frames" | cut -d' ' -f2; }
host="Host: localhost:$port"
site="Sec-Fetch-Site: same-origin"

location=$(curl -s -D - -o /dev/null "http://localhost:$port/" | tr -d '\r' | sed -n 's/^[Ll]ocation: //p')
[ "$location" = "/index.html?server" ] || fail "/ redirects to '$location', want /index.html?server"

before=$(keys)
code=$(curl -s -o /dev/null -w '%{http_code}' -H "$host" -H "$site" \
	-H "Content-Length: 18446744073709551615" --data-binary "$(printf 'k\001A')" "http://localhost:$port/input")
[ "$code" = 413 ] || fail "oversized Content-Length answered $code, want 413"
[ "$(keys)" = "$before" ] || fail "oversized Content-Length queued a key press"

code=$(curl -s -o /dev/null -w '%{http_code}' -H "$host" -H "$site" \
	--data-binary "$(printf 'k\001A')" "http://localhost:$port/input")
[ "$code" = 204 ] || fail "complete key command answered $code, want 204"
[ "$(keys)" = "$((before + 1))" ] || fail "complete key command did not queue one key press"

# wall: mouse movements add up, and to the left they are negative.
for move in 'l\005\000' 'l\366\377'; do
	printf "$move" >"$tmp/move"
	code=$(curl -s -o /dev/null -w '%{http_code}' -H "$host" -H "$site" --data-binary "@$tmp/move" "http://localhost:$port/input")
	[ "$code" = 204 ] || fail "mouse movement answered $code, want 204"
done
[ "$(turned)" = -5 ] || fail "movements of 5 and -10 add up to $(turned), want -5"

# wall: a run command longer than its 255 characters is refused, a typed line of a page's size is accepted.
printf 'r\000\000\054\001%0300d' 0 >"$tmp/run"
code=$(curl -s -o /dev/null -w '%{http_code}' -H "$host" -H "$site" --data-binary "@$tmp/run" "http://localhost:$port/input")
[ "$code" = 400 ] || fail "run command of 300 bytes answered $code, want 400"
printf 't\000\000\000\004%1024s' x >"$tmp/typed"
code=$(curl -s -o /dev/null -w '%{http_code}' -H "$host" -H "$site" --data-binary "@$tmp/typed" "http://localhost:$port/input")
[ "$code" = 204 ] || fail "typed line of 1024 bytes answered $code, want 204"

status=0
curl -s -m 2 -o /dev/null -H "$host" -H "$site" -H "Content-Length: 5" --data-binary "m" \
	"http://localhost:$port/input" || status=$?
[ "$status" = 28 ] || fail "short body answered before the rest arrived (curl exit $status)"

# wall: the port it listens on is the one it prints, and the PTY route takes only numbers.
grep -q "^listening on port $port\$" "$tmp/wall.log" || fail "wall printed '$(head -n 1 "$tmp/wall.log")', want the port it listens on"
code=$(curl -s -o /dev/null -w '%{http_code}' -H "$host" -H "$site" "http://localhost:$port/pty/abc")
[ "$code" = 404 ] || fail "/pty/abc answered $code, want 404"

# wall: a terminal whose program does not read takes only part of a 64 KiB command at once (the
# kernel's buffer is full), and the rest waits. After 4 MiB there is no more room to wait, and the
# request says so.
printf 't\000\000\377\377%65535s' x >"$tmp/burst"
code=$(curl -s -o /dev/null -w '%{http_code}' -H "$host" -H "$site" --data-binary "@$tmp/burst" "http://localhost:$port/input")
[ "$code" = 204 ] || fail "a 64 KiB typed command into a terminal that does not read answered $code, want 204"
for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do cat "$tmp/burst"; done >"$tmp/bursts"
for want in 204 204 204 204 400; do
	code=$(curl -s -o /dev/null -w '%{http_code}' -H "$host" -H "$site" --data-binary "@$tmp/bursts" "http://localhost:$port/input")
	[ "$code" = "$want" ] || fail "typed input beyond what a terminal takes answered $code, want $want"
done

# wall: an acknowledgement that names a message not yet sent is ignored, so it cannot stop the
# stream; the stream still stops after two messages without a valid acknowledgement.
python3 -I - "$port" "$tmp/wall-frames" "$tmp/mkframes" <<'PYTEST' || fail "wall stream acknowledgements (see the message above)"
import socket, struct, subprocess, sys, time
port, frames, mkframes = int(sys.argv[1]), sys.argv[2], sys.argv[3]
host = f"localhost:{port}"

def bump(seq):
    subprocess.run([mkframes, frames, "28571428", str(seq)], check=True)

def ack(number):
    body = b"a" + struct.pack("<HH", number & 0xFFFF, number >> 16)
    head = (f"POST /input HTTP/1.1\r\nHost: {host}\r\nSec-Fetch-Site: same-origin\r\n"
            f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n").encode()
    with socket.create_connection(("127.0.0.1", port), timeout=5) as s:
        s.sendall(head + body)
        reply = s.recv(64)
    if not reply.startswith(b"HTTP/1.1 204"):
        sys.exit(f"acknowledgement {number} answered {reply[:12]!r}, want 204")

def received(sock, seconds):
    got, end = 0, time.time() + seconds
    while time.time() < end:
        try:
            chunk = sock.recv(65536)
        except socket.timeout:
            continue
        if not chunk:
            break
        got += len(chunk)
    return got

bump(1)
stream = socket.create_connection(("127.0.0.1", port), timeout=0.2)
stream.sendall(f"GET /stream HTTP/1.1\r\nHost: {host}\r\nSec-Fetch-Site: same-origin\r\n\r\n".encode())
if received(stream, 3) == 0:
    sys.exit("the stream sent nothing for frame 1")
ack(1000)
bump(2)
if received(stream, 3) == 0:
    sys.exit("an acknowledgement above the last message stopped the stream")
bump(3)
if received(stream, 2) != 0:
    sys.exit("the stream sent a third message without an acknowledgement")
ack(2)
bump(4)
if received(stream, 3) == 0:
    sys.exit("the stream did not go on after the acknowledgement of message 2")
stream.close()
PYTEST

# wall: a viewer that stops acknowledging is disconnected after a while, so the stream does not wait for it forever.
python3 -I - "$port" "$tmp/wall-frames" "$tmp/mkframes" <<'PYTEST' || fail "wall stream stall (see the message above)"
import socket, subprocess, sys, time
port, frames, mkframes = int(sys.argv[1]), sys.argv[2], sys.argv[3]
host = f"localhost:{port}"

def bump(seq):
    subprocess.run([mkframes, frames, "28571428", str(seq)], check=True)

def received(sock, seconds):
    got, end = 0, time.time() + seconds
    while time.time() < end:
        try:
            chunk = sock.recv(65536)
        except socket.timeout:
            continue
        if not chunk:
            break
        got += len(chunk)
    return got

bump(10)
stalled = socket.create_connection(("127.0.0.1", port), timeout=0.5)
stalled.sendall(f"GET /stream HTTP/1.1\r\nHost: {host}\r\nSec-Fetch-Site: same-origin\r\n\r\n".encode())
if received(stalled, 3) == 0:
    sys.exit("the stream sent nothing for frame 10")
bump(11)
if received(stalled, 3) == 0:
    sys.exit("the stream sent nothing for frame 11")
bump(12)
started = time.time()
closed = False
while time.time() - started < 25:
    try:
        if stalled.recv(65536) == b"":
            closed = True
            break
    except socket.timeout:
        continue
if not closed:
    sys.exit("a viewer that does not acknowledge stayed connected for 25 s")
stalled.close()
PYTEST

# wall: the connections are limited, and an idle one is closed after a while.
python3 -I - "$port" "$pid" <<'PY' || fail "wall connections (see the message above)"
import socket, sys, time
port, pid = int(sys.argv[1]), int(sys.argv[2])

def threads():
    with open(f"/proc/{pid}/status") as f:
        return int(next(line for line in f if line.startswith("Threads:")).split()[1])

held = []
for _ in range(300):
    try:
        held.append(socket.create_connection(("127.0.0.1", port), timeout=5))
    except OSError:
        break
time.sleep(0.5)
if threads() > 96:
    sys.exit(f"{threads()} threads for {len(held)} connections, want at most 96")
for s in held:
    s.close()

idle = socket.create_connection(("127.0.0.1", port), timeout=30)
started = time.time()
try:
    data = idle.recv(1)
except socket.timeout:
    sys.exit("an idle connection stayed open for 30 s")
if data != b"" or time.time() - started > 20:
    sys.exit("an idle connection was not closed by the server")
PY
[ ! -s "$tmp/wall.log" ] || [ -z "$(grep -i sanitizer "$tmp/wall.log" || true)" ] || fail "wall: $(cat "$tmp/wall.log")"
echo "doom-pty tests passed"
