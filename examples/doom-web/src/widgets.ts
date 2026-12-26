import { frameStats } from "./frame-stats";
import { createWasmTerminal, RenderCoordinator, type Terminal } from "@termsplit/terminal/wasm";
import type { FromWorker, ToWorker } from "./doom.worker";
import { DEMO_BYTES } from "./assets";
import { DownloadError } from "./data";
import { doomKey, HeldKeys } from "./held-keys";
import { gridParam, LAYOUTS, wholeParam } from "./options";
import { KEYS } from "./keys";
import { count, failureText, linkLanguages, localize, megabytes, say, shared } from "./text";

const text = {
  about: [
    "Doom runs in terminal panes. Each pane is a terminal widget with an engine of its own, and Doom writes its picture into them.",
    "Doom läuft in Terminal-Fenstern. Jedes ist ein Terminal-Widget mit eigener Engine, und Doom schreibt sein Bild hinein.",
  ],
  browsers: [
    "Runs in a current Chrome, Edge, Firefox or Safari on a computer, fastest with WebGPU.",
    "Läuft in einer aktuellen Version von Chrome, Edge, Firefox oder Safari auf einem Computer, am schnellsten mit WebGPU.",
  ],
  download: [
    "Loads about {mb} MB: the game data, the Doom engine and the terminal engine. Nothing loads before you press Play.",
    "Lädt rund {mb} MB: die Spieldaten, die Doom-Engine und die Terminal-Engine. Vor dem Klick auf „Spielen“ wird nichts geladen.",
  ],
  starting: ["Starting Doom", "Doom startet"],
  notStarted: ["Not started", "Nicht gestartet"],
  terminal: ["1 terminal", "1 Terminal"],
  terminals: ["{count} terminals", "{count} Terminals"],
  terminalInput: ["Terminal input", "Terminal-Eingabe"],
  layouts: ["Terminals", "Terminals"],
  help: [
    "Arrows or WASD move, F shoots, Space or E opens, Esc opens the menu. F6 moves to the controls.",
    "Pfeiltasten oder WASD bewegen, F schießt, Leertaste oder E öffnet, Esc öffnet das Menü. F6 führt zu den Bedienelementen.",
  ],
  resize: [
    "Press [ or ] for fewer or more terminals.",
    "[ oder ] drücken für weniger oder mehr Terminals.",
  ],
  stats: [
    "{terminals}, {shown} of {source} frames per second shown, {kb} KB per frame, {engines} ms in the engines, {paint} ms to draw",
    "{terminals}, {shown} von {source} Bildern pro Sekunde angezeigt, {kb} KB pro Bild, {engines} ms in den Engines, {paint} ms zum Zeichnen",
  ],
  stopped: [
    'Doom stopped because of an error. "Try again" reloads the page.',
    "Doom wurde wegen eines Fehlers angehalten. „Erneut versuchen“ lädt die Seite neu.",
  ],
  ended: ["Doom has ended.", "Doom wurde beendet."],
  playAgain: ["Play again", "Noch einmal spielen"],
} as const;
const table = { ...shared, ...text };
/** The number of terminals in words, with the singular for one. */
const terminalsOf = (panes: number) =>
  panes === 1 ? say(table.terminal) : say(table.terminals, { count: count(panes) });
const params = new URLSearchParams(location.search);
/** Whether Doom runs; nothing starts before Play. */
let running = false;
const renderer = params.get("renderer") === "canvas" ? "canvas" : "webgpu";
const stage = document.getElementById("stage")!;
const hud = document.getElementById("hud")!;
const stats = document.getElementById("stats")!;
/** Says why Doom does not run, in place of the numbers. */
const problem = document.getElementById("problem")!;
const buttons = document.getElementById("layouts")!;
const retry = document.getElementById("retry") as HTMLButtonElement;
if (params.get("hud") === "0") hud.hidden = true;

// One paint per display frame for every pane: panes painting in different
// frames would tear Doom's single image apart along the pane borders.
const coordinator = new RenderCoordinator({ frameBudgetMs: 100 });
const worker = new Worker(new URL("./doom.worker.ts", import.meta.url), { type: "module" });
const send = (message: ToWorker) => worker.postMessage(message);

let panes: Terminal[] = [];
let grid = 0;
let layout: readonly [number, number] = gridParam(params.get("grid"), [8, 8]);

/** Aim for 4:3 at 320×200, with two source pixels per cell. */
function cellSize([px, py]: readonly [number, number]) {
  const gap = px > 20 ? 1 : 3;
  const width = innerWidth - 48 - (px - 1) * gap;
  const height = innerHeight - (hud.hidden ? 32 : 96) - (py - 1) * gap;
  const cell = Math.max(2, Math.floor(Math.min(width / 320, height / 240)));
  // Menlo's advance is 0.602 em; round() in the renderer lands on `cell`.
  const fontSize = cell / 0.602;
  const face = Math.round(fontSize * 1.164);
  return { fontSize, lineHeight: Math.round(cell * 1.2 * 2) / face, gap };
}

async function build(next: readonly [number, number]): Promise<void> {
  layout = next;
  const generation = ++grid;
  const [px, py] = next;
  const { fontSize, lineHeight, gap } = cellSize(next);
  const created = await Promise.all(
    Array.from({ length: px * py }, () =>
      createWasmTerminal({
        cols: 320 / px,
        rows: Math.floor(100 / py),
        fontSize,
        lineHeight,
        fontFamily: "Menlo, monospace",
        renderer,
        renderCoordinator: coordinator,
        cursorBlink: false,
        autoFocus: false,
        disableStdin: true,
        disableDefaultAddons: ["search", "links"],
        scrollback: 1,
        smoothScrollDuration: 0,
        theme: { background: "#000000" },
        accessibilityLabel: say(table.terminalInput),
      }),
    ),
  );
  if (generation !== grid) {
    for (const term of created) term.dispose();
    return;
  }
  for (const term of panes) term.dispose();
  stage.replaceChildren();
  stage.style.gridTemplateColumns = `repeat(${px}, max-content)`;
  stage.style.gap = `${gap}px`;
  for (const term of created) {
    const host = document.createElement("div");
    host.className = "pane";
    stage.append(host);
    term.open(host);
    // Clip the scrollbar gutter: there is no history to scroll, and panes meet edge to edge.
    const cell = term.renderer!.getMetrics();
    host.style.width = `${term.cols * cell.width}px`;
    host.style.height = `${term.rows * cell.height}px`;
  }
  panes = created;
  send({ type: "grid", panesX: px, panesY: py, grid });
  for (const button of buttons.querySelectorAll("button"))
    button.ariaPressed = String(button.dataset.layout === `${px}x${py}`);
}

/** Shows Doom in another layout. */
const change = (next: readonly [number, number]) => void build(next).catch(fail);

for (const [x, y] of LAYOUTS) {
  const button = document.createElement("button");
  button.textContent = `${x * y}`;
  button.setAttribute("aria-label", terminalsOf(x * y));
  button.dataset.layout = `${x}x${y}`;
  button.onclick = () => change([x, y]);
  buttons.append(button);
}

// Presentation stats, sampled twice a second.
let frames = 0;
let presented = 0;
let firstFrameMs = 0;
let lastPresentation = -1;
let bytes = 0;
let parseMs = 0;
let encodeMs = 0;
let tics = 0;
let lastTics = 0;
let source = 0;
worker.onmessage = (event: MessageEvent<FromWorker>) => {
  const message = event.data;
  if (message.type === "frame") {
    if (message.grid !== grid || message.offsets.length !== panes.length + 1) {
      send({ type: "ack" });
      return;
    }
    const start = performance.now();
    for (let i = 0; i < panes.length; i++)
      if (message.offsets[i + 1] > message.offsets[i])
        panes[i].write(message.data.subarray(message.offsets[i], message.offsets[i + 1]));
    const elapsed = performance.now() - start;
    requestAnimationFrame((time) => {
      if (message.grid === grid) {
        source = message.source;
        parseMs += elapsed;
        encodeMs += message.encodeMs;
        bytes += message.data.length;
        frames++;
        // Wipes can queue multiple updates before the same display frame.
        if (time !== lastPresentation) {
          if (!presented) firstFrameMs = performance.now();
          presented++;
          lastPresentation = time;
        }
        tics = message.tics;
      }
      send({ type: "ack" });
    });
  } else if (message.type === "log") console.debug(message.line);
  else if (message.type === "progress")
    stats.textContent = say(table.progress, {
      received: Math.floor(message.received / 1e6),
      total: megabytes(DEMO_BYTES),
    });
  else if (message.type === "loaded") stats.textContent = say(table.starting);
  else if (message.type === "ready") running = true;
  else if (message.type === "error")
    fail(
      message.reason ? new DownloadError(message.reason, message.error) : new Error(message.error),
    );
  else if (message.type === "exit") {
    console.info(message.error);
    halt(say(table.ended), say(table.playAgain), start);
  }
};
worker.onerror = (event) => fail(new Error(event.message || "The Doom worker failed to load"));

/**
 * Shows why Doom did not start or stopped, and a button for another try. A failed download starts
 * over in the page. Anything else loads the page anew, which also gives its memory back.
 */
function fail(error: Error): void {
  console.error(error);
  halt(
    running ? say(table.stopped) : failureText(error),
    say(shared.retry),
    error instanceof DownloadError ? start : () => location.reload(),
  );
}

/** Shows that Doom does not run, and what the visitor can do. The last picture stays. */
function halt(text: string, action: string, act: () => void): void {
  running = false;
  held.releaseAll();
  stats.textContent = "";
  problem.textContent = text;
  retry.textContent = action;
  retry.onclick = act;
  retry.hidden = false;
  retry.focus();
}

let last = performance.now();
let lastPresented = 0;
let lastSource = 0;
setInterval(() => {
  if (!running || !presented) return;
  const now = performance.now();
  const seconds = (now - last) / 1000;
  const frame = frameStats.take();
  const shown = frames || 1;
  const report = {
    panes: panes.length,
    grid: layout.join("x"),
    presented,
    source,
    firstFrameMs: Math.round(firstFrameMs),
    ticks: tics,
    sampledAt: now,
    webgpuPanes: panes.filter(
      (term) =>
        (term.renderer as { getGPUStatus?(): { active: string } } | undefined)?.getGPUStatus?.()
          .active === "webgpu",
    ).length,
    doomFps: Math.round((tics - lastTics) / seconds),
    sourceFps: +((source - lastSource) / seconds).toFixed(1),
    shownFps: +((presented - lastPresented) / seconds).toFixed(1),
    displayFps: Math.round(frame.frames / seconds),
    kbPerFrame: Math.round(bytes / shown / 1024),
    parseMs: +(parseMs / shown).toFixed(2),
    encodeMs: +(encodeMs / shown).toFixed(2),
    paintMs: +(frame.callbackMs / Math.max(1, frame.frames)).toFixed(2),
    worstFrameMs: +frame.worstMs.toFixed(1),
  };
  Object.assign(window, { doomStats: report });
  stats.textContent = say(table.stats, {
    terminals: terminalsOf(report.panes),
    shown: Math.round(report.shownFps),
    source: Math.round(report.sourceFps),
    kb: report.kbPerFrame,
    engines: report.parseMs,
    paint: report.paintMs,
  });
  frames = bytes = parseMs = encodeMs = 0;
  lastPresented = presented;
  lastSource = source;
  lastTics = tics;
  last = now;
}, 500);

const held = new HeldKeys();
window.addEventListener("keydown", (event) => {
  if (!running) return;
  const control = (event.target as HTMLElement).closest<HTMLElement>("button, a");
  // F6 moves the keyboard to the controls, and Esc from there back to Doom.
  if (event.code === "F6") buttons.querySelector("button")!.focus();
  else if (event.code === "Escape" && control) control.blur();
  else {
    const key = doomKey(event);
    if (key === undefined) {
      if (event.code === "BracketLeft") step(-1);
      if (event.code === "BracketRight") step(1);
      return;
    }
    if (held.press(key)) send({ type: "key", key, pressed: true });
  }
  event.preventDefault();
});
window.addEventListener("keyup", (event) => {
  const key = KEYS[event.code];
  if (key === undefined || !held.release(key)) return;
  event.preventDefault();
  send({ type: "key", key, pressed: false });
});
// A browser sends no keyup for keys held while the window loses focus or the page is hidden.
function releaseKeys(): void {
  for (const key of held.releaseAll()) send({ type: "key", key, pressed: false });
}
addEventListener("blur", releaseKeys);
document.addEventListener("visibilitychange", () => document.hidden && releaseKeys());
hud.addEventListener("click", (event) => {
  // Space and Enter are for Doom again once a button was clicked with the mouse.
  if (event.detail) (event.target as HTMLElement).closest("button")?.blur();
});

/** Goes `by` layouts on, up to the first or the last one. */
function step(by: number): void {
  const at = LAYOUTS.findIndex(([x, y]) => x === layout[0] && y === layout[1]);
  const to = LAYOUTS[at + by];
  if (to) change(to);
}

/** Opens the terminals. */
async function openTerminals(): Promise<void> {
  await build(layout);
  // ?tour: walk through every layout, for screen recordings.
  if (params.has("tour")) {
    let next = LAYOUTS.findIndex(([x, y]) => x === layout[0] && y === layout[1]);
    setInterval(
      () => change(LAYOUTS[(next = (next + 1) % LAYOUTS.length)]),
      wholeParam(params.get("tour"), 1000, 60_000, 6000),
    );
  }
}

/** Starts the terminals when there are none yet, and then Doom. */
async function begin(): Promise<void> {
  retry.hidden = true;
  problem.textContent = "";
  stats.textContent = say(table.notStarted);
  if (!panes.length) await openTerminals();
  last = performance.now();
  send({
    type: "start",
    base: new URL(".", document.baseURI).href,
    mode: params.has("play") ? 1 : 0,
    panesX: layout[0],
    panesY: layout[1],
    grid,
  });
}

/** What the buttons Play, Try again and Play again do. */
function start(): void {
  begin().catch(fail);
}

// The start screen says what the page loads, and begins nothing before the visitor presses Play.
localize(table);
linkLanguages();
document.getElementById("start-download")!.textContent = say(table.download, {
  mb: megabytes(DEMO_BYTES),
});
stats.textContent = say(table.notStarted);
const startPlay = document.getElementById("start-play") as HTMLButtonElement;
if (matchMedia("(pointer: coarse)").matches) {
  document.getElementById("start-message")!.hidden = false;
  startPlay.hidden = true;
} else {
  startPlay.onclick = () => {
    document.getElementById("start")!.hidden = true;
    hud.inert = false;
    stage.inert = false;
    start();
  };
}
