/**
 * Example: drive `@termsplit/terminal` from a custom `IStateSource`, without
 * WebAssembly or the frame protocol.
 */

import { Terminal, type IStateSource, type RGB, type TerminalCell } from "@termsplit/terminal";

function blankCell(fg: RGB, bg: RGB): TerminalCell {
  return {
    codepoint: 0x20,
    fg_r: fg.r,
    fg_g: fg.g,
    fg_b: fg.b,
    bg_r: bg.r,
    bg_g: bg.g,
    bg_b: bg.b,
    flags: 0,
    width: 1,
    hyperlink_id: 0,
    grapheme_len: 0,
  };
}

class ClockStateSource implements IStateSource {
  private readonly cols: number;
  private readonly rows: number;
  private readonly fg: RGB = { r: 230, g: 227, b: 220 };
  private readonly bg: RGB = { r: 17, g: 19, b: 23 };
  private readonly grid: TerminalCell[][];
  private readonly listeners = new Set<() => void>();
  private dirty = new Set<number>();
  private full = true;

  constructor(cols = 48, rows = 8) {
    this.cols = cols;
    this.rows = rows;
    this.grid = Array.from({ length: rows }, () =>
      Array.from({ length: cols }, () => blankCell(this.fg, this.bg)),
    );
  }

  setLine(row: number, text: string, color: RGB = this.fg): void {
    if (row < 0 || row >= this.rows) return;
    const cells = this.grid[row];
    for (let x = 0; x < this.cols; x++) {
      const ch = text.charCodeAt(x);
      cells[x] = {
        ...blankCell(color, this.bg),
        codepoint: Number.isNaN(ch) ? 0x20 : ch,
      };
    }
    this.dirty.add(row);
    for (const listener of this.listeners) listener();
  }

  getDimensions() {
    return { cols: this.cols, rows: this.rows };
  }
  getCursor() {
    return { x: 0, y: 0, visible: false, blinking: false, style: "block" as const };
  }
  getLine(y: number) {
    return this.grid[y] ?? null;
  }
  getGraphemeString(row: number, col: number) {
    const cp = this.grid[row]?.[col]?.codepoint ?? 0x20;
    return String.fromCodePoint(cp);
  }
  isRowDirty(y: number) {
    return this.full || this.dirty.has(y);
  }
  needsFullRedraw() {
    return this.full;
  }
  clearDirty() {
    this.full = false;
    this.dirty.clear();
  }
  getScrollbackLength() {
    return 0;
  }
  getScrollbackLine() {
    return null;
  }
  peekScrollbackLine() {
    return null;
  }
  async prefetchScrollback() {}
  onRenderInvalidated(listener: () => void) {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }
  getScrollbackGraphemeString() {
    return " ";
  }
  isRowWrapped() {
    return false;
  }
  isScrollbackRowWrapped() {
    return false;
  }
  getHyperlinkUri() {
    return null;
  }
  getScrollbackHyperlinkUri() {
    return null;
  }
  getHyperlinkUriById() {
    return null;
  }
  getColors() {
    return { foreground: this.fg, background: this.bg };
  }
  getMode() {
    return false;
  }
  isAlternateScreen() {
    return false;
  }
  hasMouseTracking() {
    return false;
  }
  hasButtonMotionMouse() {
    return false;
  }
  hasAnyMotionMouse() {
    return false;
  }
  isX10Mouse() {
    return false;
  }
  hasBracketedPaste() {
    return false;
  }
  hasFocusEvents() {
    return false;
  }
}

const source = new ClockStateSource(48, 8);
source.setLine(1, "Custom IStateSource (no WASM, no producer)", { r: 237, g: 167, b: 141 });
source.setLine(3, "Renderer reads straight from your own buffer.");

const term = new Terminal({
  state: source,
  cols: 48,
  rows: 8,
  renderer: "webgpu",
  theme: { background: "#111317", foreground: "#e6e3dc" },
});
term.open(document.querySelector<HTMLElement>("#terminal")!);

const timer = window.setInterval(() => {
  source.setLine(5, `UTC: ${new Date().toISOString()}`, { r: 134, g: 239, b: 172 });
}, 250);

window.addEventListener("pagehide", () => {
  clearInterval(timer);
  term.dispose();
});
