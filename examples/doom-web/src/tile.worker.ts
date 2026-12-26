/// <reference lib="webworker" />
import { getEngine, init, type TerminalCell, type VtTerminal } from "@termsplit/terminal/wasm";

type Start = { type: "start"; cols: number; rows: number; count: number };
type Frame = { type: "frame"; data: Uint8Array; offsets: Uint32Array };
let cols = 0;
let rows = 0;
const terms: VtTerminal[] = [];
export type Request = Start | Frame | { type: "snapshot"; terminal: number };
/** `ids` gives `cells[id - 1]` for every cell of the terminals that had output, zero for the others. */
export type Cells = { type: "cells"; cells: TerminalCell[]; ids: Uint32Array; work: number };
export type Reply =
  | Cells
  | { type: "ready"; count: number }
  | { type: "snapshot"; bytes: Uint8Array }
  | { type: "error"; error: string };
function reply(message: Reply, transfer: Transferable[] = []) {
  (self as DedicatedWorkerGlobalScope).postMessage(message, transfer);
}

// Intern after decoding. A hash collision must never substitute another
// terminal's glyph, decorations, default colors or resource IDs.
function same(a: TerminalCell, b: TerminalCell) {
  return (
    a.codepoint === b.codepoint &&
    a.flags === b.flags &&
    a.width === b.width &&
    a.fg_r === b.fg_r &&
    a.fg_g === b.fg_g &&
    a.fg_b === b.fg_b &&
    a.bg_r === b.bg_r &&
    a.bg_g === b.bg_g &&
    a.bg_b === b.bg_b &&
    a.fg_is_default === b.fg_is_default &&
    a.bg_is_default === b.bg_is_default &&
    a.grapheme_len === b.grapheme_len &&
    a.hyperlink_id === b.hyperlink_id &&
    a.ul_r === b.ul_r &&
    a.ul_g === b.ul_g &&
    a.ul_b === b.ul_b &&
    a.ul_colored === b.ul_colored
  );
}

async function start(s: Start) {
  await init();
  const vt = getEngine();
  cols = s.cols;
  rows = s.rows;
  for (let i = 0; i < s.count; i++)
    terms.push(vt.createTerminal(cols, rows, { scrollbackLimit: 1 }));
  reply({ type: "ready", count: terms.length });
}

function frame({ data, offsets }: Frame) {
  const started = performance.now();
  const table = new Map<number, number>();
  const cells: TerminalCell[] = [];
  const ids = new Uint32Array(terms.length * cols * rows);
  const base = offsets[0];
  for (let i = 0; i < terms.length; i++) {
    if (offsets[i] === offsets[i + 1]) continue;
    const term = terms[i];
    term.write(data.subarray(offsets[i] - base, offsets[i + 1] - base));
    let at = i * cols * rows;
    for (let y = 0; y < rows; y++) {
      const line = term.getLine(y)!;
      for (let x = 0; x < cols; x++) {
        const c = line[x];
        const k = (c.bg_r << 16) | (c.bg_g << 8) | c.bg_b;
        let id = table.get(k);
        if (id === undefined || !same(cells[id - 1], c)) {
          cells.push(c);
          id = cells.length;
          table.set(k, id);
        }
        ids[at++] = id;
      }
    }
    term.markClean();
  }
  reply({ type: "cells", cells, ids, work: performance.now() - started }, [ids.buffer]);
}

self.onmessage = async (e: MessageEvent<Request>) => {
  try {
    if (e.data.type === "start") await start(e.data);
    else if (e.data.type === "frame") frame(e.data);
    else reply({ type: "snapshot", bytes: terms[e.data.terminal].snapshot() });
  } catch (error) {
    reply({ type: "error", error: String(error) });
  }
};
