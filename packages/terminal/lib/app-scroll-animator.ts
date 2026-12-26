/**
 * Animate scrolls performed by full-screen apps (Codex, less, vim).
 *
 * The app owns its content and redraws whole rows, so the terminal cannot
 * render it between rows. Right after the user scrolls such an app, this
 * detects the band of rows the app moved by a whole number of rows and glides
 * an overlay of that band from the old position to the new one. The main
 * canvas already shows the new frame; it is clipped under the band until the
 * glide lands, then the overlay goes away.
 */
import { CanvasRenderer, type IRenderable, type RendererOptions } from "./renderer";
import type { TerminalCell } from "./types";

/** Only frames painted this soon after a wheel event count as its response. */
const INTENT_MS = 300;
/** Larger moves are page jumps, not scrolls. */
const MAX_SHIFT_ROWS = 16;
/** Matched non-blank rows needed before a move counts as a scroll. */
const MIN_EVIDENCE_ROWS = 3;

/** A painted row. Sources replace row arrays on update, so references stay valid. */
interface Row {
  line: TerminalCell[] | null;
  /** Full text of multi-codepoint cells, by column. */
  graphemes?: Map<number, string>;
}

interface Snapshot {
  rows: Row[];
  /** 0 marks a blank row: it can match, but is no evidence of a scroll. */
  hashes: Int32Array;
}

/** Rows [top, bottom) whose content moved `shift` rows (> 0 = up). */
interface BandShift {
  top: number;
  bottom: number;
  shift: number;
}

function rowHash(line: TerminalCell[] | null): number {
  if (!line) return 0;
  let hash = 0x811c9dc5 | 0;
  let ink = false;
  for (const c of line) {
    if ((c.codepoint !== 0 && c.codepoint !== 32) || c.bg_is_default === false || c.flags) {
      ink = true;
    }
    hash = Math.imul(hash ^ c.codepoint, 0x01000193);
    hash = Math.imul(hash ^ ((c.fg_r << 16) | (c.fg_g << 8) | c.fg_b), 0x01000193);
    hash = Math.imul(hash ^ ((c.bg_r << 16) | (c.bg_g << 8) | c.bg_b), 0x01000193);
    hash = Math.imul(hash ^ (c.flags | (c.width << 16)), 0x01000193);
  }
  return ink ? hash || 1 : 0;
}

/**
 * Find the band that moved by whole rows between two paints, scrolling in
 * `direction` (1 = content moves up). Prefers the smallest shift with the most
 * matched non-blank rows; the band must also have changed in place.
 */
export function detectBandShift(
  prev: Int32Array,
  next: Int32Array,
  direction: 1 | -1,
): BandShift | null {
  const rows = next.length;
  let best: BandShift | null = null;
  let bestScore = 0;
  for (let s = 1; s <= Math.min(MAX_SHIFT_ROWS, rows - 2); s++) {
    const shift = s * direction;
    let runStart = -1;
    let score = 0;
    let changed = 0;
    for (let y = 0; y <= rows; y++) {
      const from = y + shift;
      const match = y < rows && from >= 0 && from < rows && next[y] === prev[from];
      if (match) {
        if (runStart < 0) {
          runStart = y;
          score = 0;
          changed = 0;
        }
        if (next[y] !== 0) score++;
        if (next[y] !== prev[y]) changed++;
        continue;
      }
      if (runStart < 0) continue;
      const top = shift > 0 ? runStart : runStart - s;
      const bottom = shift > 0 ? y + s : y;
      const length = y - runStart;
      if (
        score > bestScore &&
        score >= MIN_EVIDENCE_ROWS &&
        score * 2 >= length &&
        changed * 2 >= score &&
        top >= 0 &&
        bottom <= rows
      ) {
        best = { top, bottom, shift };
        bestScore = score;
      }
      runStart = -1;
    }
  }
  return best;
}

function capture(source: IRenderable): Snapshot {
  const { rows } = source.getDimensions();
  const snapshot: Snapshot = { rows: [], hashes: new Int32Array(rows) };
  for (let y = 0; y < rows; y++) {
    const rawLine = source.getLine(y);
    // Clone cells because binary frame ingestion mutates active row arrays in place.
    const line = rawLine ? rawLine.map((cell) => ({ ...cell })) : null;
    let graphemes: Map<number, string> | undefined;
    if (line && source.getGraphemeString) {
      for (let x = 0; x < line.length; x++) {
        if (line[x].grapheme_len > 0) {
          graphemes ??= new Map();
          graphemes.set(x, source.getGraphemeString(y, x));
        }
      }
    }
    snapshot.rows.push({ line, graphemes });
    snapshot.hashes[y] = rowHash(line);
  }
  return snapshot;
}

function sameScreen(a: Snapshot, b: Snapshot): boolean {
  if (a.hashes.length !== b.hashes.length) return false;
  for (let i = 0; i < a.hashes.length; i++) if (a.hashes[i] !== b.hashes[i]) return false;
  return true;
}

/** Paints a run of captured rows; no cursor, no history. */
function stripSource(rows: readonly Row[], cols: number): IRenderable {
  return {
    getLine: (y) => rows[y]?.line ?? null,
    getCursor: () => ({ x: 0, y: 0, visible: false }),
    getDimensions: () => ({ cols, rows: Math.max(1, rows.length) }),
    isRowDirty: () => true,
    needsFullRedraw: () => true,
    clearDirty: () => {},
    getGraphemeString: (y, x) =>
      rows[y]?.graphemes?.get(x) ?? String.fromCodePoint(rows[y]?.line?.[x]?.codepoint || 32),
    isAlternateScreen: () => true,
  };
}

interface AppScrollHost {
  /** Positioned element the overlay is appended to. */
  readonly root: HTMLElement;
  /** Main canvas; clipped under the band while the overlay glides. */
  readonly canvas: HTMLCanvasElement;
  rendererOptions(): RendererOptions;
  cellSize(): { width: number; height: number };
  /** Glide duration in ms; 0 disables the animation. */
  durationMs(): number;
  requestFrame(): void;
}

export class AppScrollAnimator {
  private snapshot: Snapshot | null = null;
  private intentUntil = 0;
  private direction: 1 | -1 = 1;
  // The band's rows in content order across one gesture; `pos` is the tape
  // index shown at the band's top, `finalPos` the one the app shows now.
  private tape: Row[] = [];
  private band: { top: number; bottom: number; cols: number } | null = null;
  private pos = 0;
  private finalPos = 0;
  private lastStep?: number;
  private overlay?: { box: HTMLDivElement; canvas: HTMLCanvasElement; renderer: CanvasRenderer };

  constructor(private readonly host: AppScrollHost) {}

  get active(): boolean {
    return this.band !== null;
  }

  /** The user scrolled an app that owns scrolling; its next frames may move rows. */
  noteInput(direction: 1 | -1, source: IRenderable, now: number): void {
    if (this.host.durationMs() <= 0) return;
    if (this.active && direction !== this.direction) this.finish();
    if (!this.snapshot || now > this.intentUntil) this.snapshot = capture(source);
    this.direction = direction;
    this.intentUntil = now + INTENT_MS;
  }

  /** Before a paint: start or extend a glide when the app moved a band of rows. */
  beforePaint(source: IRenderable, now: number): void {
    if (!this.snapshot) return;
    if (now > this.intentUntil && !this.active) {
      this.snapshot = null;
      return;
    }
    const next = capture(source);
    if (sameScreen(this.snapshot, next)) return;
    const found = detectBandShift(this.snapshot.hashes, next.hashes, this.direction);
    if (found) this.extend(found, this.snapshot, next, source.getDimensions().cols);
    else if (this.band) this.showFinal(next);
    this.snapshot = next;
  }

  /** Advance the glide; returns whether it is still running. */
  advance(now: number): boolean {
    if (!this.band) return false;
    const duration = Math.max(1, this.host.durationMs());
    const dt =
      this.lastStep === undefined ? 1000 / 60 : Math.min(Math.max(now - this.lastStep, 0), 100);
    this.lastStep = now;
    this.pos += (this.finalPos - this.pos) * (1 - Math.exp((-4 * dt) / duration));
    if (Math.abs(this.finalPos - this.pos) < 0.01) {
      this.finish();
      return false;
    }
    this.placeStrip();
    return true;
  }

  /** Drop the overlay and show the app's frame as painted. */
  finish(): void {
    this.band = null;
    this.tape = [];
    this.lastStep = undefined;
    if (this.overlay) this.overlay.box.style.display = "none";
    this.host.canvas.style.clipPath = "";
  }

  /** Drop the overlay, so the next glide builds it for the current pixel ratio. */
  resetOverlay(): void {
    this.finish();
    this.overlay?.renderer.dispose();
    this.overlay?.box.remove();
    this.overlay = undefined;
  }

  dispose(): void {
    this.resetOverlay();
    this.snapshot = null;
  }

  private extend(found: BandShift, prev: Snapshot, next: Snapshot, cols: number): void {
    const { top, bottom, shift } = found;
    const height = bottom - top;
    const chained =
      this.band !== null &&
      this.band.top === top &&
      this.band.bottom === bottom &&
      this.band.cols === cols;
    if (!chained) {
      this.finish();
      this.band = { top, bottom, cols };
      if (shift > 0) {
        // Rows leaving at the top, then the new band: start on the old view.
        this.tape = [...prev.rows.slice(top, top + shift), ...next.rows.slice(top, bottom)];
        this.pos = 0;
        this.finalPos = shift;
      } else {
        // The new band, then rows leaving at the bottom.
        this.tape = [...next.rows.slice(top, bottom), ...prev.rows.slice(bottom + shift, bottom)];
        this.pos = -shift;
        this.finalPos = 0;
      }
    } else if (shift > 0) {
      this.tape.length = this.finalPos + height;
      this.tape.push(...next.rows.slice(bottom - shift, bottom));
      this.finalPos += shift;
    } else {
      this.tape.unshift(...next.rows.slice(top, top - shift));
      this.pos -= shift;
    }
    this.trimTape(height);
    this.showFinal(next);
  }

  /** The app's current band is the truth for the landing window. */
  private showFinal(next: Snapshot): void {
    const band = this.band!;
    this.tape.splice(
      this.finalPos,
      band.bottom - band.top,
      ...next.rows.slice(band.top, band.bottom),
    );
    this.paintStrip();
  }

  /** Keep only rows the glide can still show. */
  private trimTape(height: number): void {
    const from = Math.max(0, Math.floor(Math.min(this.pos, this.finalPos)));
    const to = Math.ceil(Math.max(this.pos, this.finalPos)) + height;
    if (to < this.tape.length) this.tape.length = to;
    if (from > 0) {
      this.tape.splice(0, from);
      this.pos -= from;
      this.finalPos -= from;
    }
  }

  private paintStrip(): void {
    const band = this.band!;
    const { width, height } = this.host.cellSize();
    if (!this.overlay) {
      const doc = this.host.root.ownerDocument;
      const box = doc.createElement("div");
      box.dataset.termsplitAppScroll = "";
      Object.assign(box.style, { position: "absolute", overflow: "hidden", pointerEvents: "none" });
      const canvas = doc.createElement("canvas");
      canvas.style.display = "block";
      box.appendChild(canvas);
      this.host.root.appendChild(box);
      this.overlay = {
        box,
        canvas,
        renderer: new CanvasRenderer(canvas, this.host.rendererOptions()),
      };
    }
    const { box, canvas, renderer } = this.overlay;
    const main = this.host.canvas;
    Object.assign(box.style, {
      display: "block",
      left: `${main.offsetLeft}px`,
      top: `${main.offsetTop + band.top * height}px`,
      width: `${band.cols * width}px`,
      height: `${(band.bottom - band.top) * height}px`,
    });
    renderer.render(stripSource(this.tape, band.cols), true, 0, undefined, 0);
    canvas.style.willChange = "transform";
    const y1 = band.top * height;
    const y2 = band.bottom * height;
    main.style.clipPath = `polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, 0 ${y1}px, 100% ${y1}px, 100% ${y2}px, 0 ${y2}px, 0 ${y1}px)`;
    this.placeStrip();
    this.host.requestFrame();
  }

  private placeStrip(): void {
    if (!this.overlay) return;
    const { height } = this.host.cellSize();
    this.overlay.canvas.style.transform = `translateY(${-this.pos * height}px)`;
  }
}
