import type { IBuffer, IBufferRange } from "./interfaces";

/** Explicit OSC 8 spans own their cells, even when their label looks like a URL
 * or file path. Inferred providers must reject the whole overlapping match. */
export function rangeHasHyperlink(buffer: Pick<IBuffer, "getLine">, range: IBufferRange): boolean {
  for (let y = range.start.y; y <= range.end.y; y++) {
    const line = buffer.getLine(y);
    if (!line) continue;
    const start = y === range.start.y ? range.start.x : 0;
    const end = y === range.end.y ? Math.min(range.end.x, line.length - 1) : line.length - 1;
    for (let x = start; x <= end; x++) {
      if ((line.getCell(x)?.getHyperlinkId?.() ?? 0) > 0) return true;
    }
  }
  return false;
}
