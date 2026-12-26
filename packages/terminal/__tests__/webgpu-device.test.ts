import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

let api: typeof import("../lib/renderers/webgpu-device");
let requestAdapter: ReturnType<typeof vi.fn>;
const devices: {
  destroy: ReturnType<typeof vi.fn>;
  lose: () => void;
  createRenderPipelineAsync: ReturnType<typeof vi.fn>;
}[] = [];

beforeEach(async () => {
  vi.resetModules();
  devices.length = 0;
  requestAdapter = vi.fn(async () => ({
    requestDevice: vi.fn(async () => {
      let lose!: () => void;
      const lost = new Promise<{ reason: string }>((resolve) => {
        lose = () => resolve({ reason: "unknown" });
      });
      const device = {
        lost,
        lose,
        destroy: vi.fn(),
        addEventListener: vi.fn(),
        createShaderModule: vi.fn(() => ({})),
        createRenderPipelineAsync: vi.fn(async () => ({})),
      };
      devices.push(device);
      return device;
    }),
  }));
  vi.stubGlobal("navigator", {
    gpu: { requestAdapter, getPreferredCanvasFormat: () => "bgra8unorm" },
  });
  api = await import("../lib/renderers/webgpu-device");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("shared WebGPU device lifetime", () => {
  test("shares concurrent initialization and destroys only after the last pane releases", async () => {
    const [a, b] = await Promise.all([api.acquireRendererDevice(), api.acquireRendererDevice()]);
    expect(a).not.toBeNull();
    expect(a).toBe(b);
    expect(requestAdapter).toHaveBeenCalledOnce();
    expect(a!.references).toBe(2);
    api.releaseRendererDevice(a!);
    expect(devices[0].destroy).not.toHaveBeenCalled();
    api.releaseRendererDevice(b!);
    expect(devices[0].destroy).toHaveBeenCalledOnce();
    const next = await api.acquireRendererDevice();
    expect(next).not.toBe(a);
    expect(requestAdapter).toHaveBeenCalledTimes(2);
    api.releaseRendererDevice(next!);
  });
  test("notifies each pane on loss and lets a later renderer acquire a fresh device", async () => {
    const shared = await api.acquireRendererDevice();
    const listener = vi.fn();
    shared!.listeners.add(listener);
    devices[0].lose();
    await Promise.resolve();
    expect(shared!.failed).toBe(true);
    expect(listener).toHaveBeenCalledWith("device-lost: unknown");
    api.releaseRendererDevice(shared!);
    const next = await api.acquireRendererDevice();
    expect(next).not.toBe(shared);
    expect(next!.failed).toBe(false);
    api.releaseRendererDevice(next!);
  });
  test("releasing an old lost device does not discard a newer shared device", async () => {
    const old = await api.acquireRendererDevice();
    devices[0].lose();
    await Promise.resolve();
    const next = await api.acquireRendererDevice();
    api.releaseRendererDevice(old!);
    const sibling = await api.acquireRendererDevice();
    expect(sibling).toBe(next);
    expect(requestAdapter).toHaveBeenCalledTimes(2);
    api.releaseRendererDevice(next!);
    api.releaseRendererDevice(sibling!);
  });
  test("adapter rejection resolves to unavailable and permits later initialization", async () => {
    requestAdapter.mockRejectedValueOnce(new Error("adapter blocked"));
    expect(await api.acquireRendererDevice()).toBeNull();
    const next = await api.acquireRendererDevice();
    expect(next).not.toBeNull();
    api.releaseRendererDevice(next!);
  });
  test("destroying the last device does not resurrect a resource pool when device.lost resolves", async () => {
    const resources = await import("../lib/renderers/webgpu-resources");
    const shared = await api.acquireRendererDevice();
    expect(shared).not.toBeNull();
    devices[0].destroy.mockImplementation(() => {
      devices[0].lose();
    });
    resources.rendererResources(shared!.device);
    api.releaseRendererDevice(shared!);
    await Promise.resolve();
    await Promise.resolve();
    expect(() => resources.configureWebGPUResources({})).not.toThrow();
  });
  test("recovers with a fresh device when last holder releases during same-tick handoff", async () => {
    const first = await api.acquireRendererDevice();
    expect(first).not.toBeNull();
    // Start acquiring a second handle against the already-resolved shared
    // promise, then release the first holder synchronously before the await resumes.
    const secondPromise = api.acquireRendererDevice();
    api.releaseRendererDevice(first!);
    const second = await secondPromise;
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
    expect(second!.failed).toBe(false);
    expect(requestAdapter).toHaveBeenCalledTimes(2);
    api.releaseRendererDevice(second!);
  });
});
