#!/bin/bash
# Compares the state that the fuzzer's plans leave in the Blood engine, the C library and the
# browser module. Every plan runs through `state` (Blood), `plan_runner --state` (C) and
# `plan_runner.mjs --state` (browser module, Node); the snapshots in hex must be equal.
#
#   cross_check.sh FUZZ_BIN PLAN_DIR PLAN_RUNNER_C_BIN WASM_MODULE_DIR
#
# PLAN_DIR holds plan files (*.plan, see `tsvt-fuzz gen`). The C runner binary is built by build_c.sh;
# the module directory holds termsplit_vt_wasm.js and termsplit_vt_wasm_bg.wasm. CROSS_OUT names an
# empty scratch directory for the outputs. Prints the counts; exit 0 when the plans agree, 3 when one
# differs.
set -u
if [ $# -ne 4 ]; then
    echo "usage: cross_check.sh FUZZ_BIN PLAN_DIR PLAN_RUNNER_C_BIN WASM_MODULE_DIR" >&2
    exit 2
fi
fuzz=$1; plans=$2; cbin=$3; wasm=$4
here=$(cd "$(dirname "$0")" && pwd)
[ -x "$fuzz" ] && [ -x "$cbin" ] || { echo "missing binary" >&2; exit 2; }
[ -d "$plans" ] || { echo "no plan directory $plans" >&2; exit 2; }
out=${CROSS_OUT:?set CROSS_OUT to an empty scratch directory}
mkdir -p "$out" || exit 2
list=$(ls "$plans"/*.plan 2>/dev/null)
[ -n "$list" ] || { echo "no plans in $plans" >&2; exit 2; }
n=0
for p in $list; do
    n=$((n + 1))
    timeout 120 "$fuzz" state "$p" > "$out/$n.blood" 2> "$out/$n.blood.err" || echo "blood state exit $? on $p" >&2
done
timeout 1200 "$cbin" --state $list > "$out/c.txt" 2> "$out/c.err" || echo "C runner exit $?" >&2
timeout 1200 node "$here/wasm/plan_runner.mjs" --module "$wasm" --state $list > "$out/wasm.txt" 2> "$out/wasm.err" || echo "module runner exit $?" >&2
same=0; same_two=0; differ=0; unsupported=0
i=0
for p in $list; do
    i=$((i + 1))
    b=$(cat "$out/$i.blood")
    c=$(sed -n "${i}p" "$out/c.txt")
    w=$(sed -n "${i}p" "$out/wasm.txt")
    if [ "$w" = "unsupported" ]; then
        unsupported=$((unsupported + 1))
        if [ "$b" = "$c" ]; then same_two=$((same_two + 1)); else differ=$((differ + 1)); echo "differ: $p blood and C"; fi
    elif [ "$b" = "$c" ] && [ "$b" = "$w" ]; then
        same=$((same + 1))
    else
        differ=$((differ + 1))
        echo "differ: $p blood=${#b} c=${#c} wasm=${#w}"
        echo "$p" >> "$out/differ.txt"
    fi
done
echo "plans=$n same_all_three=$same same_blood_c=$same_two module_unsupported=$unsupported differ=$differ out=$out"
[ "$differ" -eq 0 ] || exit 3
exit 0
