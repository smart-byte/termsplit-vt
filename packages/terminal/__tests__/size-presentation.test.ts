/**
 * Remote size authority — non-owner grid presentation.
 *
 * When another device owns the session size, Terminal.resize() must become a
 * proposal (no grid mutation, no "resize" event) and the authoritative grid
 * must present scaled-to-fit inside the container instead of clipped.
 */

import { beforeEach, afterEach, describe, expect, test, vi } from "vitest";
import { Terminal } from "../lib/terminal";
import { FrameStateSource } from "../lib/sources/frame-source";
import type { FramePayload, FrameRow, FrameUpdate, WireCell } from "../lib/types/frame";

function makeCell(): WireCell {
  return {
    codepoint: 0x41,
    fg: "Default",
    bg: "Default",
    flags: 0,
    width: 1,
    hyperlink_id: 0,
    grapheme_idx: 0,
  };
}

function row(width: number): FrameRow {
  return { cells: Array.from({ length: width }, makeCell), wrapped: false };
}

function fullFrame(rows: FrameRow[], sequence: number): FrameUpdate {
  const payload: FramePayload = { Full: rows };
  return {
    sequence,
    payload,
    scrollback_total: 0,
    scrollback_revision: 1,
    hyperlinks: [],
    cursor: { x: 0, y: 0, visible: true, blinking: false, shape: "Block" },
    modes: 0,
  };
}

describe("remote size authority presentation", () => {
  let container: HTMLElement;
  let term: Terminal;
  let src: FrameStateSource;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    src = new FrameStateSource();
    term = new Terminal({ state: src, cols: 4, rows: 3 });
    term.open(container);
    src.onFrame(fullFrame([row(4), row(4), row(4)], 1));
  });

  afterEach(() => {
    term.dispose();
    container.remove();
  });

  test("remote authority turns resize into a proposal without touching the grid", () => {
    const onResize = vi.fn();
    term.onResize(onResize);
    const presentations: unknown[] = [];
    term.onSizePresentation((p) => presentations.push(p));

    term.setSizeAuthority("remote");
    term.resize(10, 6);

    expect(term.cols).toBe(4);
    expect(term.rows).toBe(3);
    expect(onResize).not.toHaveBeenCalled();
    expect(term.fittedDimensions).toEqual({ cols: 10, rows: 6 });
    expect(term.sizePresentation).toMatchObject({
      authority: "remote",
      fitCols: 10,
      fitRows: 6,
    });
    expect(presentations.length).toBeGreaterThan(0);
  });

  test("scales and letterboxes the authoritative grid into a smaller container", () => {
    const root = term.element!;
    const canvas = root.querySelector("canvas") as HTMLCanvasElement;
    // The test environment measures fonts as zero; drive the canvas CSS size
    // (normally set by the renderer) and container box directly.
    canvas.style.width = "200px";
    canvas.style.height = "100px";
    Object.defineProperty(root, "clientWidth", { value: 100, configurable: true });
    Object.defineProperty(root, "clientHeight", { value: 400, configurable: true });

    term.setSizeAuthority("remote");
    term.resize(2, 2); // any proposal triggers presentation refresh

    // Width-bound: scale 100/200 = 0.5; vertical letterbox centers 50px of
    // scaled canvas inside 400px → translateY (400-50)/2 = 175.
    expect(term.sizePresentation?.scale).toBeCloseTo(0.5, 5);
    expect(canvas.style.transformOrigin).toBe("0 0");
    expect(canvas.style.transform).toBe("translate(0px, 175px) scale(0.5)");
  });

  test("returning to local authority clears presentation and restores resizing", () => {
    term.setSizeAuthority("remote");
    term.resize(10, 6);
    term.setSizeAuthority("local");

    const canvas = term.element!.querySelector("canvas")!;
    expect(canvas.style.transform).toBe("");
    expect(term.fittedDimensions).toBeNull();

    const onResize = vi.fn();
    term.onResize(onResize);
    term.resize(6, 4);
    expect(term.cols).toBe(6);
    expect(onResize).toHaveBeenCalledWith({ cols: 6, rows: 4 });
  });
});
