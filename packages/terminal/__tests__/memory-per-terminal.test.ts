import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

/**
 * Checks the per-terminal memory figures in README.md. Each measurement loads its own
 * module instance: freed memory of an earlier run would otherwise be reused.
 */

type Glue = typeof import("../lib/generated/termsplit_vt_wasm");

const COLUMNS = 80;
const ROWS = 24;
const SCROLLBACK_ROWS = 10_000;
const NO_COLOR = 0xffffffff;
const encoder = new TextEncoder();
const wasmPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../lib/generated/termsplit_vt_wasm_bg.wasm",
);

/** One screen of colored words. */
const colored = encoder.encode(
  Array.from({ length: ROWS }, (_, row) =>
    Array.from({ length: 11 }, (_, i) => `\x1b[${31 + ((row + i) % 7)}mword${i % 10} \x1b[0m`).join(
      "",
    ),
  ).join("\r\n"),
);

/** One screen in which every cell has a color of its own. */
const gradient = encoder.encode(
  Array.from({ length: ROWS }, (_, row) =>
    Array.from({ length: COLUMNS }, (_, col) => `\x1b[38;2;${row * 10};${col * 3};128mx`).join(""),
  ).join("\r\n"),
);

async function freshInstance(
  instance: string,
): Promise<{ glue: Glue; memory: WebAssembly.Memory }> {
  const glue = (await import(
    /* @vite-ignore */ `../lib/generated/termsplit_vt_wasm.js?instance=${instance}`
  )) as Glue;
  const { memory } = glue.initSync({ module: readFileSync(wasmPath) });
  return { glue, memory };
}

/**
 * Bytes of linear memory that one terminal takes. Memory is full just before the module makes it
 * larger, so the sizes at two such moments tell what the terminals between them take.
 */
async function bytesPerTerminal(
  instance: string,
  fill: ((terminal: InstanceType<Glue["WasmTerminal"]>) => void) | null,
  scrollback: number,
  count: number,
): Promise<number> {
  const { glue, memory } = await freshInstance(instance);
  const live: InstanceType<Glue["WasmTerminal"]>[] = [];
  const full: [terminals: number, bytes: number][] = [];
  let size = memory.buffer.byteLength;
  try {
    for (let i = 0; i < count; i++) {
      const terminal = new glue.WasmTerminal(
        COLUMNS,
        ROWS,
        scrollback,
        NO_COLOR,
        NO_COLOR,
        NO_COLOR,
        new Uint32Array(0),
      );
      live.push(terminal);
      fill?.(terminal);
      if (memory.buffer.byteLength === size) continue;
      full.push([i, size]);
      size = memory.buffer.byteLength;
    }
  } finally {
    for (const terminal of live) terminal.free();
  }
  // The first growths still pay for what the terminals share.
  const [first, last] = [full[2]!, full.at(-1)!];
  return (last[1] - first[1]) / (last[0] - first[0]);
}

describe("memory per terminal", () => {
  test("an empty 80x24 terminal stays near the figure in README", async () => {
    const bytes = await bytesPerTerminal("empty", null, SCROLLBACK_ROWS, 1300);
    expect(bytes).toBeGreaterThan(2_500);
    expect(bytes).toBeLessThan(3_100);
  });

  test("a screen of colored words stays near the figure in README", async () => {
    const bytes = await bytesPerTerminal(
      "colored",
      (terminal) => terminal.write(colored),
      SCROLLBACK_ROWS,
      1000,
    );
    expect(bytes).toBeGreaterThan(7_800);
    expect(bytes).toBeLessThan(9_400);
  });

  test("a screen with a color for every cell stays near the figure in README", async () => {
    const bytes = await bytesPerTerminal(
      "gradient",
      (terminal) => terminal.write(gradient),
      SCROLLBACK_ROWS,
      400,
    );
    expect(bytes).toBeGreaterThan(80_000);
    expect(bytes).toBeLessThan(100_000);
  });

  test("10,000 scrollback rows stay near the figure in README", async () => {
    const lines = encoder.encode(
      "row of text 0123456789 abcdefghijklmnopqrstuvwxyz\r\n".repeat(100),
    );
    const bytes = await bytesPerTerminal(
      "scrollback",
      (terminal) => {
        for (let row = 0; row < SCROLLBACK_ROWS; row += 100) terminal.write(lines);
      },
      SCROLLBACK_ROWS,
      40,
    );
    expect(bytes).toBeGreaterThan(630_000);
    expect(bytes).toBeLessThan(760_000);
  }, 60_000);

  test("10,000 rows of Chinese text shrink to what README says", async () => {
    const lines = encoder.encode(
      "\u7d42\u7aef\u306e\u884c 0123456789 \u6f22\u5b57\u304b\u306a\r\n".repeat(100),
    );
    const fill = (terminal: InstanceType<Glue["WasmTerminal"]>) => {
      for (let row = 0; row < SCROLLBACK_ROWS; row += 100) terminal.write(lines);
    };
    const before = await bytesPerTerminal("as it came", fill, SCROLLBACK_ROWS, 20);
    const after = await bytesPerTerminal(
      "compacted",
      (terminal) => {
        fill(terminal);
        while (terminal.compactScrollback());
      },
      SCROLLBACK_ROWS,
      60,
    );
    expect(after).toBeLessThan(before * 0.4);
  }, 60_000);
});
