#!/usr/bin/env python3
"""Makes the tiny engine for the fuzzer: tiny_engine.py TSVT_DIR OUT_DIR [SHIFT].

TSVT_DIR is the `tsvt` package of the engine. OUT_DIR receives a copy in which the rare moments are
common: pages hold 2 rows (2 ** SHIFT, default 1), buffers are exactly as large as needed, style,
link and cluster limits are reached at once, the event limit is 2 and the reply limit is 1 byte.
Build the fuzzer against the copy (`workspace.blood` with `tsvt` replaced) and pass it as TSVT_FUZZ.

Each edit must match the engine exactly once; the script stops at the first edit that does not, so
an engine that changed is reported instead of tested half-way. Nothing that a caller sees may differ
between the two engines.
"""
import pathlib
import shutil
import sys

EDITS = [
    ("history.blood",
     "    let shift: u64 = 4\n    while shift < 10 && (1u64 << shift) < rows { shift += 1 }\n",
     "    let shift: u64 = SHIFT\n"),
    ("history.blood",
     "    let whole = need * ((1u64 << h.shift) + visible) / (h.base + visible + 1)\n"
     "    std.num.max(need + need / 2, std.num.min(need * 2, whole + whole / 16))\n",
     "    need + 0 * (h.base + visible)\n"),
    ("history.blood",
     "std.buf.filled<u8>(page_room(h, visible, need), 0)",
     "std.buf.filled<u8>(std.num.max(h.page.text.len(), page_room(h, visible, need)), 0)"),
    ("history.blood",
     "grown(h.page.words, h.page.words_end, page_room(h, visible, need))",
     "grown(h.page.words, h.page.words_end, std.num.max(h.page.words.len(), page_room(h, visible, need)))"),
    ("terminal.blood",
     "priv fn style_limit_min(cells: u64) -> u64 { std.num.min(STYLE_LIMIT_MIN, 4 + cells * 2) }",
     "priv fn style_limit_min(cells: u64) -> u64 { cells * 0 }"),
    ("terminal.blood",
     "std.num.max(style_limit_min(t.cols * t.rows), t.styles.live * 2)",
     "std.num.max(style_limit_min(t.cols * t.rows), t.styles.live + 1)"),
    ("terminal.blood",
     "    if s.history.page.clusters.len() + count <= s.history.cluster_limit { return true }\n",
     ""),
    ("links.blood",
     "priv const LINK_LIMIT_MIN: u64 = 1024",
     "priv const LINK_LIMIT_MIN: u64 = 1"),
    ("links.blood",
     "t.links.limit = std.num.max(LINK_LIMIT_MIN, t.links.live * 2)",
     "t.links.limit = std.num.max(LINK_LIMIT_MIN, t.links.live + 1)"),
    ("lines.blood",
     "priv const LINES_MAX: u64 = 128",
     "priv const LINES_MAX: u64 = 3"),
    ("events.blood",
     "priv const EVENT_LIMIT: u64 = 1024",
     "priv const EVENT_LIMIT: u64 = 2"),
    ("events.blood",
     "priv const REPLY_LIMIT: u64 = 0x10_0000",
     "priv const REPLY_LIMIT: u64 = 1"),
    ("feed.blood",
     "priv const WORK_LIMIT: u64 = 10_000_000",
     "priv const WORK_LIMIT: u64 = 1"),
]


def main() -> int:
    if len(sys.argv) not in (3, 4):
        print("usage: tiny_engine.py TSVT_DIR OUT_DIR [SHIFT]", file=sys.stderr)
        return 2
    src = pathlib.Path(sys.argv[1])
    out = pathlib.Path(sys.argv[2])
    shift = sys.argv[3] if len(sys.argv) == 4 else "1"
    if out.exists():
        shutil.rmtree(out)
    shutil.copytree(src, out, ignore=shutil.ignore_patterns(".blood", "package.lock", "tmp"))
    for name, old, new in EDITS:
        if name == "history.blood" and "SHIFT" in new:
            new = new.replace("SHIFT", shift)
        path = out / name
        text = path.read_text(encoding="utf-8")
        found = text.count(old)
        if found != 1:
            print(f"{name}: expected one match, found {found}: {old[:70]!r}", file=sys.stderr)
            return 1
        path.write_text(text.replace(old, new), encoding="utf-8")
    print(f"tiny engine written to {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
