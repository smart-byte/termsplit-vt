import { createWasmTerminal } from "@termsplit/terminal/wasm";

const term = await createWasmTerminal({
  cols: 80,
  rows: 24,
  renderer: "webgpu", // falls back to Canvas 2D when WebGPU is unavailable
  cursorBlink: true,
  theme: { background: "#111317", foreground: "#e6e3dc" },
});
term.open(document.getElementById("terminal")!);
term.write("Hello, \x1b[1mTermSplit\x1b[0m!\r\n");
