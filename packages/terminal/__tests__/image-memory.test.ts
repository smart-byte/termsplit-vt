import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { expect, test } from "vitest";

/** The module refuses output above 3 GiB of memory, so one more call has the last GiB for itself. */

type Glue = typeof import("../lib/generated/termsplit_vt_wasm");

const MAX_IMAGE_BYTES = 160_000_000;
const NO_COLOR = 0xffffffff;
const wasmPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../lib/generated/termsplit_vt_wasm_bg.wasm",
);

async function terminal(instance: string) {
  const glue = (await import(
    /* @vite-ignore */ `../lib/generated/termsplit_vt_wasm.js?instance=${instance}`
  )) as Glue;
  const { memory } = glue.initSync({ module: readFileSync(wasmPath) });
  const colors = [NO_COLOR, NO_COLOR, NO_COLOR, new Uint32Array(0)] as const;
  return { memory, term: new glue.WasmTerminal(80, 24, 0, ...colors, MAX_IMAGE_BYTES) };
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type), data]);
  const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
  length.writeUInt32BE(data.length);
  sum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, sum]);
}

/** A PNG without compression that is packed as a whole: its file is as large as its pixels. */
function packedPng(side: number): Buffer {
  const head = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 6, 0, 0, 0]);
  head.writeUInt32BE(side, 0);
  head.writeUInt32BE(side, 4);
  const rows = deflateSync(Buffer.alloc(side * (side * 4 + 1)), { level: 0 });
  const signature = Buffer.from("\x89PNG\r\n\x1a\n", "latin1");
  return deflateSync(
    Buffer.concat([
      signature,
      chunk("IHDR", head),
      chunk("IDAT", rows),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

test("the largest image takes less memory than is left for one call", async () => {
  const { memory, term } = await terminal("image-memory");
  const side = Math.floor(Math.sqrt(MAX_IMAGE_BYTES / 4)) - 10;
  const data = packedPng(side).toString("base64");
  const before = memory.buffer.byteLength;
  for (let at = 0; at < data.length; at += 4000) {
    const more = at + 4000 < data.length ? 1 : 0;
    const keys = at === 0 ? `a=t,i=1,q=2,f=100,o=z,m=${more}` : `m=${more}`;
    term.write(new TextEncoder().encode(`\x1b_G${keys};${data.slice(at, at + 4000)}\x1b\\`));
  }
  expect(term.imageInfo(1)?.width).toBe(side);
  expect(memory.buffer.byteLength - before).toBeLessThan(2 ** 30);
  term.free();
}, 60_000);

test("reading a large image again takes no more memory", async () => {
  const { memory, term } = await terminal("image-pixels");
  const side = 3000;
  const data = deflateSync(Buffer.alloc(side * side * 4)).toString("base64");
  for (let at = 0; at < data.length; at += 4000) {
    const more = at + 4000 < data.length ? 1 : 0;
    const keys = at === 0 ? `a=t,i=1,q=2,f=32,s=${side},v=${side},o=z,m=${more}` : `m=${more}`;
    term.write(new TextEncoder().encode(`\x1b_G${keys};${data.slice(at, at + 4000)}\x1b\\`));
  }
  const sizes = [1, 2, 3].map(() => {
    expect(term.imagePixels(1)?.data.length).toBe(side * side * 4);
    term.update();
    term.imageInfo(1);
    return memory.buffer.byteLength;
  });
  expect(new Set(sizes).size).toBe(1);
  term.free();
}, 60_000);
