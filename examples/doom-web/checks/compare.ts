// Test page (not delivered): the same Doom pictures and synthetic pictures are drawn on a surface
// (SurfaceView) and with the terminal renderer (TileView), read back, and compared.
// Pictures are recorded once from live machines, then replayed into each view in the same order.
import { prepareTerminalCanvasRead } from "@termsplit/terminal/wasm";
import { SurfaceView } from "../src/surface-view.ts";
import { TileView } from "../src/tile-view.ts";
import { machines } from "../src/source.ts";
import { KEYS } from "../src/keys.ts";

const ACROSS = 320;
const DOWN = 200;
const COUNT = ACROSS * DOWN;
const log = (text: string) => {
  document.getElementById("progress")!.textContent += text + "\n";
  console.log("LOG " + text);
};

type Pic = { data: Uint8Array; offsets: Uint32Array };
type Op = { pic: Pic } | { snap: string };

/** Escape sequences for every pixel: the text it gets, from `make(i)`. */
function synthetic(make: (i: number) => string): Pic {
  const encoder = new TextEncoder();
  const parts = Array.from({ length: COUNT }, (_, i) => encoder.encode(make(i)));
  const offsets = new Uint32Array(COUNT + 1);
  let at = 0;
  for (let i = 0; i < COUNT; i++) {
    offsets[i] = at;
    at += parts[i].length;
  }
  offsets[COUNT] = at;
  const data = new Uint8Array(at);
  let to = 0;
  for (const part of parts) {
    data.set(part, to);
    to += part.length;
  }
  return { data, offsets };
}

const colour = (i: number) => [(i * 37) & 255, (i * 91 + 60) & 255, (i * 53 + 120) & 255];
const rgb = (c: number[]) => `${c[0]};${c[1]};${c[2]}`;
const letters = () =>
  synthetic(
    (i) => `\x1b[0m\x1b[2J\x1b[H\x1b[38;2;${rgb(colour(i))}m${String.fromCharCode(65 + (i % 26))}`,
  );
const inverse = () =>
  synthetic(
    (i) =>
      `\x1b[0m\x1b[2J\x1b[H\x1b[7m\x1b[38;2;${rgb(colour(i))}m${String.fromCharCode(97 + (i % 26))}\x1b[27m`,
  );
const boxes = () =>
  synthetic(
    (i) =>
      `\x1b[0m\x1b[2J\x1b[H\x1b[38;2;${rgb(colour(i))}m${String.fromCodePoint(0x2500 + (i % 128))}`,
  );
const mixed = () =>
  synthetic(
    (i) =>
      `\x1b[0m\x1b[2J\x1b[H${i % 3 === 0 ? "\x1b[1m" : ""}\x1b[38;2;${rgb(colour(i * 7))}m\x1b[48;2;${rgb(colour(i + 3))}m${String.fromCharCode(33 + (i % 90))}`,
  );
const halves = () =>
  synthetic(
    (i) => `\x1b[0m\x1b[2J\x1b[H\x1b[38;2;${rgb(colour(i))}m\x1b[48;2;${rgb(colour(i + 7))}m\u2580`,
  );

/** Parses a message of the machines as wall.ts does, without windows: one piece per pixel. */
function pictureOf(bytes: Uint8Array): { number: number; pic: Pic } {
  const view = new Uint32Array(bytes.buffer, bytes.byteOffset, 6);
  const size = view[5];
  const entries = new Uint32Array(bytes.buffer, bytes.byteOffset + 24, size);
  const data = bytes.slice(24 + size * 4);
  const offsets = new Uint32Array(COUNT + 1);
  let next = 0,
    at = 0;
  for (const entry of entries) {
    const pixel = entry >>> 16;
    while (next <= pixel) offsets[next++] = at;
    at += entry & 0xffff;
  }
  offsets.fill(at, next);
  return { number: view[0], pic: { data, offsets } };
}

/** Real Doom pictures and the synthetic ones, in the order both passes replay them. */
async function record(): Promise<Op[]> {
  const source = await machines(10, 288);
  const ops: Op[] = [];
  const messages = source.messages();
  const key = (code: number, pressed: boolean) =>
    source.send(Uint8Array.from([107, Number(pressed), code]));
  const next = async (n: number) => {
    for (let i = 0; i < n; i++) {
      const { value } = await messages.next();
      const { number, pic } = pictureOf(value);
      ops.push({ pic });
      if (ops.length % 25 === 0) log(`steps ${ops.length}`);
      await source.send(
        Uint8Array.from([
          97,
          number & 255,
          (number >> 8) & 255,
          (number >>> 16) & 255,
          (number >>> 24) & 255,
        ]),
      );
    }
  };
  const snap = (name: string) => ops.push({ snap: name });
  await next(3);
  snap("01 title");
  await key(KEYS.Escape, true);
  await next(2);
  await key(KEYS.Escape, false);
  await next(12);
  snap("02 menu");
  await key(KEYS.Enter, true);
  await next(2);
  await key(KEYS.Enter, false);
  for (let i = 0; i < 4; i++) {
    await next(4);
    snap(`03 menu ${i + 1}`);
    await key(KEYS.Enter, true);
    await next(2);
    await key(KEYS.Enter, false);
  }
  await next(4);
  snap("04 wipe a");
  await next(2);
  snap("05 wipe b");
  await next(40);
  snap("06 game");
  await key(KEYS.Tab, true);
  await next(20);
  snap("07 automap");
  await key(KEYS.Tab, false);
  await next(10);
  snap("08 game again");
  ops.push({ pic: letters() });
  snap("09 letters");
  ops.push({ pic: inverse() });
  snap("10 inverse");
  ops.push({ pic: halves() });
  snap("11 half blocks");
  await key(KEYS.Escape, true);
  await next(3);
  await key(KEYS.Escape, false);
  await next(8);
  snap("12 menu over game");
  ops.push({ pic: boxes() });
  snap("13 box drawing");
  ops.push({ pic: mixed() });
  snap("14 mixed colours");
  await source.close();
  return ops;
}

type Readback = Uint8ClampedArray;
interface Shot {
  width: number;
  height: number;
  pixels: Readback;
}

/** Draws the operations with one picture view. Reads back the picture at each snapshot. */
async function run(kind: "surface" | "tiles", cell: number, ops: Op[], only?: string[]) {
  const stage = document.createElement("div");
  stage.style.cssText = "position:absolute;left:0;top:0";
  document.body.append(stage);
  const progress = document.createElement("div");
  document.body.append(progress);
  const view: any =
    kind === "surface"
      ? await SurfaceView.create(stage, ACROSS, DOWN, cell)
      : new TileView(stage, ACROSS, DOWN, 1, 1, true, cell);
  await view.start(progress);
  log(
    `${kind} cell ${JSON.stringify(view.cell)} canvases ${[...stage.querySelectorAll("canvas")].map((c) => c.width + "x" + c.height + "/" + c.style.width).join(" ")}`,
  );
  const shots = new Map<string, Shot>();
  for (const op of ops) {
    if ("pic" in op) {
      const show = await view.prepare(op.pic.data, op.pic.offsets);
      show();
    } else {
      if (only && !only.includes(op.snap)) continue;
      // The renderers draw in the task that shows a picture or in an animation frame after it.
      await new Promise((done) => requestAnimationFrame(() => done(null)));
      const canvases = [...stage.querySelectorAll("canvas")] as HTMLCanvasElement[];
      // The picture is the grid of the view; a renderer may add a gutter beyond it.
      const width = Math.round(view.cell.width * ACROSS);
      const height = view.cell.height * DOWN;
      const target = document.createElement("canvas");
      target.width = width;
      target.height = height;
      const context = target.getContext("2d", { willReadFrequently: true })!;
      for (const canvas of canvases) {
        prepareTerminalCanvasRead(canvas);
        context.drawImage(canvas, 0, 0);
      }
      shots.set(op.snap, {
        width,
        height,
        pixels: context.getImageData(0, 0, width, height).data.slice(),
      });
      if (op.snap.startsWith("06"))
        (((window as any).sample ??= {}), ((window as any).sample[kind] = target.toDataURL()));
    }
  }
  if (kind === "surface") view.dispose();
  else for (const band of view.bands) band.worker.terminate();
  stage.remove();
  progress.remove();
  return shots;
}

function compare(a: Shot, b: Shot) {
  let worst = 0,
    over = 0;
  for (let i = 0; i < a.pixels.length; i++) {
    const d = Math.abs(a.pixels[i] - b.pixels[i]);
    if (i % 4 !== 3 && d > worst) worst = d;
    if (i % 4 !== 3 && d > 1) over++;
  }
  let lit = 0;
  for (let i = 0; i < a.pixels.length; i += 4)
    if (a.pixels[i] + a.pixels[i + 1] + a.pixels[i + 2] > 0) lit++;
  const examples: string[] = [];
  for (let i = 0; i < a.pixels.length && examples.length < 6; i++) {
    if (i % 4 !== 3 && Math.abs(a.pixels[i] - b.pixels[i]) > 1) {
      const p = i >> 2;
      examples.push(
        `x${p % a.width},y${Math.floor(p / a.width)} c${i % 4} ${a.pixels[i]} vs ${b.pixels[i]}`,
      );
    }
  }
  return {
    lit,
    size: `${a.width}x${a.height}`,
    other: `${b.width}x${b.height}`,
    worstChannelDifference: worst,
    channelsOverOne: over,
    sameSize: a.width === b.width && a.height === b.height,
    examples,
  };
}

(window as any).compare = async (cell = 2) => {
  const ops = (window as any).ops ?? (await record());
  (window as any).ops = ops;
  log(`recorded ${ops.length} steps`);
  const names = ops.filter((o): o is { snap: string } => "snap" in o).map((o) => o.snap);
  const surface = await run("surface", cell, ops);
  log("surface drawn");
  const tiles = await run("tiles", cell, ops);
  log("tiles drawn");
  const result = names.map((name) => ({ name, ...compare(surface.get(name)!, tiles.get(name)!) }));
  return result;
};
(window as any).ready = true;
