// Creates and frees terminals of the browser module in rounds and reports the module's memory and
// the resident size of the process after each round. A leak shows as growth that does not level off.
//
//   node churn.mjs --module DIR [--rounds N] [--per-round M]
//
// Every terminal gets a short plan of output (text, colors, a resize, a snapshot and a restore), so
// that the engine allocates rows, styles and scrollback before it is freed.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 ? +argv[i + 1] : fallback;
};
const dir = argv.indexOf("--module") >= 0 ? resolve(argv[argv.indexOf("--module") + 1]) : null;
const rounds = opt("--rounds", 10);
const perRound = opt("--per-round", 500);
if (!dir) {
  console.error("usage: node churn.mjs --module DIR [--rounds N] [--per-round M]");
  process.exit(2);
}
const glue = await import(pathToFileURL(join(dir, "termsplit_vt_wasm.js")).href);
const exports = await glue.default({
  module_or_path: readFileSync(join(dir, "termsplit_vt_wasm_bg.wasm")),
});
const { WasmTerminal } = glue;
const enc = new TextEncoder();
const text = enc.encode(
  "\x1b[1;31mred bold\x1b[0m plain text 漢字 \x1b[4:3mcurly\x1b[0m\r\n".repeat(40) +
    "\x1b]8;;https://example.invalid/x\x1b\\link\x1b]8;;\x1b\\\r\n",
);
const DEFAULT = 0xffffffff;
for (let round = 1; round <= rounds; round++) {
  for (let k = 0; k < perRound; k++) {
    const t = new WasmTerminal(
      80 + (k % 40),
      24 + (k % 10),
      2000,
      DEFAULT,
      DEFAULT,
      DEFAULT,
      new Uint32Array(0),
    );
    t.write(text);
    t.resize(40, 12);
    t.write(text);
    const snap = t.snapshot();
    const u = new WasmTerminal(40, 12, 2000, DEFAULT, DEFAULT, DEFAULT, new Uint32Array(0));
    u.restoreSnapshot(snap);
    u.free();
    t.free();
  }
  const mem = exports.memory.buffer.byteLength;
  const rss = process.memoryUsage().rss;
  console.log(`round=${round} terminals=${round * perRound} wasm_memory=${mem} rss=${rss}`);
}
