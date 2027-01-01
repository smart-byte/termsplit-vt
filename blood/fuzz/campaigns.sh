#!/bin/bash
# Runs fuzzing campaigns in parallel for a fixed time and reports, per process, the seeds run, the
# calls they made, the processor time and the findings.
#
#   campaigns.sh PROCESSES MINUTES OUTDIR [STEPS]
#
# Environment: TSVT_FUZZ (the fuzzer binary, default ./tsvt-fuzz), FIRST (the first seed of process 0,
# default 1). Process p runs the seeds from FIRST + p * 100000000 on, in chunks of 200 seeds, until
# MINUTES have passed. Each finding is written to OUTDIR/pP/ as seed-N.plan, seed-N.min.plan and
# seed-N.test.blood. Every chunk that the time limit stops is reported with the last seed it finished,
# so nothing ends without a line. Exit 3 when there is a finding, or a campaign that ended for another
# reason than the time limit.
set -u
set -o pipefail

if [ $# -lt 3 ]; then
    echo "usage: campaigns.sh PROCESSES MINUTES OUTDIR [STEPS]" >&2
    exit 2
fi
procs=$1; minutes=$2; out=$3; steps=${4:-300}
bin=${TSVT_FUZZ:-./tsvt-fuzz}
first=${FIRST:-1}
case "$procs$minutes" in *[!0-9]*|"") echo "PROCESSES and MINUTES must be whole numbers" >&2; exit 2 ;; esac
[ -x "$bin" ] || { echo "no fuzzer binary at $bin (set TSVT_FUZZ)" >&2; exit 2; }
mkdir -p "$out" || exit 2
bin=$(cd "$(dirname "$bin")" && pwd)/$(basename "$bin")

# One process: runs chunks until the deadline and writes its summary to $dir/summary.txt.
run_process() {
    local p=$1 dir=$2
    local from=$(( first + p * 100000000 )) deadline=$(( $(date +%s) + minutes * 60 )) chunk
    mkdir -p "$dir"
    : > "$dir/log.txt"
    : > "$dir/time.txt"
    while [ "$(date +%s)" -lt "$deadline" ]; do
        local left=$(( deadline - $(date +%s) ))
        [ "$left" -gt 0 ] || break
        chunk=$(mktemp "$dir/chunk.XXXXXX")
        /usr/bin/time -p timeout -k 10 "$left" "$bin" campaign "$bin" "$from" 200 "$steps" "$dir" > "$chunk" 2> "$dir/chunk-time.txt"
        local rc=$?
        cat "$chunk" >> "$dir/log.txt"
        grep -E '^(user|sys) ' "$dir/chunk-time.txt" >> "$dir/time.txt"
        local last
        last=$(grep -E '^seed=[0-9]+ ' "$chunk" | tail -1 | sed -E 's/^seed=([0-9]+) .*/\1/')
        rm -f "$chunk" "$dir/chunk-time.txt"
        if [ -n "$last" ]; then from=$(( last + 1 )); fi
        if [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; then
            echo "process $p: time limit reached after seed ${last:-none}" >> "$dir/notes.txt"
            break
        elif [ "$rc" -ne 0 ]; then
            echo "process $p: campaign exit $rc after seed ${last:-none}; continuing at $from" >> "$dir/notes.txt"
            [ -n "$last" ] || break
        fi
    done
    awk -v p="$p" '
        /^seed=/ { seeds++; for (i = 1; i <= NF; i++) { if ($i ~ /^calls=/) { split($i, a, "="); calls += a[2] } } }
        /^seed=[0-9]+ failed/ { findings++ }
        /^user / { user += $2 }
        /^sys / { sys += $2 }
        END { printf "process %s: seeds=%d calls=%d findings=%d cpu_user=%.1fs cpu_sys=%.1fs\n", p, seeds, calls, findings, user, sys }
    ' "$dir/log.txt" "$dir/time.txt" > "$dir/summary.txt"
}

start=$(date +%s)
pids=()
for ((p = 0; p < procs; p++)); do
    dir="$out/p$p"
    run_process "$p" "$dir" &
    pids+=($!)
done
echo "started $procs processes for $minutes minutes each; output in $out"
for ((p = 0; p < procs; p++)); do
    wait "${pids[$p]}"
    cat "$out/p$p/summary.txt" 2>/dev/null || echo "process $p: no summary"
    [ -f "$out/p$p/notes.txt" ] && cat "$out/p$p/notes.txt"
done

# Totals over all processes; the findings with their seed and kind.
cat "$out"/p*/log.txt | awk '
    /^seed=/ { seeds++; for (i = 1; i <= NF; i++) { if ($i ~ /^calls=/) { split($i, a, "="); calls += a[2] } } }
    /^seed=[0-9]+ failed/ { findings++; print "finding: " $0 }
    END { printf "total: processes=%d seeds=%d calls=%d findings=%d\n", '"$procs"', seeds, calls, findings }
'
cat "$out"/p*/time.txt | awk '
    /^user / { user += $2 }
    /^sys / { sys += $2 }
    END { printf "cpu: user=%.1fs sys=%.1fs total=%.2f hours\n", user, sys, (user + sys) / 3600 }
'
echo "wall: $(( ($(date +%s) - start) / 60 )) minutes"
if grep -qE '^seed=[0-9]+ failed' "$out"/p*/log.txt || grep -qs 'campaign exit' "$out"/p*/notes.txt; then exit 3; fi
