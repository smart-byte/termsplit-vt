import { createWasmTerminal, WebGPURenderer, type Terminal } from "@termsplit/terminal/wasm";

const output = document.querySelector<HTMLElement>("#terminal")!;
const rendererLabel = document.querySelector<HTMLElement>("#renderer")!;
const toggleButton = document.querySelector<HTMLButtonElement>("#toggle")!;
const clearButton = document.querySelector<HTMLButtonElement>("#clear")!;

// Mode 2027 draws the emoji sequence in the grapheme line as one glyph.
const banner = [
  "\x1b[?2027h\x1b[1;38;5;209mTermSplit VT\x1b[0m    Blood  →  WebAssembly  →  WebGPU / Canvas 2D",
  "",
  Array.from({ length: 32 }, (_, i) => `\x1b[48;5;${i + 17}m  `).join("") + "\x1b[0m",
  Array.from({ length: 32 }, (_, i) => `\x1b[48;5;${i + 185}m  `).join("") + "\x1b[0m",
  "",
  "  Wide text       こんにちは   界面",
  "  Graphemes       e\u0301   👩‍💻   🌍",
  "  Attributes      \x1b[1mBold\x1b[0m   \x1b[3mItalic\x1b[0m   \x1b[4mUnderline\x1b[0m",
  "",
  "Type to echo printable text. No shell is connected.",
  "",
].join("\r\n");

let mode: "webgpu" | "canvas" = "webgpu";
let term: Terminal | null = null;

async function mount(renderer: "webgpu" | "canvas"): Promise<void> {
  term?.dispose();
  output.replaceChildren();
  const next = await createWasmTerminal({
    cols: 68,
    rows: 18,
    scrollback: 1000,
    renderer,
    cursorBlink: true,
    theme: { background: "#111317", foreground: "#faf4eb", cursor: "#ff9069" },
  });
  term = next;
  next.open(output);
  const updateStatus = () => {
    if (next.renderer instanceof WebGPURenderer) {
      const status = next.renderer.getGPUStatus();
      rendererLabel.textContent =
        status.active === "webgpu" ? "WebGPU" : `Canvas (${status.reason ?? status.state})`;
    } else {
      rendererLabel.textContent = "Canvas";
    }
  };
  next.onRender(updateStatus);
  updateStatus();
  next.write(banner);
  next.onData((data) => {
    if (data === "\r") next.write("\r\n");
    else if (data === "\x7f") next.write("\b \b");
    else if (data.length <= 1024 && !/[\u0000-\u001f\u007f-\u009f]/.test(data)) next.write(data);
  });
}

await mount(mode);

toggleButton.addEventListener("click", () => {
  mode = mode === "webgpu" ? "canvas" : "webgpu";
  void mount(mode);
});

clearButton.addEventListener("click", () => {
  if (!term) return;
  term.write("\x1b[2J\x1b[H" + banner);
  term.focus();
});

window.addEventListener("pagehide", (event) => {
  if (!event.persisted) term?.dispose();
});
