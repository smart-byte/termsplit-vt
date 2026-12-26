import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { load } from "./load.mjs";

const { TileEncoder } = await load("./src/encode.ts");
const { VtEngine } = await load("../../packages/terminal/lib/vt-engine.ts");
const vt = await VtEngine.load(
  readFileSync(
    new URL("../../packages/terminal/lib/generated/termsplit_vt_wasm_bg.wasm", import.meta.url),
  ),
);

test("the first half-block can use palette entry 255 for both pixels", () => {
  const encoder = new TileEncoder(20, 20);
  const frame = new Uint8Array(320 * 200).fill(255);
  const palette = new Uint8Array(768);
  palette.set([24, 102, 233], 765);
  const { offsets, data } = encoder.encode(frame, palette);
  const term = vt.createTerminal(encoder.cols, encoder.rows, { scrollbackLimit: 1 });
  try {
    term.write(data.subarray(offsets[0], offsets[1]));
    for (let y = 0; y < encoder.rows; y++) {
      for (const cell of term.getLine(y)) {
        assert.equal(cell.codepoint, 0x2580);
        assert.deepEqual([cell.fg_r, cell.fg_g, cell.fg_b], [24, 102, 233]);
        assert.deepEqual([cell.bg_r, cell.bg_g, cell.bg_b], [24, 102, 233]);
      }
    }
    assert.equal(encoder.encode(frame, palette).data.length, 0);
  } finally {
    term.free();
  }
});
