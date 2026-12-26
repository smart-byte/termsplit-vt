import { afterEach, expect, test, vi } from "vitest";
import { CanvasRenderer } from "../lib/renderer";
import { FrameStateSource } from "../lib/sources/frame-source";
import type { FrameUpdate } from "../lib/types/frame";
import { RecordingCanvasContext, makeFakeCanvas } from "./fakes/recording-canvas";

let renderer: CanvasRenderer | undefined;
afterEach(() => {
  renderer?.dispose();
  vi.useRealTimers();
});

test("producer cursor requests override host defaults and DECSCUSR 0 restores them", () => {
  vi.useFakeTimers();
  const source = new FrameStateSource(2, 1);
  const ctx = new RecordingCanvasContext();
  renderer = new CanvasRenderer(makeFakeCanvas(ctx), {
    cursorBlink: true,
    cursorStyle: "bar",
    devicePixelRatio: 1,
  });
  let sequence = 0;
  const paint = (follows_defaults: boolean | undefined, blinking = false) => {
    const update: FrameUpdate = {
      sequence: ++sequence,
      modes: 0,
      hyperlinks: [],
      cursor: { x: 0, y: 0, visible: true, blinking, shape: "Block", follows_defaults },
      payload:
        sequence === 1
          ? {
              Full: [
                {
                  cells: Array.from({ length: 2 }, () => ({
                    codepoint: 32,
                    fg: "Default" as const,
                    bg: "Default" as const,
                    flags: 0,
                    width: 1,
                    hyperlink_id: 0,
                    grapheme_idx: 0,
                  })),
                  wrapped: false,
                },
              ],
            }
          : { Incremental: [] },
    };
    source.onFrame(update);
    ctx.calls.length = 0;
    renderer!.render(source, true, 0, undefined, 0);
    return ctx.calls.filter((c) => c.method === "fillRect" && c.args[0] === 0).at(-1)?.args;
  };
  const defaultCursor = paint(true);
  expect(vi.getTimerCount()).toBe(1);
  const steadyBlock = paint(false);
  expect(vi.getTimerCount()).toBe(0);
  expect(steadyBlock![2]).toBeGreaterThan(defaultCursor![2] as number);
  vi.advanceTimersByTime(530);
  paint(false, true);
  expect(vi.getTimerCount()).toBe(1);
  expect(paint(true)).toEqual(defaultCursor);
  expect(vi.getTimerCount()).toBe(1);
  // Without the flag, the shape and the blinking of the frame count.
  expect(paint(undefined)).toEqual(steadyBlock);
  expect(vi.getTimerCount()).toBe(1);
});
