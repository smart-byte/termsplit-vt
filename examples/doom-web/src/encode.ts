/**
 * Split the 320×200 frame into independent ANSI streams of upper
 * half blocks with an OSC 4 palette.
 */
export class TileEncoder {
  /** Cells per pane. */
  readonly cols: number;
  readonly rows: number;
  /** First frame row shown: rows that do not divide evenly are cropped. */
  private readonly top: number;
  private readonly sent: Uint16Array;
  private palette = new Uint8Array(0);
  private out = new Uint8Array(1 << 20);
  private length = 0;

  constructor(
    readonly panesX: number,
    readonly panesY: number,
    private readonly width = 320,
    height = 200,
  ) {
    if (width % panesX) throw new RangeError(`${width} columns do not split into ${panesX}`);
    this.cols = width / panesX;
    this.rows = Math.floor(height / 2 / panesY);
    this.top = Math.floor((height - this.rows * 2 * panesY) / 4) * 2;
    // Last cell value sent per pane (top << 8 | bottom). Every pair is valid.
    this.sent = new Uint16Array(panesX * panesY * this.cols * this.rows);
  }

  get panes(): number {
    return this.panesX * this.panesY;
  }

  /** One ANSI chunk per pane, with only the cells that changed since the last call. */
  encode(frame: Uint8Array, palette: Uint8Array): { data: Uint8Array; offsets: Uint32Array } {
    this.length = 0;
    const offsets = new Uint32Array(this.panes + 1);
    const first = this.palette.length === 0;
    const recolor = first || !palette.every((v, i) => v === this.palette[i]);
    let colors: Uint8Array | undefined;
    if (recolor) {
      this.palette = palette.slice();
      colors = this.paletteSequence(palette);
    }
    const { cols, rows, width } = this;
    for (let pane = 0; pane < this.panes; pane++) {
      offsets[pane] = this.length;
      // Hide the cursor and stop autowrap, so writing the last column never scrolls.
      if (first) this.ascii("\x1b[?25l\x1b[?7l");
      if (colors) this.bytes(colors);
      const x0 = (pane % this.panesX) * cols;
      const y0 = this.top + Math.floor(pane / this.panesX) * rows * 2;
      const base = pane * cols * rows;
      let curRow = -1;
      let curCol = -1;
      let fg = -1;
      let bg = -1;
      for (let row = 0; row < rows; row++) {
        const above = (y0 + row * 2) * width + x0;
        for (let col = 0; col < cols; col++) {
          const top = frame[above + col];
          const bottom = frame[above + width + col];
          const value = (top << 8) | bottom;
          const cell = base + row * cols + col;
          if (!first && this.sent[cell] === value) continue;
          this.sent[cell] = value;
          if (row !== curRow) {
            this.csi(row + 1, col + 1, 0x48); // CUP
          } else if (col !== curCol) {
            this.csi(col - curCol, -1, 0x43); // CUF
          }
          if (top !== fg || bottom !== bg) {
            this.ascii("\x1b[");
            if (top !== fg) {
              this.ascii("38;5;");
              this.number(top);
              if (bottom !== bg) this.byte(0x3b);
            }
            if (bottom !== bg) {
              this.ascii("48;5;");
              this.number(bottom);
            }
            this.byte(0x6d);
            fg = top;
            bg = bottom;
          }
          this.byte(0xe2); // U+2580 UPPER HALF BLOCK
          this.byte(0x96);
          this.byte(0x80);
          curRow = row;
          curCol = col + 1;
        }
      }
    }
    offsets[this.panes] = this.length;
    return { data: this.out.slice(0, this.length), offsets };
  }

  /** OSC 4 in runs of 32 colours, so that no terminal gets one long OSC string. */
  private paletteSequence(palette: Uint8Array): Uint8Array {
    const hex = (v: number) => v.toString(16).padStart(2, "0");
    let osc = "";
    for (let i = 0; i < 256; i++) {
      if (i % 32 === 0) osc += `${i ? "\x1b\\" : ""}\x1b]4`;
      osc += `;${i};rgb:${hex(palette[i * 3])}/${hex(palette[i * 3 + 1])}/${hex(palette[i * 3 + 2])}`;
    }
    return new TextEncoder().encode(`${osc}\x1b\\`);
  }

  private csi(a: number, b: number, final: number): void {
    this.byte(0x1b);
    this.byte(0x5b);
    this.number(a);
    if (b >= 0) {
      this.byte(0x3b);
      this.number(b);
    }
    this.byte(final);
  }

  private number(n: number): void {
    if (n >= 100) this.byte(0x30 + Math.floor(n / 100));
    if (n >= 10) this.byte(0x30 + (Math.floor(n / 10) % 10));
    this.byte(0x30 + (n % 10));
  }

  private ascii(s: string): void {
    for (let i = 0; i < s.length; i++) this.byte(s.charCodeAt(i));
  }

  private bytes(b: Uint8Array): void {
    this.reserve(b.length);
    this.out.set(b, this.length);
    this.length += b.length;
  }

  private byte(b: number): void {
    if (this.length === this.out.length) this.reserve(1);
    this.out[this.length++] = b;
  }

  private reserve(n: number): void {
    if (this.length + n <= this.out.length) return;
    const next = new Uint8Array(Math.max(this.out.length * 2, this.length + n));
    next.set(this.out.subarray(0, this.length));
    this.out = next;
  }
}
