import init, { WasmTerminal } from "../../blood/wasm/js/termsplit_vt_wasm.js";
import { readFile } from "node:fs/promises";

await init({
  module_or_path: await readFile(
    new URL("../../packages/terminal/lib/generated/termsplit_vt_wasm_bg.wasm", import.meta.url),
  ),
});
const term = new WasmTerminal(80, 24, 10_000, 0xe6e3dc, 0x111317, 0xff9069, new Uint32Array());
term.write(new TextEncoder().encode("\x1b[1mhello\x1b[0m\r\n"));
console.log(term.update(), term.snapshot().length);
term.free();
