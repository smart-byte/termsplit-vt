import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { TerminalSurface, TerminalSurfacePort } from "../surface";
import {
  acquireRendererDevice,
  releaseRendererDevice,
  type RendererDevice,
} from "../renderers/webgpu-device";
import { VtEngine, type VtTerminal } from "../vt-engine";
import { Views, type Painter, type Update } from "./views";

vi.mock("../renderers/webgpu-device", () => ({
  acquireRendererDevice: vi.fn(),
  releaseRendererDevice: vi.fn(),
}));

let engine: VtEngine;
let terminals: VtTerminal[];
let devices: RendererDevice[];
let pipeline: () => Promise<object>;
let context: object | null;
/** Cells of each draw since a test emptied it. Every view draws its cells twice. */
let drawn: number[];
/** Buffers and textures that nobody has destroyed. */
let alive: Set<object>;

const usage = new Proxy({}, { get: () => 1 });

function made(size = 0) {
  const resource = {
    size,
    depthOrArrayLayers: 1,
    createView: () => ({}),
    destroy: () => alive.delete(resource),
  };
  alive.add(resource);
  return resource;
}

function device(): RendererDevice {
  const draw = (_: number, cells: number) => drawn.push(cells);
  const pass = { setPipeline() {}, setBindGroup() {}, draw, end() {} };
  const gpu = {
    limits: {
      maxTextureDimension2D: 8192,
      maxTextureArrayLayers: 256,
      maxStorageBufferBindingSize: 1 << 27,
    },
    createShaderModule: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createRenderPipelineAsync: () => pipeline(),
    createTexture: () => made(),
    createBuffer: ({ size }: { size: number }) => made(size),
    createBindGroup: () => ({}),
    createCommandEncoder: () => ({
      beginRenderPass: () => pass,
      copyBufferToBuffer() {},
      finish: () => ({}),
    }),
    queue: { copyExternalImageToTexture() {}, submit() {}, writeBuffer() {} },
  };
  const shared = { device: gpu, format: "bgra8unorm", listeners: new Set(), failed: false };
  devices.push(shared as unknown as RendererDevice);
  return devices.at(-1)!;
}

function fail(shared: RendererDevice): void {
  shared.failed = true;
  for (const listener of [...shared.listeners]) listener("device-lost: unknown");
}

function terminal(text: string): VtTerminal {
  const vt = engine.createTerminal(4, 1);
  vt.write(text);
  terminals.push(vt);
  return vt;
}

async function surface(onLost?: () => void): Promise<TerminalSurface> {
  const canvas = document.createElement("canvas");
  return (await TerminalSurface.create(canvas, { devicePixelRatio: 1, onLost }))!;
}

const released = () => vi.mocked(releaseRendererDevice).mock.calls.map(([shared]) => shared);

beforeAll(async () => {
  engine = await VtEngine.load();
});
beforeEach(() => {
  terminals = [];
  devices = [];
  drawn = [];
  alive = new Set();
  pipeline = async () => ({ getBindGroupLayout: () => ({}) });
  context = {
    configure() {},
    unconfigure() {},
    getCurrentTexture: () => ({ createView: () => ({}) }),
  };
  for (const name of ["GPUBufferUsage", "GPUTextureUsage", "GPUShaderStage"])
    vi.stubGlobal(name, usage);
  vi.mocked(acquireRendererDevice).mockImplementation(async () => device());
  const original = HTMLCanvasElement.prototype.getContext;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
    this: HTMLCanvasElement,
    kind: string,
    ...args: unknown[]
  ) {
    if (kind === "webgpu") return context;
    const ctx = Reflect.apply(original, this, [kind, ...args]);
    if (kind === "2d")
      ctx.getImageData = (_x: number, _y: number, width: number, height: number) => ({
        data: new Uint8ClampedArray(width * height * 4),
      });
    return ctx;
  } as HTMLCanvasElement["getContext"]);
});
afterEach(() => {
  for (const vt of terminals) vt.free();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

test("there is no surface for a canvas with another context, or without a pipeline", async () => {
  context = null;
  expect(await surface()).toBeUndefined();
  expect(released()).toEqual(devices);
  context = { configure() {}, unconfigure() {} };
  pipeline = () => Promise.reject(new Error("no pipeline"));
  expect(await surface()).toBeUndefined();
  expect(released()).toEqual(devices);
  expect(devices.map(({ listeners }) => listeners.size)).toEqual([0, 0]);
});

test("the device is given back once, also when the surface goes while the GPU recovers", async () => {
  const shown = await surface();
  shown.add(terminal("abc"), {});
  await shown.render();
  let arrive!: (shared: RendererDevice) => void;
  vi.mocked(acquireRendererDevice).mockReturnValueOnce(
    new Promise((resolve) => (arrive = resolve)),
  );
  fail(devices[0]);
  shown.dispose();
  shown.dispose();
  arrive(device());
  await vi.waitFor(() => expect(released()).toEqual(devices));
  expect(devices.map(({ listeners }) => listeners.size)).toEqual([0, 0]);
  expect(alive.size).toBe(0);
});

test("a GPU that comes back shows the terminals again, and one that keeps failing is given up", async () => {
  const lost = vi.fn();
  const shown = await surface(lost);
  shown.add(terminal("abc"), {});
  await shown.render();
  for (const count of [2, 3, 4]) {
    fail(devices.at(-1)!);
    // The texture, the uniforms, and the cells, views and order of the terminals.
    // oxlint-disable-next-line no-await-in-loop -- each failure follows a recovery
    await vi.waitFor(() => expect([devices.length, alive.size]).toEqual([count, 5]));
    expect(lost).not.toHaveBeenCalled();
  }
  fail(devices.at(-1)!);
  await vi.waitFor(() => expect(lost).toHaveBeenCalledOnce());
  expect(devices.length).toBe(4);
  expect(released()).toEqual(devices);
  await shown.render();
  shown.dispose();
  expect(released()).toEqual(devices);
});

test("a surface that is given up has no timers and keeps no fonts", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const fonts = new Set<unknown>();
  const listening = {
    forEach() {},
    addEventListener: (_: string, listener: unknown) => fonts.add(listener),
    removeEventListener: (_: string, listener: unknown) => fonts.delete(listener),
  };
  Object.defineProperty(document, "fonts", { configurable: true, value: listening });
  const lost = vi.fn();
  const shown = await surface(lost);
  shown.add(terminal("\x1b[5mabc"), {});
  await shown.render();
  expect(vi.getTimerCount()).toBe(1);
  expect(fonts.size).toBeGreaterThan(0);
  vi.mocked(acquireRendererDevice).mockResolvedValueOnce(null);
  fail(devices[0]);
  await vi.waitFor(() => expect(lost).toHaveBeenCalledOnce());
  expect(vi.getTimerCount()).toBe(0);
  expect(shown.getMetrics(20).width).toBeGreaterThan(0);
  expect(fonts.size).toBe(0);
  shown.dispose();
  Reflect.deleteProperty(document, "fonts");
});

test("the size stays within the limit of the GPU while that is gone", async () => {
  const shown = await surface();
  vi.mocked(acquireRendererDevice).mockReturnValueOnce(new Promise(() => {}));
  fail(devices[0]);
  expect(() => shown.resize(9000, 100)).toThrow(/8192 device pixels/);
  shown.dispose();
});

test("a view with an order that is no number does not stop the page", async () => {
  const shown = await surface();
  shown.add(terminal("abc"), { order: Number.NaN });
  await shown.render();
  shown.dispose();
});

test("a worker that is disconnected takes its views along", async () => {
  const shown = await surface();
  const { port1, port2 } = new MessageChannel();
  const disconnect = shown.connect(port1);
  const part = new TerminalSurfacePort(port2);
  part.add(terminal("\x1b[5mabc"), {});
  await part.render();
  await shown.render();
  expect(alive.size).toBe(5);
  drawn = [];
  const submit = vi.spyOn(devices[0].device.queue, "submit");
  disconnect();
  disconnect();
  expect(submit).toHaveBeenCalledOnce();
  expect(drawn).toEqual([]);
  expect(port1.onmessage).toBeNull();
  // The texture and the uniforms are left.
  expect(alive.size).toBe(2);
  port1.close();
  shown.dispose();
});

test("cells of a removed terminal do not come back at the place of another one", async () => {
  const shown = await surface();
  const { painter } = shown as unknown as {
    painter: { connect(forget: () => void): Painter; renew(): void; draw(): void };
  };
  let views: Views;
  const own = painter.connect(() => views.forget());
  let deliver: (() => void) | undefined;
  let late = false;
  views = new Views(
    {
      ...own,
      update: (update: Update) => {
        if (!late) return own.update(update);
        return new Promise<void>((resolve) => {
          deliver = () => resolve(own.update(update));
        });
      },
    },
    15,
  );
  const add = (text: string, left: number) => {
    const vt = terminal(text);
    return views.add(() => vt.number(), { left });
  };
  const hidden = add("abc", -500);
  add("def", 0);
  await views.render();
  views.remove(hidden);
  await views.render();
  late = true;
  expect(add("ghi", 100)).toBe(hidden);
  const picture = views.render();
  await vi.waitFor(() => expect(deliver).toBeDefined());
  drawn = [];
  painter.renew();
  deliver!();
  await picture;
  painter.draw();
  expect(new Set(drawn)).toEqual(new Set([4]));
  late = false;
  await views.render();
  drawn = [];
  painter.draw();
  expect(drawn).toEqual([8, 8]);
  views.dispose();
  shown.dispose();
});

test("a view that is removed while its first picture is made does not show the one before it", async () => {
  const shown = await surface();
  const old = shown.add(terminal("old"), { left: -500 });
  shown.add(terminal("abc"), {});
  await shown.render();
  old.remove();
  await shown.render();
  const next = shown.add(terminal("new"), { left: 200 });
  const picture = shown.render();
  next.remove();
  drawn = [];
  await picture;
  expect(drawn).toEqual([4, 4]);
  await shown.render();
  shown.dispose();
});

test("an atlas without room is made again when a worker comes or goes", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const shown = await surface();
  const { painter } = shown as unknown as { painter: { glyphs: { full: boolean } } };
  const { port1, port2 } = new MessageChannel();
  const disconnect = shown.connect(port1);
  const part = new TerminalSurfacePort(port2);
  part.add(terminal("abc"), {});
  painter.glyphs.full = true;
  await part.render();
  expect(vi.getTimerCount()).toBe(1);
  vi.runOnlyPendingTimers();
  expect(painter.glyphs.full).toBe(false);
  painter.glyphs.full = true;
  disconnect();
  expect(vi.getTimerCount()).toBe(1);
  port1.close();
  shown.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

test("an atlas without room is made again for other content, and not over and over", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const shown = await surface();
  const vt = terminal("abc");
  shown.add(vt, {});
  await shown.render();
  const { painter } = shown as unknown as { painter: { glyphs: { full: boolean } } };
  const made = new Set([painter.glyphs]);
  const fill = () => {
    painter.glyphs.full = true;
    made.add(painter.glyphs);
  };
  fill();
  vt.write("\rx");
  await shown.render();
  expect(vi.getTimerCount()).toBe(1);
  vi.runOnlyPendingTimers();
  fill();
  await shown.render();
  expect(made.size).toBe(2);
  expect(vi.getTimerCount()).toBe(0);
  vt.write("\ry");
  await shown.render();
  expect(vi.getTimerCount()).toBe(1);
  fail(devices.at(-1)!);
  expect(vi.getTimerCount()).toBe(0);
  shown.dispose();
});

test("the picture is drawn again for blinking text, and only as long as there is some", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const shown = await surface();
  const blinking = terminal("\x1b[5mabc");
  const still = terminal("abc");
  shown.add(blinking, {});
  shown.add(still, {});
  await shown.render();
  expect(vi.getTimerCount()).toBe(1);
  still.write("d");
  await shown.render();
  expect(vi.getTimerCount()).toBe(1);
  blinking.write("\x1b[0m\x1b[2J");
  await shown.render();
  expect(vi.getTimerCount()).toBe(0);
  shown.dispose();
});
