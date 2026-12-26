/// <reference lib="webworker" />
// The PTYs of the wall on Linux machines in the page: one plays Doom, the others have the PTYs of
// every n-th row of its picture. This worker copies the pictures from the one to the others and
// joins what their PTYs print into messages like those of examples/doom-pty/wall.c. The programs in
// the machines are doom.c and tab.c, next to it.
import type { Event, Machine } from "./linux.worker";
import { DownloadError, loadFile, type PackedFile } from "./data";

export type Request =
  | { type: "start"; machines: number; megabytes: number; kernel: PackedFile; game: PackedFile }
  /** Commands as in `take_command` of examples/doom-pty/pixels.h. */
  | { type: "input"; bytes: Uint8Array }
  | { type: "state"; pixel: number };
export type Reply =
  /** Columns, rows, then the number of every PTY in the /dev/pts of its machine. */
  | { type: "ready"; info: Uint32Array }
  /** Doom quit: the machine that plays it has stopped after its message. */
  | { type: "ended" }
  | { type: "message"; bytes: Uint8Array }
  | { type: "state"; pixel: number; json: string }
  | { type: "progress"; file: "kernel" | "game"; received: number; total: number }
  /** `reason` is set when a packed file did not load, see `DownloadError`. */
  | { type: "error"; error: string; reason?: DownloadError["reason"] };

const [WIDTH, HEIGHT] = [320, 200];
/**
 * Doom has quit when the machine stops and its console says so (tab.c), or when the machine stops in
 * `I_Quit`: the quit calls the exit functions through a pointer of another signature, which a
 * WebAssembly trap refuses.
 */
const DOOM_ENDED = "Doom ended with status";
const DOOM_QUIT = "I_Quit";
const PIXELS = WIDTH * HEIGHT;
/** Of `struct frames` in frames.h, in 32-bit words from its start. */
const FRAMES = {
  seq: 6,
  pixels: 10,
  sent: 10 + 2 * PIXELS,
  keys: 11 + 2 * PIXELS,
  turned: 43 + 2 * PIXELS,
};
/** Of `struct window` in tab.c, and of the messages in pixels.h. */
const WINDOW = { numbers: 1, frames: 2, messages: 3, sent: 5, states: 6, state: 7 };
const HEAD = 7;
const IN_FLIGHT = 2;
const DOOM_MEGABYTES = 96;

const post = (reply: Reply, transfer: Transferable[] = []) =>
  (self as DedicatedWorkerGlobalScope).postMessage(reply, transfer);
const fail = (error: unknown) =>
  post({
    type: "error",
    error: String(error),
    reason: error instanceof DownloadError ? error.reason : undefined,
  });

/**
 * Resolves once a number in shared memory is another one, which `Atomics.notify` announces. Gives up
 * after `ms`, with an error.
 */
async function change(words: Int32Array, at: number, old: number, ms = Infinity): Promise<void> {
  const end = performance.now() + ms;
  while (Atomics.load(words, at) === old) {
    const left = end - performance.now();
    if (left <= 0) throw new Error("A machine does not read its console.");
    await Atomics.waitAsync(words, at, old, left).value;
  }
}

/** How long a machine may leave its console full before it counts as stopped. */
const CONSOLE_WAIT_MS = 30_000;
/** Characters kept of what a machine says on its console. */
const OUTPUT_KEPT = 65_536;

/** A machine that runs tab.c with some arguments, seen from outside. */
class Computer {
  readonly bytes: Uint8Array;
  readonly words: Int32Array;
  private readonly input = new SharedArrayBuffer(8 + 65536);
  private readonly interrupt: Promise<(line: number) => void>;
  private output = "";
  private heard = () => {};
  private typing: Promise<void> = Promise.resolve();

  constructor(
    code: Uint8Array<ArrayBuffer>,
    kernel: WebAssembly.Module,
    megabytes: number,
    args: string,
  ) {
    const pages = megabytes * 16;
    const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
    this.bytes = new Uint8Array(memory.buffer);
    this.words = new Int32Array(memory.buffer);
    const worker = new Worker(new URL("./linux.worker.ts", import.meta.url), { type: "module" });
    const decoder = new TextDecoder();
    worker.onmessage = ({ data }: MessageEvent<Event>) => {
      if (data.type === "stopped") {
        if (this.output.includes(DOOM_ENDED) || data.reason.includes(DOOM_QUIT))
          post({ type: "ended" });
        else fail(`Linux has stopped (${data.reason}).\n${this.output}`);
      } else
        this.output = (this.output + decoder.decode(data.bytes, { stream: true })).slice(
          -OUTPUT_KEPT,
        );
      this.heard();
    };
    worker.onerror = (event) => fail(event.message);
    const commandLine = `quiet rdinit=/bin/tab -- ${args}`;
    worker.postMessage({ kernel: code, memory, input: this.input, commandLine } satisfies Machine);
    // An interrupt only changes the memory. No instance but this one would call out.
    const host = Object.fromEntries(
      WebAssembly.Module.imports(kernel).map(({ name }) => [name, () => {}]),
    );
    this.interrupt = WebAssembly.instantiate(kernel, { env: { memory }, host }).then(
      ({ exports }) => exports.wasm_raise_irq as (line: number) => void,
    );
  }

  /** The address that a program says after a word on the console. */
  async address(word: string): Promise<number> {
    for (;;) {
      const found = this.output.match(new RegExp(`${word} (\\d+)`));
      if (found) return Number(found[1]);
      await new Promise<void>((done) => (this.heard = done));
    }
  }

  /**
   * Types bytes on the console, after the bytes typed before. A full console makes the input wait
   * for the machine to read it. A machine that does not read for `CONSOLE_WAIT_MS` stops the wall.
   */
  type(bytes: ArrayLike<number>): Promise<void> {
    this.typing = this.typing.then(() => this.write(bytes)).catch(fail);
    return this.typing;
  }

  private async write(bytes: ArrayLike<number>): Promise<void> {
    const cursors = new Int32Array(this.input, 0, 2);
    const ring = new Uint8Array(this.input, 8);
    for (let at = 0; at < bytes.length; ) {
      const from = Atomics.load(cursors, 1);
      const consumed = Atomics.load(cursors, 0);
      const free = ring.length - (from - consumed);
      if (free <= 0) {
        await change(cursors, 0, consumed, CONSOLE_WAIT_MS);
        continue;
      }
      const size = Math.min(free, bytes.length - at);
      for (let i = 0; i < size; i++) ring[(from + i) % ring.length] = bytes[at + i];
      Atomics.store(cursors, 1, from + size);
      at += size;
      (await this.interrupt)(1);
    }
  }
}

/** The PTYs of one machine. */
interface Part {
  computer: Computer;
  /** In words, not bytes. */
  window: number;
  frames: number;
  taken: number;
  asked: Promise<unknown>;
}

let doom: Computer;
/** Of the shared pictures of Doom, in words. */
let frames = 0;
let parts: Part[] = [];
let sent = 0;
let acked = 0;
const waiting: (() => void)[] = [];

/** Waits until the page has taken enough messages that another one can be sent. */
async function admit(): Promise<void> {
  while (sent - acked >= IN_FLIGHT) await new Promise<void>((done) => waiting.push(done));
}

async function start(
  machines: number,
  megabytes: number,
  kernelFile: PackedFile,
  gameFile: PackedFile,
): Promise<void> {
  const report = (file: "kernel" | "game") => (received: number, total: number) =>
    post({ type: "progress", file, received, total });
  const [code, wad] = await Promise.all([
    loadFile(kernelFile, report("kernel")),
    loadFile(gameFile, report("game")),
  ]);
  const kernel = await WebAssembly.compile(code);
  doom = new Computer(code, kernel, DOOM_MEGABYTES, `-doom ${wad.byteLength}`);
  const computers = Array.from(
    { length: machines },
    (_, i) => new Computer(code, kernel, megabytes, `-rows ${i} ${machines}`),
  );
  doom.bytes.set(new Uint8Array(wad), await doom.address("data"));
  await doom.type([1]);
  parts = await Promise.all(
    computers.map(async (computer) => {
      const window = (await computer.address("window")) / 4;
      const at = computer.words[window + WINDOW.frames] / 4;
      return { computer, window, frames: at, taken: 0, asked: Promise.resolve() };
    }),
  );
  frames = (await doom.address("frames")) / 4;
  // `relay` reads a frame file only once it has the header, which Doom writes in its own machine.
  const header = doom.words.slice(frames, frames + FRAMES.seq);
  for (const part of parts) part.computer.words.set(header, part.frames);

  const info = new Uint32Array(2 + PIXELS);
  info.set([WIDTH, HEIGHT]);
  parts.forEach(({ computer: { words }, window }, first) => {
    for (let y = first, at = words[window + WINDOW.numbers] / 4; y < HEIGHT; y += machines) {
      info.set(words.subarray(at, at + WIDTH), 2 + y * WIDTH);
      at += WIDTH;
    }
  });
  post({ type: "ready", info }, [info.buffer]);
  await play();
}

/** Takes the next message of a machine, which is in its memory. */
async function take(part: Part): Promise<Uint32Array> {
  const { words } = part.computer;
  await change(words, part.window + WINDOW.sent, part.taken);
  part.taken++;
  const at = words[part.window + WINDOW.messages + (part.taken % IN_FLIGHT)];
  // A message may end within a word.
  return new Uint32Array(words.buffer, at, 1 + Math.ceil(words[at / 4] / 4)).slice();
}

const release = (part: Part) => {
  const { taken } = part;
  return part.computer.type([97, taken, taken >> 8, taken >> 16, taken >> 24].map((b) => b & 255));
};

/** Joins messages of machines, row by row of the picture. */
function join(messages: (Uint32Array | undefined)[], picture: number): Uint8Array {
  const found = messages.filter((m) => m !== undefined);
  const entries = found.reduce((sum, m) => sum + m[6], 0);
  const length = found.reduce((sum, m) => sum + m[0] + 4 - 4 * (HEAD + m[6]), 0);
  const out = new Uint8Array(4 * (HEAD - 1 + entries) + length);
  const head = new Uint32Array(out.buffer, 0, HEAD - 1 + entries);
  const painted = found.reduce((sum, m) => sum + m[3], 0);
  head.set([++sent, picture, painted, Math.max(...found.map((m) => m[4])), 0, entries]);
  let entry = HEAD - 1;
  let to = 4 * (HEAD - 1 + entries);
  const cursors = messages.map((m) => ({ entry: HEAD, byte: m ? 4 * (HEAD + m[6]) : 0 }));
  for (let y = 0; y < HEIGHT; y++) {
    const from = messages[y % messages.length];
    if (!from) continue;
    const cursor = cursors[y % messages.length];
    const row = Math.floor(y / messages.length);
    const moved = (y - row) * WIDTH;
    let size = 0;
    for (; cursor.entry < HEAD + from[6]; cursor.entry++) {
      const word = from[cursor.entry];
      if (word >>> 16 >= (row + 1) * WIDTH) break;
      head[entry++] = word + ((moved << 16) >>> 0);
      size += word & 0xffff;
    }
    out.set(new Uint8Array(from.buffer, cursor.byte, size), to);
    cursor.byte += size;
    to += size;
  }
  return out;
}

const send = (bytes: Uint8Array) => post({ type: "message", bytes }, [bytes.buffer]);

async function play(): Promise<void> {
  /** Doom's number of the newest picture on the PTYs. */
  let shown = 0;
  /** Those who wait for the message with a picture. */
  const wanted: ((message: Uint32Array) => void)[] = [];
  let joined = Promise.resolve();
  const serve = async (part: Part, i: number) => {
    let painted = 0;
    for (;;) {
      const message = await take(part);
      // A machine may write again only once the page has taken what it holds.
      await admit();
      void release(part);
      // Its number tells a picture. The time it took does not: a coarse clock says 0.
      if (message[2] !== painted) {
        painted = message[2];
        wanted[i](message);
        // Whatever comes later from this machine must not overtake the picture.
        await joined;
      } else {
        send(
          join(
            parts.map((_, k) => (k === i ? message : undefined)),
            shown,
          ),
        );
      }
    }
  };
  parts.forEach((part, i) => void serve(part, i).catch(fail));
  for (let picture = 1; ; picture++) {
    await admit();
    await change(doom.words, frames + FRAMES.seq, shown);
    const newest = Atomics.load(doom.words, frames + FRAMES.seq);
    const from = frames + FRAMES.pixels + (newest & 1) * PIXELS;
    const pixels = doom.words.slice(from, from + PIXELS);
    let finish = () => {};
    joined = new Promise((done) => (finish = done));
    const messages = await Promise.all(
      parts.map(({ computer, frames }, i) => {
        const message = new Promise<Uint32Array>((done) => (wanted[i] = done));
        computer.words.set(pixels, frames + FRAMES.pixels + (picture & 1) * PIXELS);
        Atomics.store(computer.words, frames + FRAMES.seq, picture);
        void computer.type([110]);
        return message;
      }),
    );
    shown = newest;
    send(join(messages, shown));
    finish();
  }
}

/** Asks a kernel about a PTY. */
function state(pixel: number): void {
  const { part, local } = owner(pixel);
  const { words, bytes } = part.computer;
  const at = part.window + WINDOW.states;
  part.asked = part.asked.then(async () => {
    const before = Atomics.load(words, at);
    await part.computer.type([113, local & 255, local >> 8]);
    await change(words, at, before);
    const from = 4 * (part.window + WINDOW.state);
    const text = bytes.slice(from, bytes.indexOf(0, from));
    post({ type: "state", pixel, json: new TextDecoder().decode(text) });
  });
}

function owner(pixel: number): { part: Part; local: number } {
  const y = Math.floor(pixel / WIDTH);
  const local = Math.floor(y / parts.length) * WIDTH + (pixel % WIDTH);
  return { part: parts[y % parts.length], local };
}

function input(bytes: Uint8Array): void {
  const u16 = (at: number) => bytes[at] | (bytes[at + 1] << 8);
  for (let at = 0, size = 0; at < bytes.length; at += size) {
    const letter = String.fromCharCode(bytes[at]);
    if (letter === "a") {
      acked = u16(at + 1) | (u16(at + 3) << 16);
      for (const done of waiting.splice(0)) done();
      size = 5;
    } else if (letter === "k") {
      const keys = new Int16Array(doom.bytes.buffer, 4 * (frames + FRAMES.keys), 64);
      const slot = Atomics.load(doom.words, frames + FRAMES.sent);
      Atomics.store(keys, slot % keys.length, (bytes[at + 1] << 8) | bytes[at + 2]);
      Atomics.store(doom.words, frames + FRAMES.sent, slot + 1);
      size = 3;
    } else if (letter === "l") {
      Atomics.add(doom.words, frames + FRAMES.turned, (u16(at + 1) << 16) >> 16);
      size = 3;
    } else if (letter === "m") {
      size = 2;
      for (const { computer } of parts) void computer.type(bytes.slice(at, at + size));
    } else {
      size = { s: 7, f: 4, t: 5 + u16(at + 3), r: 5 + u16(at + 3) }[letter] ?? 3;
      const { part, local } = owner(u16(at + 1));
      const command = bytes.slice(at, at + size);
      command.set([local & 255, local >> 8], 1);
      void part.computer.type(command);
    }
  }
}

self.onmessage = ({ data }: MessageEvent<Request>) => {
  try {
    if (data.type === "start")
      start(data.machines, data.megabytes, data.kernel, data.game).catch(fail);
    else if (data.type === "input") input(data.bytes);
    else state(data.pixel);
  } catch (error) {
    fail(error);
  }
};
