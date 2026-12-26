import { afterEach, describe, expect, test, vi } from "vitest";
import { Terminal } from "../lib/terminal";
import { WebGPURenderer } from "../lib/webgpu-renderer";
import { CanvasRenderer } from "../lib/renderer";
import { FrameStateSource } from "../lib/sources/frame-source";

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});
describe("WebGPU terminal integration", () => {
  test.each([CanvasRenderer, WebGPURenderer])(
    "%s refreshes loaded glyphs without silently changing the fitted cell size",
    async (Renderer) => {
      const fonts = new EventTarget();
      const previous = Object.getOwnPropertyDescriptor(document, "fonts");
      Object.defineProperty(document, "fonts", { configurable: true, value: fonts });
      const request = vi.fn();
      const renderer = new Renderer(document.createElement("canvas"), { onRequestRender: request });
      try {
        if (renderer instanceof WebGPURenderer) await renderer.ready;
        const metrics = renderer.getMetrics();
        const measure = vi
          .spyOn(renderer as any, "measureFont")
          .mockReturnValue({ ...metrics, width: 6 });
        request.mockClear();
        fonts.dispatchEvent(new Event("loadingdone"));
        expect(request).toHaveBeenCalledOnce();
        expect(renderer.getMetrics()).toEqual(metrics);
        expect(measure).not.toHaveBeenCalled();
        // The host can still coordinate a remeasure, refit and PTY resize.
        renderer.remeasureFont();
        expect(renderer.getMetrics().width).toBe(6);
        renderer.dispose();
        request.mockClear();
        fonts.dispatchEvent(new Event("loadingdone"));
        expect(request).not.toHaveBeenCalled();
      } finally {
        renderer.dispose();
        if (previous) Object.defineProperty(document, "fonts", previous);
        else Reflect.deleteProperty(document, "fonts");
      }
    },
  );
  test("opens synchronously and remains usable when WebGPU is unavailable", async () => {
    vi.stubGlobal("navigator", {});
    const state = new FrameStateSource(20, 4);
    const terminal = new Terminal({ state, renderer: "webgpu", autoFocus: false });
    const host = document.createElement("div");
    document.body.append(host);
    terminal.open(host);
    const renderer = terminal.renderer;
    expect(renderer).toBeInstanceOf(WebGPURenderer);
    expect(await (renderer as WebGPURenderer).ready).toBe(false);
    expect((renderer as WebGPURenderer).getGPUStatus().active).toBe("canvas");
    expect(renderer!.getCanvas()).toBe(terminal.canvas);
    terminal.resize(30, 5);
    terminal.options.fontSize = 16;
    expect(() => {
      terminal.options.renderer = "canvas";
    }).toThrow("selected at open");
    expect(terminal.options.renderer).toBe("webgpu");
    terminal.dispose();
    state.dispose();
    expect(host.children).toHaveLength(0);
  });
  test("validates renderer options and keeps Canvas as the default", () => {
    const state = new FrameStateSource(2, 2);
    expect(() => new Terminal({ state, renderer: "invalid" as "canvas" })).toThrow(
      "renderer must be",
    );
    const terminal = new Terminal({ state, autoFocus: false });
    expect(terminal.options.renderer).toBe("canvas");
    expect(() => {
      terminal.options.renderer = "invalid" as "canvas";
    }).toThrow("renderer must be");
    terminal.dispose();
    state.dispose();
  });
});
