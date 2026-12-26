import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { RenderCoordinator } from "../lib/render-coordinator";

describe("RenderCoordinator", () => {
  let now: number;
  let nextId: number;
  let frames: Map<number, FrameRequestCallback>;
  const flush = () => {
    const batch = [...frames.values()];
    frames.clear();
    for (const callback of batch) callback(now);
  };

  beforeEach(() => {
    now = 0;
    nextId = 1;
    frames = new Map();
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      const id = nextId++;
      frames.set(id, callback);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("shares one callback, paints only invalidated panes, then becomes idle", () => {
    const coordinator = new RenderCoordinator();
    expect(coordinator.frameBudgetMs).toBe(1);
    const a = vi.fn(),
      b = vi.fn();
    coordinator.request(a);
    coordinator.request(b);
    expect(frames.size).toBe(1);
    flush();
    expect(a).toHaveBeenCalledExactlyOnceWith(0);
    expect(b).toHaveBeenCalledExactlyOnceWith(0);
    expect(frames.size).toBe(0);
  });

  test("bounds work and preserves FIFO across frames", () => {
    const coordinator = new RenderCoordinator({ frameBudgetMs: 4 });
    const order: number[] = [];
    for (let i = 0; i < 5; i++)
      coordinator.request(() => {
        order.push(i);
        now += 3;
      });
    flush();
    expect(order).toEqual([0, 1]);
    expect(coordinator.getDiagnostics().pendingPaints).toBe(3);
    flush();
    expect(order).toEqual([0, 1, 2, 3]);
    flush();
    expect(order).toEqual([0, 1, 2, 3, 4]);
    expect(frames.size).toBe(0);
  });

  test("prioritizes live focus without starving waiting panes under continuous output", () => {
    const coordinator = new RenderCoordinator({ frameBudgetMs: 1 });
    const order: string[] = [];
    for (const name of ["a", "b", "c"])
      coordinator.request(() => {
        order.push(name);
        now += 5;
      });
    let focused = false;
    const paint = () => {
      order.push("focused");
      now += 5;
      coordinator.request(paint, () => focused);
    };
    coordinator.request(paint, () => focused);
    focused = true;
    flush();
    flush();
    flush();
    expect(order).toEqual(["focused", "a", "focused", "b", "focused", "c"]);
  });

  test("cancels deferred work and does not resurrect it from the batch snapshot", () => {
    const coordinator = new RenderCoordinator();
    const victim = vi.fn();
    coordinator.request(() => coordinator.cancel(id));
    const id = coordinator.request(victim);
    flush();
    expect(victim).not.toHaveBeenCalled();
    expect(frames.size).toBe(0);
    const pending = coordinator.request(victim);
    coordinator.cancel(pending);
    expect(frames.size).toBe(0);
  });

  test("queues reentrant work for the next frame even with remaining budget", () => {
    const coordinator = new RenderCoordinator();
    const later = vi.fn();
    coordinator.request(() => coordinator.request(later));
    flush();
    expect(later).not.toHaveBeenCalled();
    expect(frames.size).toBe(1);
    flush();
    expect(later).toHaveBeenCalledOnce();
  });

  test("isolates a failed paint and reports its error asynchronously", () => {
    const coordinator = new RenderCoordinator();
    const error = new Error("paint failed");
    const reports: (() => void)[] = [];
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void) => {
      reports.push(callback);
      return 1;
    }) as typeof setTimeout);
    const healthy = vi.fn();
    coordinator.request(() => {
      throw error;
    });
    coordinator.request(healthy, () => {
      throw error;
    });
    flush();
    expect(healthy).toHaveBeenCalledOnce();
    expect(() => reports[0]()).toThrow(error);
    expect(() => reports[1]()).toThrow(error);
    expect(frames.size).toBe(0);
  });

  test.each([0, -1, Infinity, NaN])("rejects invalid CPU budget %s", (frameBudgetMs) => {
    expect(() => new RenderCoordinator({ frameBudgetMs })).toThrow(RangeError);
  });
});
