import { afterEach, describe, expect, test, vi } from "vitest";
import { AppScrollAnimator, detectBandShift } from "./app-scroll-animator";
import type { IRenderable } from "./interfaces";
import type { Terminal } from "./terminal";
import { createIsolatedTerminal } from "./test-helpers";
import type { TerminalCell } from "./types";

/** Codex-like screen: fixed header row, scrolling transcript, fixed footer. */
function screen(transcriptTop: number, rows = 12): Int32Array {
  const hashes = new Int32Array(rows);
  hashes[0] = 1_000;
  for (let y = 1; y < rows - 2; y++) hashes[y] = 2_000 + transcriptTop + y;
  hashes[rows - 2] = 3_000;
  hashes[rows - 1] = 3_001;
  return hashes;
}

describe("detectBandShift", () => {
  test("finds the transcript band between a fixed header and footer", () => {
    expect(detectBandShift(screen(0), screen(3), 1)).toEqual({ top: 1, bottom: 10, shift: 3 });
    expect(detectBandShift(screen(3), screen(0), -1)).toEqual({ top: 1, bottom: 10, shift: -3 });
  });

  test("ignores an unchanged screen and the opposite direction", () => {
    expect(detectBandShift(screen(0), screen(0), 1)).toBeNull();
    expect(detectBandShift(screen(0), screen(3), -1)).toBeNull();
  });

  test("does not take matching blank rows as evidence", () => {
    const blank = new Int32Array(12);
    const shifted = new Int32Array(12);
    shifted[11] = 7;
    expect(detectBandShift(blank, shifted, 1)).toBeNull();
  });
});

describe("app scroll animation", () => {
  let terminal: Terminal | undefined;
  let container: HTMLElement | undefined;

  afterEach(() => {
    terminal?.dispose();
    container?.remove();
  });

  const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

  /** A fake full-screen app: header, 7 transcript rows, footer; 3 rows per wheel report. */
  async function openGlidingApp() {
    container = document.createElement("div");
    document.body.appendChild(container);
    const term = await createIsolatedTerminal({ cols: 20, rows: 10, animateAppScroll: true });
    terminal = term;
    term.open(container);

    let top = 0;
    const draw = () => {
      let out = "\x1b[?2026h\x1b[H\x1b[2KHEADER";
      for (let r = 0; r < 7; r++) out += `\x1b[${r + 2};1H\x1b[2Kline ${top + r}`;
      out += "\x1b[9;1H\x1b[2Kfooter\x1b[10;1H\x1b[2Kstatus\x1b[?2026l";
      term.write(out);
    };
    term.write("\x1b[?1049h\x1b[?1000h\x1b[?1006h");
    draw();
    // The WASM backend delivers mouse reports as data.
    term.onData((data) => {
      if (data.startsWith("\x1b[<65;")) {
        top += 3;
        draw();
      }
    });
    await nextFrame();

    const root = container.querySelector<HTMLElement>("[data-termsplit-terminal-root]")!;
    const wheel = async () => {
      root.dispatchEvent(
        new WheelEvent("wheel", {
          deltaY: 33,
          deltaMode: 0,
          clientX: 0,
          clientY: 0,
          bubbles: true,
        }),
      );
      await nextFrame();
    };
    return { root, wheel, top: () => top };
  }

  test("glides an app's own scroll and lands on its frame", async () => {
    const { root, wheel, top } = await openGlidingApp();
    await wheel();

    const overlay = root.querySelector<HTMLElement>("[data-termsplit-app-scroll]");
    const canvas = root.querySelector("canvas")!;
    expect(top()).toBe(3);
    expect(overlay?.style.display).toBe("block");
    expect(canvas.style.clipPath).toContain("polygon");

    await new Promise((resolve) => setTimeout(resolve, 400));

    expect(overlay?.style.display).toBe("none");
    expect(canvas.style.clipPath).toBe("");
  });

  test("rebuilds the glide overlay after a device pixel ratio change", async () => {
    const listeners: Array<() => void> = [];
    vi.stubGlobal("matchMedia", (media: string) => ({
      matches: true,
      media,
      addEventListener: (_type: string, listener: () => void) => listeners.push(listener),
      removeEventListener: () => {},
    }));
    try {
      const { root, wheel } = await openGlidingApp();
      await wheel();
      expect(root.querySelector("[data-termsplit-app-scroll]")).not.toBeNull();

      vi.stubGlobal("devicePixelRatio", 2);
      listeners[listeners.length - 1]();
      expect(root.querySelector("[data-termsplit-app-scroll]")).toBeNull();

      await wheel();
      expect(root.querySelector("[data-termsplit-app-scroll]")).not.toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("preserves captured pre-scroll rows when the source mutates row arrays in place", () => {
    const root = document.createElement("div");
    const canvas = document.createElement("canvas");
    root.appendChild(canvas);
    document.body.appendChild(root);

    const makeRow = (text: string): TerminalCell[] =>
      Array.from({ length: 12 }, (_, i) => ({
        codepoint: i < text.length ? text.codePointAt(i)! : 32,
        fg_r: 220,
        fg_g: 220,
        fg_b: 220,
        bg_r: 30,
        bg_g: 30,
        bg_b: 30,
        flags: 0,
        width: 1,
        hyperlink_id: 0,
        grapheme_len: 0,
        fg_is_default: true,
        bg_is_default: true,
        ul_r: 220,
        ul_g: 220,
        ul_b: 220,
        ul_colored: false,
      }));

    // Simulate FrameStateSource binary v2 row reuse: same TerminalCell
    // objects mutated in place between frames.
    const rows: TerminalCell[][] = [
      makeRow("HEADER"),
      ...Array.from({ length: 7 }, (_, i) => makeRow(`line ${i}`)),
      makeRow("footer"),
      makeRow("status"),
    ];
    const source: IRenderable = {
      getLine: (y) => rows[y] ?? null,
      getCursor: () => ({ x: 0, y: 0, visible: false }),
      getDimensions: () => ({ cols: 12, rows: rows.length }),
      isRowDirty: () => true,
      needsFullRedraw: () => true,
      clearDirty: () => {},
      isAlternateScreen: () => true,
    };

    const animator = new AppScrollAnimator({
      root,
      canvas,
      rendererOptions: () => ({ fontSize: 14, fontFamily: "monospace" }),
      cellSize: () => ({ width: 8, height: 16 }),
      durationMs: () => 120,
      requestFrame: () => {},
    });

    try {
      animator.noteInput(1, source, 100);
      // Mutate transcript rows in place (scroll down by 3 lines), keeping the
      // exact same row arrays and cell object references.
      for (let r = 0; r < 7; r++) {
        const text = `line ${r + 3}`;
        const row = rows[r + 1];
        for (let x = 0; x < row.length; x++) {
          row[x].codepoint = x < text.length ? text.codePointAt(x)! : 32;
        }
      }
      animator.beforePaint(source, 116);
      expect(animator.active).toBe(true);
      // Inspect the tape's leaving rows (rows 0..3 of the strip): they must still
      // hold pre-scroll "line 0", "line 1", "line 2", not the mutated post-scroll
      // cells "line 3", "line 4", "line 5".
      const tape = (animator as unknown as { tape: Array<{ line: TerminalCell[] | null }> }).tape;
      const rowText = (line: TerminalCell[] | null) =>
        (line ?? [])
          .map((c) => String.fromCodePoint(c.codepoint))
          .join("")
          .trimEnd();
      expect(rowText(tape[0]?.line ?? null)).toBe("line 0");
      expect(rowText(tape[1]?.line ?? null)).toBe("line 1");
      expect(rowText(tape[2]?.line ?? null)).toBe("line 2");
    } finally {
      animator.dispose();
      root.remove();
    }
  });
});
