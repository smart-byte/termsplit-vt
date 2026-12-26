import {
  createWasmTerminal,
  RenderCoordinator,
  WebGPURenderer,
  type Terminal,
} from "@termsplit/terminal/wasm";

const grid = document.querySelector<HTMLElement>("#grid")!;
const statusEl = document.querySelector<HTMLElement>("#status")!;
const coordinator = new RenderCoordinator();
const terminals: Terminal[] = [];

const PANE_COUNT = 6;
for (let i = 0; i < PANE_COUNT; i++) {
  const host = document.createElement("div");
  host.className = "pane";
  grid.appendChild(host);

  const term = await createWasmTerminal({
    cols: 36,
    rows: 12,
    scrollback: 500,
    renderer: "webgpu",
    renderCoordinator: coordinator,
    autoFocus: i === 0,
    theme: { background: "#111317", foreground: "#e5e7eb" },
  });
  term.open(host);
  term.write(`\x1b[1;38;5;${39 + i * 30}mPane #${i + 1}\x1b[0m\r\nShared WebGPU atlas\r\n`);
  terminals.push(term);
}

let tick = 0;
const timer = window.setInterval(() => {
  tick += 1;
  const idx = tick % terminals.length;
  terminals[idx].write(`tick ${String(tick).padStart(4, "0")}  \x1b[32mOK\x1b[0m\r\n`);
  const first = terminals[0]?.renderer;
  if (first instanceof WebGPURenderer) {
    const s = first.getGPUStatus();
    statusEl.textContent = `${s.active} · atlas ${((s.sharedAtlasBytes ?? s.atlasBytes) / 1024).toFixed(0)} KiB · ${s.activeSurfaces ?? 1} surfaces`;
  }
}, 120);

window.addEventListener("pagehide", () => {
  clearInterval(timer);
  for (const term of terminals) term.dispose();
});
