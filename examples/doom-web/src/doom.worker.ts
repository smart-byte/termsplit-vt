/// <reference lib="webworker" />
/// <reference types="vite/client" />
// The page acknowledges an ANSI batch once it can take the next one.
// If the terminals fall behind, encode the latest available frame.
import { TileEncoder } from "./encode";
import { ExitError, wasiImports } from "./wasi";
import { DOOM_WASM, GAME } from "./assets";
import { DownloadError, loadFile } from "./data";

export type ToWorker =
  | { type: "start"; base: string; mode: number; panesX: number; panesY: number; grid: number }
  | { type: "grid"; panesX: number; panesY: number; grid: number }
  | { type: "key"; key: number; pressed: boolean }
  | { type: "ack" };

export type FromWorker =
  | { type: "ready" }
  | {
      type: "frame";
      /** Which pane layout the frame was encoded for; older ones are dropped. */
      grid: number;
      data: Uint8Array;
      offsets: Uint32Array;
      encodeMs: number;
      tics: number;
      source: number;
    }
  | { type: "log"; line: string }
  /** Bytes received of the game data and doom.wasm together. */
  | { type: "progress"; received: number }
  | { type: "loaded" }
  | { type: "error"; error: string; reason?: DownloadError["reason"] }
  | { type: "exit"; error: string };

interface DoomExports {
  memory: WebAssembly.Memory;
  _initialize(): void;
  doom_start(mode: number): void;
  doom_tick(): void;
  doom_key(pressed: number, key: number): void;
  doom_frame(): number;
  doom_palette(): number;
}

const TIC_MS = 1000 / 35;
const post = (message: FromWorker, transfer: Transferable[] = []) =>
  (self as DedicatedWorkerGlobalScope).postMessage(message, transfer);
// Doom sleeps while it waits for the next tic. Block properly when the page is
// cross-origin isolated; otherwise spin.
const sleeper = self.crossOriginIsolated ? new Int32Array(new SharedArrayBuffer(4)) : undefined;
let doom: DoomExports;
let encoder: TileEncoder;
let grid = 0;
let inFlight = false;
let pending = false;
let tics = 0;
let source = 0;
/** DG_DrawFrame calls during the current tick. */
let draws = 0;

function sleep(ms: number): void {
  if (sleeper) Atomics.wait(sleeper, 0, 0, ms);
  else for (const end = performance.now() + ms; performance.now() < end; );
}

function send(): void {
  const memory = new Uint8Array(doom.memory.buffer);
  const frame = memory.subarray(doom.doom_frame(), doom.doom_frame() + 320 * 200);
  // struct color is {b, g, r, a} per entry.
  const bgra = memory.subarray(doom.doom_palette(), doom.doom_palette() + 1024);
  const palette = new Uint8Array(768);
  for (let i = 0; i < 256; i++) {
    palette[i * 3] = bgra[i * 4 + 2];
    palette[i * 3 + 1] = bgra[i * 4 + 1];
    palette[i * 3 + 2] = bgra[i * 4];
  }
  const began = performance.now();
  const { data, offsets } = encoder.encode(frame, palette);
  post({ type: "frame", grid, data, offsets, encodeMs: performance.now() - began, tics, source }, [
    data.buffer,
    offsets.buffer,
  ]);
  inFlight = true;
  pending = false;
}

function run(): void {
  let next = performance.now();
  const loop = () => {
    const now = performance.now();
    if (now >= next) {
      try {
        draws = 0;
        doom.doom_tick();
      } catch (error) {
        post({ type: "exit", error: error instanceof ExitError ? error.message : String(error) });
        return;
      }
      tics++;
      // Fall behind gracefully instead of replaying a backlog.
      next = Math.max(next + TIC_MS, now - TIC_MS);
    }
    setTimeout(loop, Math.max(0, next - performance.now()));
  };
  loop();
}

/** Counts the starts; a start that failed or was replaced no longer reports or runs. */
let attempt = 0;

// base is the address of the page's folder: a worker resolves relative addresses against its own script.
function start(base: string, mode: number): void {
  const mine = ++attempt;
  void begin(mine, base, mode).catch((error: unknown) => {
    if (mine !== attempt) return;
    attempt++;
    post({
      type: "error",
      error: String(error),
      reason: error instanceof DownloadError ? error.reason : undefined,
    });
  });
}

async function begin(mine: number, base: string, mode: number): Promise<void> {
  const received = [0, 0];
  const report = (file: number) => (bytes: number) => {
    received[file] = bytes;
    if (mine === attempt) post({ type: "progress", received: received[0] + received[1] });
  };
  const [wasm, wad] = await Promise.all([
    loadFile({ ...DOOM_WASM, url: new URL(DOOM_WASM.url, base).href }, report(0)),
    loadFile({ ...GAME, url: new URL(GAME.url, base).href }, report(1)),
  ]);
  if (mine !== attempt) return;
  post({ type: "loaded" });
  const files = new Map([["freedoom1.wad", new Uint8Array(wad)]]);
  const { instance } = await WebAssembly.instantiate(wasm, {
    wasi_snapshot_preview1: wasiImports(
      files,
      () => doom.memory,
      (line) => post({ type: "log", line }),
    ),
    env: {
      now_ms: () => Math.floor(performance.now()) >>> 0,
      sleep_ms: sleep,
      // A screen wipe draws many frames inside one tick: every one of them is sent.
      draw_frame: () => {
        source++;
        if (++draws > 1 || !inFlight) send();
        else pending = true;
      },
    },
  });
  doom = instance.exports as unknown as DoomExports;
  doom._initialize();
  doom.doom_start(mode);
  post({ type: "ready" });
  run();
}

self.onmessage = (event: MessageEvent<ToWorker>) => {
  const message = event.data;
  switch (message.type) {
    case "start":
      encoder = new TileEncoder(message.panesX, message.panesY);
      grid = message.grid;
      start(message.base, message.mode);
      break;
    case "grid":
      encoder = new TileEncoder(message.panesX, message.panesY);
      grid = message.grid;
      break;
    case "key":
      doom?.doom_key(message.pressed ? 1 : 0, message.key);
      break;
    case "ack":
      inFlight = false;
      if (pending) send();
      break;
  }
};
