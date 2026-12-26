#!/bin/sh
# Inside the build image: builds doomgeneric's engine and doom.c with
# UndefinedBehaviorSanitizer (recover mode) and runs the scenarios of ubsan.sh.
# Reports go to /out/ubsan-NAME.PID, the exit status of each run to /out/status.
set -u
export PATH=/usr/local/bin:$PATH
dg=/work/src/doomgeneric/doomgeneric
tmp=$(mktemp -d /tmp/ubsan.XXXXXX)
defs="-std=gnu99 -DNORMALUNIX -DLINUX -D_DEFAULT_SOURCE -DDOOMGENERIC_RESX=320 -DDOOMGENERIC_RESY=200"
san="-fsanitize=undefined -fsanitize-recover=undefined"
srcs=$(sed -n 's/^SRC_DOOM = //p' "$dg/Makefile" | tr -d '\r' | tr -s ' \t' '\n' |
	sed '/^doomgeneric_.*\.o$/d; /\.o$/!d; s|\.o$|.c|' | sed "s|^|$dg/|")
objs=
for f in $srcs; do
	o="$tmp/$(basename "$f").o"
	gcc $defs $san -w -g -O1 -I "$dg" -c "$f" -o "$o" || exit 1
	objs="$objs $o"
done
gcc $defs $san -w -g -O1 -I "$dg" -I /doom-pty /doom-pty/doom.c $objs -o "$tmp/doom" -lm || exit 1
cd "$tmp"
run() {
	name=$1
	limit=$2
	shift 2
	status=0
	UBSAN_OPTIONS=print_stacktrace=0:log_path=/out/ubsan-$name timeout "$limit" ./doom \
		-frames "$tmp/frames" -fps 0 -iwad /wad/freedoom1.wad "$@" \
		>"/out/$name.stdout" 2>"/out/$name.stderr" || status=$?
	echo "$name exit $status" >>/out/status
}
rm -f /out/status
# A timedemo ends with I_Error (status 255); a map runs until the time limit (status 124).
for demo in demo1 demo2 demo3 demo4; do
	run "$demo" 900 -timedemo "$demo"
done
for ep in 1 2 3 4; do
	for map in 1 2 3 4 5 6 7 8 9; do
		run "E${ep}M${map}" 15 -warp "$ep" "$map"
	done
done
echo done >>/out/status
