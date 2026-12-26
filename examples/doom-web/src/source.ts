import type { Reply, Request } from "./machines.worker";
import { GAME, KERNEL } from "./assets";
import { DownloadError, type PackedFile } from "./data";
import { say, type Pair } from "./text";

const machine: Pair = ["machine", "Maschine"];

/** What a kernel knows about a PTY. */
export interface KernelState {
  cols: number;
  rows: number;
  program: number;
  name: string;
  canonical: boolean;
  echo: boolean;
}

/** Where the PTYs of the wall are. */
export interface Source {
  across: number;
  down: number;
  /** Which PTY belongs to a pixel. */
  name(pixel: number): string;
  /** Commands as in `take_command` of examples/doom-pty/pixels.h. */
  send(commands: Uint8Array): Promise<void>;
  ask(pixel: number): Promise<KernelState>;
  /** What the PTYs print, as `struct message` in pixels.h without its length. */
  messages(): AsyncGenerator<Uint8Array>;
  /** Ends everything that runs for the source, and frees its memory. */
  close(): void;
}

/** A Linux that runs examples/doom-pty/wall.c and has served this page. */
export async function server(): Promise<Source> {
  const [across, down, ...ptys] = new Uint32Array(await (await fetch("/info")).arrayBuffer());
  return {
    across,
    down,
    name: (pixel) => `/dev/pts/${ptys[pixel]}`,
    send: async (body) => {
      await fetch("/input", { method: "POST", body: body as BodyInit }).catch(() => {});
    },
    ask: async (pixel) => (await fetch("/pty/" + pixel)).json(),
    close: () => {},
    async *messages() {
      const reader = (await fetch("/stream")).body!.getReader();
      let chunk: Uint8Array = new Uint8Array(0);
      const take = async (size: number) => {
        const out = new Uint8Array(size);
        for (let filled = 0; filled < size; ) {
          if (!chunk.length) {
            const { value, done } = await reader.read();
            if (done) throw new Error("The server has ended the stream.");
            chunk = value;
          }
          const part = chunk.subarray(0, size - filled);
          out.set(part, filled);
          filled += part.length;
          chunk = chunk.subarray(part.length);
        }
        return out;
      };
      for (;;) {
        const length = new Uint32Array((await take(4)).buffer)[0];
        // Another page has taken the PTYs over.
        if (!length) return;
        yield await take(length);
      }
    },
  };
}

/** Doom quit; the machine that played it has stopped. */
export class DoomEnded extends Error {
  constructor() {
    super("Doom has ended");
    this.name = "DoomEnded";
  }
}

/** Linux machines in this page, one of them for Doom. */
export async function machines(
  count: number,
  megabytes: number,
  progress: (file: "kernel" | "game", received: number, total: number) => void = () => {},
): Promise<Source> {
  const worker = new Worker(new URL("./machines.worker.ts", import.meta.url), { type: "module" });
  const post = (request: Request, transfer: Transferable[] = []) =>
    worker.postMessage(request, transfer);
  const arrived: Uint8Array[] = [];
  const questions = new Map<number, ((state: KernelState) => void)[]>();
  let heard = () => {};
  let failed: Error | undefined;
  const info = await new Promise<Uint32Array>((ready, reject) => {
    worker.onmessage = ({ data }: MessageEvent<Reply>) => {
      if (data.type === "ready") ready(data.info);
      else if (data.type === "message") arrived.push(data.bytes);
      else if (data.type === "progress") progress(data.file, data.received, data.total);
      else if (data.type === "state") questions.get(data.pixel)?.shift()?.(JSON.parse(data.json));
      else if (data.type === "ended") failed = new DoomEnded();
      else
        reject(
          (failed = data.reason
            ? new DownloadError(data.reason, data.error)
            : new Error(data.error)),
        );
      heard();
    };
    worker.onerror = (event) => {
      reject((failed = new Error(event.message)));
      heard();
    };
    const absolute = (file: PackedFile) => ({
      ...file,
      url: new URL(file.url, document.baseURI).href,
    });
    post({
      type: "start",
      machines: count,
      megabytes,
      kernel: absolute(KERNEL),
      game: absolute(GAME),
    });
  }).catch((error: Error) => {
    worker.terminate();
    throw error;
  });
  const [across, down, ...ptys] = info;
  return {
    across,
    down,
    name: (pixel) =>
      `${say(machine)} ${(Math.floor(pixel / across) % count) + 1}, /dev/pts/${ptys[pixel]}`,
    send: async (bytes) => post({ type: "input", bytes }, [bytes.buffer]),
    close: () => worker.terminate(),
    ask: (pixel) =>
      new Promise((answer) => {
        questions.set(pixel, [...(questions.get(pixel) ?? []), answer]);
        post({ type: "state", pixel });
      }),
    async *messages() {
      for (;;) {
        while (!arrived.length && !failed) await new Promise<void>((done) => (heard = done));
        if (failed) throw failed;
        yield arrived.shift()!;
      }
    },
  };
}
