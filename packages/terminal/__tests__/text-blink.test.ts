import { afterEach, describe, expect, test, vi } from "vitest";
import { CanvasRenderer } from "../lib/renderer";
import { FrameStateSource } from "../lib/sources/frame-source";
import { CellFlags } from "../lib/types";
import type { FrameUpdate } from "../lib/types/frame";
import { RecordingCanvasContext, makeFakeCanvas } from "./fakes/recording-canvas";

const instances: CanvasRenderer[] = [];
afterEach(() => {
  for (const r of instances.splice(0)) r.dispose();
  vi.useRealTimers();
});
function frame(sequence = 1, blinking = true): FrameUpdate {
  return {
    sequence,
    stream_epoch: "blink",
    modes: 0,
    hyperlinks: [],
    cursor: { x: 0, y: 0, visible: false, blinking: false, shape: "Block" },
    payload: {
      Full: Array.from({ length: 5 }, (_, y) => ({
        wrapped: false,
        cells: [
          {
            codepoint: 65 + y,
            fg: "Default",
            bg: { Rgb: [20, 30, 40] },
            flags: y === 2 && blinking ? CellFlags.BLINK | CellFlags.UNDERLINE : 0,
            width: 1,
            hyperlink_id: 0,
            grapheme_idx: 0,
          },
        ],
      })),
    },
  };
}
function fixture() {
  vi.useFakeTimers();
  const source = new FrameStateSource(1, 5);
  const ctx = new RecordingCanvasContext();
  const r = new CanvasRenderer(makeFakeCanvas(ctx), { cursorBlink: false, devicePixelRatio: 1 });
  instances.push(r);
  source.onFrame(frame());
  r.render(source);
  ctx.calls.length = 0;
  return {
    r,
    source,
    ctx,
    text: () => ctx.calls.filter((c) => c.method === "fillText").map((c) => c.args[0]),
  };
}
describe("text blink from producer frames", () => {
  test("toggles text and decorations while retaining backgrounds and repairing only neighboring rows", () => {
    const { r, source, ctx, text } = fixture();
    vi.advanceTimersByTime(530);
    r.render(source);
    expect(text()).toEqual(["B", "D"]);
    expect(ctx.calls.some((c) => c.method === "fillRect")).toBe(true);
    ctx.calls.length = 0;
    vi.advanceTimersByTime(530);
    r.render(source);
    expect(text()).toEqual(["B", "C", "D"]);
    ctx.calls.length = 0;
    r.render(source);
    expect(text()).toEqual([]);
  });
  test("stops on removal and disposal and suspends while hidden", () => {
    const { r, source, ctx, text } = fixture();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(530);
    r.render(source);
    r.setRenderVisible(false);
    expect(vi.getTimerCount()).toBe(0);
    r.setRenderVisible(true);
    r.render(source);
    expect(text()).toContain("C");
    source.onFrame(frame(2, false));
    r.render(source);
    expect(vi.getTimerCount()).toBe(0);
    source.onFrame(frame(3));
    r.render(source);
    expect(vi.getTimerCount()).toBe(1);
    r.dispose();
    expect(vi.getTimerCount()).toBe(0);
    ctx.calls.length = 0;
  });
  test("discovers blink when an incremental replaces an ordinary row", () => {
    const { r, source, ctx, text } = fixture();
    source.onFrame(frame(2, false));
    r.render(source);
    const next = frame(3);
    if (!("Full" in next.payload)) throw new Error("expected full fixture");
    const row = next.payload.Full[2];
    next.payload = { Incremental: [{ y: 2, ...row }] };
    source.onFrame(next);
    r.render(source);
    ctx.calls.length = 0;
    vi.advanceTimersByTime(530);
    r.render(source);
    expect(text()).toEqual(["B", "D"]);
  });
});
