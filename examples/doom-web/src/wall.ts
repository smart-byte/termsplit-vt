// Doom on a wall of PTYs: one terminal for each of them, drawn as one picture. The PTYs are on Linux
// machines in this page, or on the one that serves it (examples/doom-pty/wall.c). A pixel that is clicked gets a window of its own, which takes over the state of its
// terminal and can then have any size and run any program.
import { createWasmTerminal, type Terminal } from "@termsplit/terminal/wasm";
import { doomKey, HeldKeys } from "./held-keys";
import { machinesParam, megabytesParam } from "./options";
import { count as formatCount, linkLanguages, localize, say, shared, type Pair } from "./text";
import { KEYS } from "./keys";
import { DoomEnded, machines, server, type KernelState, type Source } from "./source";
import { SurfaceView, type Picture } from "./surface-view";
import {
  begin,
  choose,
  claim,
  failed,
  hideStart,
  loading,
  otherTab,
  progress,
  refuse,
  refusal,
  starting,
} from "./start";

/** Bytes kept of the last output of every PTY. */
const TAIL = 48;
/** Height in CSS pixels from which on a pixel of the wall has room for text. */
const LABEL_HEIGHT = 44;
/** All but the first have about the shape of a pixel, so that they fill it. */
const SIZES = [
  [1, 1],
  [20, 12],
  [40, 24],
  [80, 48],
  [120, 72],
] as const;
const MODES: [number, Pair][] = [
  [1, ["application cursor keys", "Cursortasten der Anwendung"]],
  [6, ["origin", "Ursprung"]],
  [7, ["autowrap", "automatischer Umbruch"]],
  [25, ["cursor", "Cursor"]],
  [1000, ["mouse clicks", "Mausklicks"]],
  [1002, ["mouse drags", "Ziehen mit der Maus"]],
  [1006, ["SGR mouse", "SGR-Maus"]],
  [1049, ["alternate screen", "alternativer Bildschirm"]],
  [2004, ["bracketed paste", "Bracketed Paste"]],
];

const copy = {
  inspector: ["Terminal of the pixel", "Terminal des Pixels"],
  leave: ["Back to Doom", "Zurück zu Doom"],
  sizes: ["Size in columns and rows", "Größe in Spalten und Zeilen"],
  freeze: ["Freeze", "Anhalten"],
  shell: ["Run a shell", "Shell starten"],
  nested: ["Run Doom", "Doom starten"],
  reset: ["Reset", "Zurücksetzen"],
  keys: [
    "Esc leaves this terminal. Ctrl+[ sends Escape unless the program uses the Kitty keyboard protocol.",
    "Esc verlässt dieses Terminal. Strg+[ sendet Escape, außer das Programm nutzt das Kitty-Tastaturprotokoll.",
  ],
  bytesRegion: ["Last bytes read from the PTY", "Zuletzt vom PTY gelesene Bytes"],
  numbers: ["Numbers, updated every second", "Zahlen, jede Sekunde aktualisiert"],
  terminals: ["terminals", "Terminals"],
  framesPerSecond: ["frames per second", "Bilder pro Sekunde"],
  writtenPerFrame: ["written per frame", "geschrieben pro Bild"],
  kbPerSecond: ["KB per second", "KB pro Sekunde"],
  msKernel: ["ms in the kernel", "ms im Kernel"],
  msEngines: ["ms in the engines", "ms in den Engines"],
  newGame: ["New game", "Neues Spiel"],
  aim: ["Mouse aim (M)", "Mit Maus zielen (M)"],
  write: ["Write", "Schreiben"],
  writes: ["What Doom writes", "Was Doom schreibt"],
  changed: ["Changed pixels", "Geänderte Pixel"],
  every: ["Every pixel", "Jedes Pixel"],
  pixelForm: ["Open the terminal of a pixel", "Terminal eines Pixels öffnen"],
  column: ["Column", "Spalte"],
  row: ["Row", "Zeile"],
  open: ["Open", "Öffnen"],
  notStarted: ["Not started", "Nicht gestartet"],
  hint: [
    "Arrows or WASD move, F shoots, Space opens, Shift runs, Esc opens the menu. Press M to aim with the mouse. Click a pixel to open its terminal. F6 moves to the controls.",
    "Pfeiltasten oder WASD bewegen, F schießt, Leertaste öffnet, Umschalt rennt, Esc öffnet das Menü. Mit M zielst du mit der Maus. Klicke auf ein Pixel, um sein Terminal zu öffnen. F6 führt zu den Bedienelementen.",
  ],
  aiming: [
    "The mouse turns, a click shoots. WASD moves, Space opens doors, 1 to 7 change the weapon. Esc gives the pointer back.",
    "Die Maus dreht, ein Klick schießt. WASD bewegt, Leertaste öffnet Türen, 1 bis 7 wechseln die Waffe. Esc gibt den Mauszeiger zurück.",
  ],
  maxWindows: [
    "{count} terminals are open. Stop the program in one or reset it, then open another.",
    "{count} Terminals sind geöffnet. Beende in einem das Programm oder setze es zurück, bevor du ein weiteres öffnest.",
  ],
  keysHere: [
    "Keys go to this terminal. Esc leaves it. Ctrl+[ sends Escape unless the program uses the Kitty keyboard protocol. Click another pixel, or drag and scroll to look around.",
    "Tastendrücke gehen an dieses Terminal. Esc verlässt es. Strg+[ sendet Escape, außer das Programm nutzt das Kitty-Tastaturprotokoll. Klicke auf ein anderes Pixel, oder ziehe und scrolle, um dich umzusehen.",
  ],
  waiting: ["Waiting for the first picture", "Warten auf das erste Bild"],
  otherWindow: [
    "Doom is open in another window. Reload to take it back.",
    "Doom läuft in einem anderen Fenster. Lade die Seite neu, um es zurückzuholen.",
  ],
  waitingServer: ["Waiting for the server", "Warten auf den Server"],
  stopped: [
    'The wall stopped because a machine or the drawing failed. "Try again" reloads the page.',
    "Die Wand wurde angehalten, weil ein Linux-Rechner oder die Darstellung ausgefallen ist. „Erneut versuchen“ lädt die Seite neu.",
  ],
  deviceLost: [
    'The wall stopped because the graphics device was lost and could not be restored. "Try again" reloads the page.',
    "Die Wand wurde angehalten, weil das Grafikgerät verloren ging und sich nicht wiederherstellen ließ. „Erneut versuchen“ lädt die Seite neu.",
  ],
  pixel: ["Pixel {name}", "Pixel {name}"],
  program: ["Program", "Programm"],
  processOf: ["{name} (process {pid})", "{name} (Prozess {pid})"],
  ended: ["ended", "beendet"],
  heldBack: ["Doom, held back", "Doom, angehalten"],
  doom: ["Doom", "Doom"],
  size: ["Size", "Größe"],
  cursor: ["Cursor", "Cursor"],
  cursorAt: ["column {column}, row {row}", "Spalte {column}, Zeile {row}"],
  cell: ["Cell", "Zelle"],
  cellOn: ["U+{code} on {color}", "U+{code} auf {color}"],
  cellDefault: ["the default", "Standard"],
  modes: ["Modes", "Modi"],
  none: ["none", "keine"],
  scrollback: ["Scrollback", "Scrollback"],
  rows: ["{count} rows", "{count} Zeilen"],
  oneRow: ["1 row", "1 Zeile"],
  kernel: ["Kernel", "Kernel"],
  read: ["Read", "Gelesen"],
  bytes: ["{count} bytes", "{count} Bytes"],
  oneByte: ["1 byte", "1 Byte"],
  pixelTerminal: ["Terminal of pixel {name}", "Terminal des Pixels {name}"],
  doomEnded: ["Doom has ended.", "Doom wurde beendet."],
  startAgain: ["Start again", "Neu starten"],
  stop: ["Stop {name}", "{name} beenden"],
  it: ["it", "es"],
} as const;
const table: Record<string, Pair> = { ...shared, ...copy };
localize(table);
linkLanguages();
const t = (key: keyof typeof copy, values?: Record<string, string | number>) =>
  say(copy[key], values);

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const stage = element("stage");
const wall = element("wall");
const labels = element<HTMLCanvasElement>("labels");
const inspector = element("inspector");
const message = element("message");
// The bar stays out of reach until the game runs: its controls are under the start screen before.
element("bar").inert = true;
const calm = matchMedia("(prefers-reduced-motion: reduce)");

const options = new URLSearchParams(location.search);
// Nothing is downloaded or started before the visitor chooses. A page that cannot run stays here.
const never = new Promise<never>(() => {});
const nativeServer = options.has("server");
if (!nativeServer) {
  const reason = await refusal();
  if (reason) {
    refuse(reason);
    await never;
  }
}
const choice = await choose();
// The lock is taken on Play, so that a tab which only shows the start screen blocks nothing.
if (!nativeServer && !(await claim())) {
  refuse(otherTab());
  await never;
}
begin();
let source: Source;
for (;;) {
  if (nativeServer) starting();
  else loading();
  try {
    source = nativeServer
      ? await server()
      : await machines(
          machinesParam(),
          megabytesParam(options.get("megabytes"), machinesParam()),
          progress,
        );
    break;
  } catch (error) {
    await failed(error as Error);
  }
}
addEventListener("pagehide", () => source.close());
const { across, down } = source;
const count = across * down;
const hint = t("hint");
/** Starts a new game, see FRAMES_NEW_GAME in examples/doom-pty/frames.h. */
const NEW_GAME = 1;
/** Terminals that stay open at once. A plain one closes when another pixel is selected. */
const MAX_WINDOWS = 16;

/**
 * The widest cell, in device pixels, with which the whole picture fits the stage. A picture up to
 * 2 % taller than the stage still counts: `home` scales it to fit.
 */
function cellWidth(): number {
  let cell = Math.max(2, Math.floor((stage.clientWidth * devicePixelRatio) / across));
  while (cell > 2 && Math.round(cell * 1.2) * down > (stage.clientHeight * devicePixelRatio) / 0.98)
    cell--;
  return cell;
}

// The terminal renderer draws the wall in browsers without WebGPU.
const surface =
  options.get("renderer") === "typescript"
    ? undefined
    : await SurfaceView.create(wall, across, down, cellWidth());
const view: Picture =
  surface ??
  new (await import("./tile-view")).TileView(wall, across, down, 1, 1, true, cellWidth());
if (surface)
  surface.onGone = () => {
    source.close();
    stop(t("deviceLost"));
  };
const tile = {
  width: view.cell.width / devicePixelRatio,
  height: view.cell.height / devicePixelRatio,
};

// ---- To the PTYs ----

const outbox: number[] = [];
let posting = false;
const u16 = (value: number) => [value & 255, value >> 8];
const command = (letter: string, ...bytes: number[]) => {
  outbox.push(letter.charCodeAt(0), ...bytes);
  if (!posting) void post();
};

/** One request at a time keeps the commands in order. */
async function post(): Promise<void> {
  posting = true;
  while (outbox.length) {
    await source.send(Uint8Array.from(outbox.splice(0)));
  }
  posting = false;
}

// ---- Windows ----

const encoder = new TextEncoder();
/** Types text into the terminal of a pixel. */
function typeInto(pixel: number, text: string): void {
  const bytes = encoder.encode(text);
  for (let at = 0; at < bytes.length; at += 1024) {
    const part = bytes.subarray(at, at + 1024);
    command("t", ...u16(pixel), ...u16(part.length), ...part);
  }
}

interface PixelWindow {
  pixel: number;
  term: Terminal;
  host: HTMLElement;
  body: HTMLElement;
  frozen: boolean;
  /** The newest bytes read from the PTY, and how many there were in all. */
  log: Uint8Array;
  received: number;
}

const windows = new Map<number, PixelWindow>();
const hasWindow = new Uint8Array(count);
let selected: PixelWindow | undefined;
let kernel: KernelState | undefined;

/** Frames and changes of who reads a PTY take turns, so that no byte is lost or read twice. */
let turn: Promise<unknown> = Promise.resolve();
function exclusive<T>(work: () => Promise<T>): Promise<T> {
  const result = turn.then(work);
  turn = result.catch(() => {});
  return result;
}

/** The window of a pixel, or nothing when `MAX_WINDOWS` are open already. */
async function openWindow(pixel: number): Promise<PixelWindow | undefined> {
  const known = windows.get(pixel);
  if (known) return known;
  return exclusive(async () => {
    if (windows.size >= MAX_WINDOWS) return undefined;
    const snapshot = await view.snapshot(pixel);
    const term = await createWasmTerminal({
      cols: 1,
      rows: 1,
      fontSize: 14,
      fontFamily: "Menlo, monospace",
      renderer: "webgpu",
      cursorStyle: "bar",
      autoFocus: false,
      scrollback: 10_000,
      theme: { background: "#000000", foreground: "#d8d4c8" },
      accessibilityLabel: t("pixelTerminal", { name: name(pixel) }),
    });
    const host = document.createElement("div");
    const body = document.createElement("div");
    host.className = "window";
    host.append(body);
    element("windows").append(host);
    term.open(body);
    // What a window leaves free of its pixel stays in the picture.
    term.onRender(() => {
      host.style.background = colorOf(term.wasmTerm!.getLine(0)?.[0]);
    });
    term.wasmTerm!.restoreSnapshot(snapshot);
    term.onData((text) => typeInto(pixel, text));
    const tail = tails.slice(pixel * TAIL, pixel * TAIL + tailSizes[pixel]);
    const opened = { pixel, term, host, body, frozen: false, log: tail, received: tail.length };
    windows.set(pixel, opened);
    hasWindow[pixel] = 1;
    place(opened);
    return opened;
  });
}

/** The pixel goes back to the wall, where its terminal still has the state from before. */
function closeWindow({ pixel, term, host }: PixelWindow): Promise<void> {
  return exclusive(async () => {
    windows.delete(pixel);
    hasWindow[pixel] = 0;
    term.dispose();
    host.remove();
    command("p", ...u16(pixel));
  });
}

function resizeWindow(opened: PixelWindow, cols: number, rows: number): void {
  // Many cells in the font of a few would be a larger canvas than there can be.
  const { options } = opened.term;
  options.fontSize = Math.min(options.fontSize!, fontSize(opened.pixel, cols, rows));
  opened.term.resize(cols, rows);
  command("s", ...u16(opened.pixel), ...u16(cols), ...u16(rows));
  place(opened);
  settle();
}

function run(opened: PixelWindow, program: string): void {
  const text = new TextEncoder().encode(program);
  command("r", ...u16(opened.pixel), ...u16(text.length), ...text);
}

const plain = ({ term, frozen }: PixelWindow) => term.cols === 1 && term.rows === 1 && !frozen;

/** Selections take turns: each one starts from the window that the one before it left. */
let picking: Promise<unknown> = Promise.resolve();
function select(pixel?: number): Promise<void> {
  const result = picking.then(() => chooseWindow(pixel));
  picking = result.catch(() => {});
  return result;
}

async function chooseWindow(pixel?: number): Promise<void> {
  const before = selected;
  if (before?.pixel === pixel) return;
  const next = pixel === undefined ? undefined : await openWindow(pixel);
  if (pixel !== undefined && !next) {
    message.textContent = t("maxWindows", { count: formatCount(MAX_WINDOWS) });
    return;
  }
  selected = next;
  kernel = undefined;
  if (before) {
    before.host.classList.remove("selected");
    // Whatever was changed stays in the picture.
    if (plain(before) && !(await source.ask(before.pixel)).program) await closeWindow(before);
  }
  inspector.hidden = !selected;
  message.textContent = selected ? t("keysHere") : hint;
  if (!selected) return;
  selected.host.classList.add("selected");
  selected.term.focus();
  inspect();
  void askSelected();
}

async function askSelected(): Promise<void> {
  const asked = selected;
  if (!asked) return;
  const state = await source.ask(asked.pixel);
  if (selected === asked) kernel = state;
}
setInterval(() => !document.hidden && void askSelected(), 400);

// ---- Camera ----

/** Where the wall is on the stage, in CSS pixels. */
let camera = { x: 0, y: 0, scale: 1 };
let flight = 0;
let settling = 0;

const room = () => ({
  width: stage.clientWidth - (inspector.hidden ? 0 : inspector.offsetWidth),
  height: stage.clientHeight,
});

/** The whole picture, in whole device pixels where it fits. */
function home() {
  const { width, height } = room();
  const fit = Math.min(width / (tile.width * across), height / (tile.height * down));
  return look(Math.min(1, fit), across / 2, down / 2);
}

/** A camera that has a point of the wall, in pixels of the picture, in the middle. */
function look(scale: number, x: number, y: number) {
  const { width, height } = room();
  return {
    x: width / 2 - x * tile.width * scale,
    y: height / 2 - y * tile.height * scale,
    scale,
  };
}

function move(to: typeof camera): void {
  const { width, height } = room();
  // In the middle, but not between two device pixels, which would blur the picture.
  const middle = (free: number) => Math.round((free / 2) * devicePixelRatio) / devicePixelRatio;
  const clamp = (at: number, size: number, space: number) =>
    size <= space ? middle(space - size) : Math.min(0, Math.max(space - size, at));
  const scale = Math.min(to.scale, (height * 1.5) / tile.height);
  camera = {
    x: clamp(to.x, tile.width * across * scale, width),
    y: clamp(to.y, tile.height * down * scale, height),
    scale,
  };
  wall.style.transform = `translate(${camera.x}px, ${camera.y}px) scale(${scale})`;
  for (const opened of windows.values()) place(opened);
  draw();
  settle();
}

/** Flies to another camera, with the point of the target on a straight line. */
function fly(to: typeof camera): void {
  cancelAnimationFrame(flight);
  if (calm.matches) return move(to);
  const from = camera;
  const began = performance.now();
  const duration = 260 + 90 * Math.abs(Math.log2(to.scale / from.scale));
  const step = (now: number) => {
    const t = Math.min(1, Math.max(0, (now - began) / duration));
    const eased = t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2;
    const scale = from.scale * (to.scale / from.scale) ** eased;
    const share = to.scale === from.scale ? eased : (scale - from.scale) / (to.scale - from.scale);
    move({ x: from.x + (to.x - from.x) * share, y: from.y + (to.y - from.y) * share, scale });
    if (t < 1) flight = requestAnimationFrame(step);
  };
  flight = requestAnimationFrame(step);
}

function boxOf(pixel: number) {
  const width = tile.width * camera.scale;
  const height = tile.height * camera.scale;
  const left = camera.x + (pixel % across) * width;
  return { left, top: camera.y + Math.floor(pixel / across) * height, width, height };
}

/** Puts a window over its pixel. A single cell fills it, a larger terminal keeps its shape. */
function place({ pixel, term, host, body }: PixelWindow): void {
  const box = boxOf(pixel);
  const metrics = term.renderer!.getMetrics();
  const width = metrics.width * term.cols;
  const height = metrics.height * term.rows;
  // A single cell ends one pixel later, where the edge of its pixel is not a whole number.
  const single = term.cols * term.rows === 1;
  const stretch = [(box.width + Number(single)) / width, (box.height + Number(single)) / height];
  const fit = single ? stretch : stretch.map(() => Math.min(...stretch));
  const left = Math.max(0, (box.width - width * fit[0]) / 2);
  const top = Math.max(0, (box.height - height * fit[1]) / 2);
  for (const side of ["left", "top", "width", "height"] as const)
    host.style[side] = `${box[side]}px`;
  body.style.width = `${width}px`;
  body.style.height = `${height}px`;
  body.style.transform = `translate(${left}px, ${top}px) scale(${fit[0]}, ${fit[1]})`;
}

/** The font with which so many cells fill the box of a pixel. */
function fontSize(pixel: number, cols: number, rows: number): number {
  const { width, height } = boxOf(pixel);
  const size = Math.min(width / cols / 0.602, height / rows / 1.17);
  return Math.min(96, Math.max(6, Math.floor(size)));
}

/** Text gets the size it is shown at once the camera rests. */
function settle(): void {
  clearTimeout(settling);
  settling = window.setTimeout(() => {
    for (const opened of windows.values()) {
      const { term, pixel } = opened;
      const next = fontSize(pixel, term.cols, term.rows);
      if (next !== term.options.fontSize) term.options.fontSize = next;
      place(opened);
    }
  }, 160);
}

// ---- Labels ----

const tails = new Uint8Array(count * TAIL);
const tailSizes = new Uint8Array(count);
const paper = labels.getContext("2d")!;

const name = (pixel: number) => `${pixel % across}, ${Math.floor(pixel / across)}`;
type Bg = { bg_r: number; bg_g: number; bg_b: number };
const colorOf = (cell?: Bg | null) =>
  cell ? `rgb(${cell.bg_r}, ${cell.bg_g}, ${cell.bg_b})` : "#000";
const inkOf = (cell?: Bg | null) =>
  cell && cell.bg_r * 0.3 + cell.bg_g * 0.59 + cell.bg_b * 0.11 > 110 ? "#000" : "#fff";
const escaped = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) =>
    byte === 27 ? "\\e" : byte < 32 || byte > 126 ? "\\x" + hex(byte) : String.fromCharCode(byte),
  ).join("");
const hex = (byte: number) => byte.toString(16).padStart(2, "0");

/** Writes on every visible pixel which PTY it is and what that printed last. */
function draw(): void {
  const { width, height } = boxOf(0);
  labels.hidden = height < LABEL_HEIGHT;
  if (labels.hidden) return;
  const ratio = devicePixelRatio;
  const [w, h] = [stage.clientWidth, stage.clientHeight];
  if (labels.width !== w * ratio || labels.height !== h * ratio) {
    labels.width = w * ratio;
    labels.height = h * ratio;
    labels.style.width = `${w}px`;
    labels.style.height = `${h}px`;
  }
  paper.setTransform(ratio, 0, 0, ratio, 0, 0);
  paper.clearRect(0, 0, w, h);
  const size = Math.min(22, Math.max(7, height / 9));
  const line = size * 1.35;
  const pad = size * 0.6;
  paper.font = `${size}px Menlo, monospace`;
  paper.textBaseline = "top";
  const room = Math.floor((width - 2 * pad) / (size * 0.602));
  const first = [Math.max(0, -camera.x / width), Math.max(0, -camera.y / height)].map(Math.floor);
  const last = [Math.min(across, (w - camera.x) / width), Math.min(down, (h - camera.y) / height)];
  for (let y = first[1]; y < last[1]; y++) {
    for (let x = first[0]; x < last[0]; x++) {
      const pixel = y * across + x;
      if (hasWindow[pixel]) continue;
      const bytes = escaped(tails.subarray(pixel * TAIL, pixel * TAIL + tailSizes[pixel]));
      const box = boxOf(pixel);
      // Doom sets the color of a pixel with its last output.
      const [, r, g, b] = /.*48;2;(\d+);(\d+);(\d+)m/.exec(bytes) ?? [];
      const ink = inkOf({ bg_r: Number(r ?? 0), bg_g: Number(g ?? 0), bg_b: Number(b ?? 0) });
      paper.strokeStyle = ink === "#fff" ? "#ffffff24" : "#00000024";
      paper.strokeRect(box.left + 0.5, box.top + 0.5, width - 1, height - 1);
      paper.fillStyle = ink;
      const text = [source.name(pixel).split("/dev/")[1]];
      for (let at = 0; at < bytes.length; at += room) text.push(bytes.slice(at, at + room));
      const lines = Math.floor((height - 2 * pad) / line);
      paper.globalAlpha = 0.9;
      text.slice(0, lines).forEach((part, i) => {
        paper.fillText(part, box.left + pad, box.top + pad + i * line);
        paper.globalAlpha = 0.6;
      });
      paper.globalAlpha = 1;
    }
  }
}

// ---- Inspector ----

const fields = new Map<string, HTMLElement>();
function field(label: string, value: string): void {
  let shown = fields.get(label);
  if (!shown) {
    const term = document.createElement("dt");
    term.textContent = label;
    shown = document.createElement("dd");
    element("state").append(term, shown);
    fields.set(label, shown);
  }
  if (shown.textContent !== value) shown.textContent = value;
}

function inspect(): void {
  if (!selected) return;
  const { pixel, term, log, received, frozen } = selected;
  const state = term.wasmTerm!;
  const cursor = state.getCursor();
  const shown = state.getLine(Math.min(cursor.y, term.rows - 1))?.[
    Math.min(cursor.x, term.cols - 1)
  ];
  const corner = state.getLine(0)?.[0];
  const header = inspector.querySelector("header")!;
  header.style.background = colorOf(corner);
  header.style.color = inkOf(corner);
  element("name").textContent = t("pixel", { name: name(pixel) });
  element("device").textContent = source.name(pixel);
  const running = kernel?.program;
  field(
    t("program"),
    running
      ? t("processOf", { name: kernel!.name || t("ended"), pid: kernel!.program })
      : frozen
        ? t("heldBack")
        : t("doom"),
  );
  field(t("size"), `${term.cols} × ${term.rows}`);
  field(t("cursor"), t("cursorAt", { column: cursor.x + 1, row: cursor.y + 1 }));
  const code = shown?.codepoint || 32;
  const color = shown
    ? "#" + [shown.bg_r, shown.bg_g, shown.bg_b].map(hex).join("")
    : t("cellDefault");
  field(t("cell"), t("cellOn", { code: code.toString(16).toUpperCase().padStart(4, "0"), color }));
  field(
    t("modes"),
    MODES.filter(([mode]) => term.getMode(mode))
      .map(([, label]) => say(label))
      .join(", ") || t("none"),
  );
  const rows = state.getScrollbackLength();
  field(t("scrollback"), rows === 1 ? t("oneRow") : t("rows", { count: formatCount(rows) }));
  if (kernel)
    field(
      t("kernel"),
      `${kernel.cols} × ${kernel.rows}, ${kernel.canonical ? "" : "-"}icanon ${kernel.echo ? "" : "-"}echo`,
    );
  field(t("read"), received === 1 ? t("oneByte") : t("bytes", { count: formatCount(received) }));
  for (const button of element("sizes").children as Iterable<HTMLButtonElement>)
    button.ariaPressed = String(button.value === `${term.cols}x${term.rows}`);
  element("freeze").ariaPressed = String(frozen);
  element("shell").textContent = running
    ? t("stop", { name: kernel!.name || t("it") })
    : t("shell");
  element("nested").hidden = !!running;
  const dump = element("bytes");
  const lines = Math.max(1, Math.floor((dump.clientHeight - 24) / 18));
  const from = Math.max(0, Math.ceil(log.length / 8 - lines) * 8);
  dump.innerHTML = "";
  for (let at = from; at < log.length; at += 8) {
    const part = log.subarray(at, at + 8);
    const row = document.createElement("div");
    const text = document.createElement("b");
    text.textContent = Array.from(part, (byte) =>
      byte < 32 || byte > 126 ? "." : String.fromCharCode(byte),
    ).join("");
    row.append(Array.from(part, hex).join(" ").padEnd(25), text);
    dump.append(row);
  }
}

for (const [cols, rows] of SIZES) {
  const button = document.createElement("button");
  button.value = `${cols}x${rows}`;
  button.textContent = `${cols}×${rows}`;
  button.onclick = () => selected && resizeWindow(selected, cols, rows);
  element("sizes").append(button);
}
const leave = () => void select().then(() => fly(home()));
element("leave").onclick = leave;
element("freeze").onclick = () => {
  if (!selected) return;
  selected.frozen = !selected.frozen;
  command("f", ...u16(selected.pixel), Number(selected.frozen));
};
element("shell").onclick = () => {
  if (!selected) return;
  if (kernel?.program) return command("x", ...u16(selected.pixel));
  if (selected.term.cols < 20) resizeWindow(selected, 40, 24);
  run(selected, "");
};
element("nested").onclick = () => {
  if (!selected) return;
  if (selected.term.cols < 80) resizeWindow(selected, 80, 48);
  const { cols, rows } = selected.term;
  run(selected, `exec relay $DOOM_FRAMES ${cols} ${rows} 0 0 ${cols} ${rows}`);
};
element("reset").onclick = () => {
  if (!selected) return;
  selected.frozen = false;
  command("f", ...u16(selected.pixel), 0);
  command("x", ...u16(selected.pixel));
  // Shrinking would move the old rows into the scrollback, so the window is cleared first.
  selected.term.write(new TextEncoder().encode("\x1b[H\x1b[2J\x1b[3J"));
  selected.log = new Uint8Array();
  resizeWindow(selected, 1, 1);
  command("p", ...u16(selected.pixel));
};
inspector.addEventListener("click", () => {
  selected?.term.focus();
  void askSelected();
});

// ---- Mouse and keys ----

const inWindow = (event: Event) => !!selected?.host.contains(event.target as Node);
const inPanel = (event: Event) => inspector.contains(event.target as Node);
/** Whether the mouse steers the player. The browser then hides the pointer until Esc. */
const aims = () => document.pointerLockElement === stage;

stage.addEventListener(
  "wheel",
  (event) => {
    if (inPanel(event) || aims()) return;
    const zooms = event.ctrlKey || event.metaKey;
    // A terminal with more than its screen keeps the wheel. Pinch and Ctrl always zoom.
    if (inWindow(event) && !zooms) {
      const state = selected!.term.wasmTerm!;
      if (state.getScrollbackLength() || state.hasMouseTracking() || state.isAlternateScreen())
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    cancelAnimationFrame(flight);
    const lines = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
    const factor = Math.exp(-event.deltaY * lines * (event.ctrlKey ? 0.01 : 0.003));
    const scale = Math.max(home().scale, camera.scale * factor);
    const { left, top } = stage.getBoundingClientRect();
    const [x, y] = [event.clientX - left, event.clientY - top];
    const share = scale / camera.scale;
    move({ x: x - (x - camera.x) * share, y: y - (y - camera.y) * share, scale });
  },
  { capture: true, passive: false },
);

stage.addEventListener("pointerdown", (event) => {
  if (event.button || inPanel(event) || inWindow(event) || aims()) return;
  event.preventDefault();
  cancelAnimationFrame(flight);
  stage.setPointerCapture(event.pointerId);
  const from = camera;
  let pans = false;
  const drag = (now: PointerEvent) => {
    const [x, y] = [now.clientX - event.clientX, now.clientY - event.clientY];
    pans ||= Math.hypot(x, y) > 4;
    stage.classList.toggle("panning", pans);
    if (pans) move({ ...from, x: from.x + x, y: from.y + y });
  };
  const drop = () => {
    stage.removeEventListener("pointermove", drag);
    stage.classList.remove("panning");
    if (!pans) void pick(event);
  };
  stage.addEventListener("pointermove", drag);
  stage.addEventListener("pointerup", drop, { once: true });
});

async function pick(event: PointerEvent): Promise<void> {
  const { left, top } = stage.getBoundingClientRect();
  const x = Math.floor((event.clientX - left - camera.x) / (tile.width * camera.scale));
  const y = Math.floor((event.clientY - top - camera.y) / (tile.height * camera.scale));
  if (x < 0 || y < 0 || x >= across || y >= down) return;
  await openAt(x, y);
}

/** Selects the pixel in column `x` and row `y`, and moves the camera to it if it is out of view. */
async function openAt(x: number, y: number): Promise<void> {
  await select(y * across + x);
  const { width, height } = room();
  const close = Math.min((height * 0.55) / tile.height, (width * 0.7) / tile.width);
  const box = boxOf(y * across + x);
  const cut =
    box.left < 0 || box.top < 0 || box.left + box.width > width || box.top + box.height > height;
  if (camera.scale < close * 0.6) fly(look(close, x + 0.5, y + 0.5));
  else if (cut) fly(look(camera.scale, x + 0.5, y + 0.5));
}

const held = new HeldKeys();
function press(event: KeyboardEvent): void {
  const code = doomKey(event);
  if (code === undefined || selected) return;
  event.preventDefault();
  if (held.press(code)) command("k", 1, code);
}
/** A release goes out for a key that was sent, even when a terminal or a button has the keys since. */
function release(event: KeyboardEvent): void {
  const code = KEYS[event.code];
  if (code === undefined || !held.release(code)) return;
  event.preventDefault();
  command("k", 0, code);
}
// A browser sends no keyup for keys held while the window loses focus or the page is hidden.
function releaseKeys(): void {
  for (const code of held.releaseAll()) command("k", 0, code);
}
addEventListener("blur", releaseKeys);
document.addEventListener("visibilitychange", () => document.hidden && releaseKeys());
/** Doom's own unit of the mouse turns by 360/8192 degrees; its Options menu has the sensitivity. */
const TURN_PER_PIXEL = 2;
const FIRE = KEYS.ControlLeft;
/** The browser may refuse, for example right after Esc. The next try works. */
async function aim(): Promise<void> {
  if (aims()) return document.exitPointerLock();
  if (selected) {
    await select();
    fly(home());
  }
  await Promise.resolve(stage.requestPointerLock()).catch(() => {});
}
document.addEventListener("mousemove", (event) => {
  if (!aims()) return;
  const turn = Math.round(event.movementX * TURN_PER_PIXEL);
  if (turn) command("l", ...u16(Math.max(-0x8000, Math.min(0x7fff, turn)) & 0xffff));
});
document.addEventListener("mousedown", (event) => {
  if (aims() && !event.button && held.press(FIRE)) command("k", 1, FIRE);
});
document.addEventListener("mouseup", (event) => {
  if (!event.button && held.release(FIRE)) command("k", 0, FIRE);
});
document.addEventListener("contextmenu", (event) => aims() && event.preventDefault());
document.addEventListener("pointerlockchange", () => {
  element("aim").ariaPressed = String(aims());
  if (!aims() && held.release(FIRE)) command("k", 0, FIRE);
  if (!selected && element("stopped").hidden) message.textContent = aims() ? t("aiming") : hint;
});
window.addEventListener("keydown", (event) => {
  if (event.code !== "KeyM" || event.repeat || event.ctrlKey || event.metaKey || event.altKey)
    return;
  if (!started || selected || (event.target as HTMLElement).closest("input")) return;
  void aim();
});
// Esc always leads out of a terminal. A program in it gets the same byte from Ctrl+[.
// Ctrl+[ is sent here as the byte: the engine's key encoder sends it as CSI u when no Kitty
// keyboard flags are set, which programs without the Kitty protocol do not read as Escape.
window.addEventListener(
  "keydown",
  (event) => {
    if (
      !selected ||
      event.code !== "BracketLeft" ||
      !event.ctrlKey ||
      event.altKey ||
      event.metaKey ||
      event.shiftKey ||
      selected.term.wasmTerm!.getKittyKeyboardFlags() !== 0
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    typeInto(selected.pixel, "\x1b");
  },
  { capture: true },
);
window.addEventListener(
  "keydown",
  (event) => {
    if (
      event.key === "Escape" &&
      !selected &&
      (event.target as HTMLElement).closest("button, input")
    ) {
      event.preventDefault();
      (event.target as HTMLElement).blur();
      return;
    }
    if (!selected || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    leave();
  },
  { capture: true },
);
// F6 moves the keyboard to the controls of the bar; Doom has no key for it.
window.addEventListener("keydown", (event) => {
  if (event.code !== "F6") return;
  event.preventDefault();
  element("play").focus();
});
window.addEventListener("keydown", press);
window.addEventListener("keyup", release);
let ratio = devicePixelRatio;
/** A stage or a device pixel ratio that gives other cells lays the terminals out again. */
function relayout(): void {
  const cell = cellWidth();
  if (!surface || (cell === surface.cell.width && ratio === devicePixelRatio)) return;
  ratio = devicePixelRatio;
  surface.resize(cell);
  tile.width = surface.cell.width / ratio;
  tile.height = surface.cell.height / ratio;
}
// A device pixel ratio change can leave the stage size as it was.
window.addEventListener("resize", relayout);
new ResizeObserver(() => {
  relayout();
  move(selected ? camera : home());
}).observe(stage);

const setMode = (every: boolean) => {
  command("m", Number(every));
  element("every").ariaPressed = String(every);
  element("changed").ariaPressed = String(!every);
};
element("bar").addEventListener("click", (event) => {
  // Space and Enter are for Doom again once a button was clicked with the mouse.
  if (event.detail) (event.target as HTMLElement).closest("button")?.blur();
});
element("play").onclick = async () => {
  if (selected) {
    await select();
    fly(home());
  }
  command("k", 1, NEW_GAME);
};
element("aim").onclick = () => void aim();
const pixelX = element<HTMLInputElement>("pixel-x");
const pixelY = element<HTMLInputElement>("pixel-y");
pixelX.max = String(across - 1);
pixelY.max = String(down - 1);
element("pixel-form").onsubmit = (event) => {
  event.preventDefault();
  const x = pixelX.valueAsNumber;
  const y = pixelY.valueAsNumber;
  if (Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < across && y < down)
    void openAt(x, y);
};
element("every").onclick = () => setMode(true);
element("changed").onclick = () => setMode(false);

// ---- From the PTYs ----

/**
 * Hands the bytes of pixels with a window to it. The rest moves together, with where each terminal
 * of the wall finds its part.
 */
function route(entries: Uint32Array, data: Uint8Array) {
  const offsets = new Uint32Array(count + 1);
  let next = 0;
  let at = 0;
  let removed = 0;
  let start = 0;
  for (const entry of entries) {
    const pixel = entry >>> 16;
    const size = entry & 0xffff;
    while (next <= pixel) offsets[next++] = at - removed;
    const kept = Math.min(size, TAIL);
    for (let i = 0, from = at + size - kept, to = pixel * TAIL; i < kept; i++)
      tails[to + i] = data[from + i];
    tailSizes[pixel] = kept;
    if (hasWindow[pixel]) {
      const opened = windows.get(pixel)!;
      const bytes = data.slice(at, at + size);
      opened.term.write(bytes);
      opened.received += size;
      const log = new Uint8Array(Math.min(1024, opened.log.length + size));
      log.set(opened.log.subarray(Math.max(0, opened.log.length + size - log.length)));
      log.set(bytes.subarray(Math.max(0, size - log.length)), Math.max(0, log.length - size));
      opened.log = log;
      data.copyWithin(start - removed, start, at);
      start = at + size;
      removed += size;
    }
    at += size;
  }
  data.copyWithin(start - removed, start, at);
  offsets.fill(at - removed, next);
  return { data, offsets };
}

/** Resolves at once, or when the page becomes visible again. */
async function whenVisible(): Promise<void> {
  while (document.hidden)
    await new Promise<void>((done) =>
      document.addEventListener("visibilitychange", () => done(), { once: true }),
    );
}

const totals = { frames: 0, bytes: 0, written: 0, pictures: 0, kernel: 0, engines: 0, paint: 0 };
let lastPicture = 0;
/** Whether a picture has arrived. */
let started = false;

/** Shows the PTYs until another window takes them over. */
async function play(): Promise<void> {
  await view.start(message);
  move(home());
  setMode(options.get("pixels") === "every");
  message.textContent = t("waiting");
  let painted = Promise.resolve();
  /** Doom's number of the newest picture that went to the view. */
  let newest = 0;
  for await (const bytes of source.messages()) {
    // A hidden page takes no more pictures; the machines wait for the acknowledgement below.
    await whenVisible();
    const [number, picture, written, kernelUs, , size] = new Uint32Array(bytes.buffer, 0, 6);
    const entries = new Uint32Array(bytes.buffer, 24, size);
    command("a", ...u16(number & 0xffff), ...u16(number >>> 16));
    const show = await exclusive(async () => {
      const { data, offsets } = route(entries, bytes.subarray(24 + size * 4));
      if (picture === newest && !offsets[count]) return undefined;
      newest = picture;
      return view.prepare(data, offsets);
    });
    totals.bytes += bytes.length;
    // Terminals in windows draw themselves: their output need not wait for a frame of the wall.
    if (!show) continue;
    // Never more than one frame waits for the display.
    await painted;
    painted = new Promise((done) =>
      requestAnimationFrame(() => {
        const began = performance.now();
        show();
        draw();
        totals.paint += performance.now() - began;
        totals.engines += view.workMs;
        if (picture !== lastPicture) {
          totals.frames++;
          totals.written += written;
          totals.kernel += kernelUs / 1000;
          totals.pictures += picture - lastPicture;
        }
        lastPicture = picture;
        if (!started) {
          element("bar").inert = false;
          message.textContent = hint;
          hideStart();
          if (choice === "play") command("k", 1, NEW_GAME);
        }
        started = true;
        done();
      }),
    );
  }
  message.textContent = t("otherWindow");
}

/** Shows why the wall stopped, with the button that starts the page over. */
function stop(text: string): void {
  document.exitPointerLock();
  element("bar").inert = false;
  message.textContent = text;
  element("stopped").hidden = false;
}

/** Doom quit. The last picture stays, and the button starts the page over with a new game. */
function ended(): void {
  document.exitPointerLock();
  element("bar").inert = false;
  message.textContent = t("doomEnded");
  const again = element("stopped");
  again.textContent = t("startAgain");
  again.hidden = false;
}

/** Comes back with a server that was restarted. */
async function reconnect(): Promise<void> {
  message.textContent = t("waitingServer");
  while (!(await fetch("/info").catch(() => undefined))?.ok)
    await new Promise((done) => setTimeout(done, 500));
  location.reload();
}

const round = (value: number) => formatCount(Math.round(value));
let since = performance.now();
setInterval(() => {
  const now = performance.now();
  const seconds = (now - since) / 1000;
  const per = (total: number) => total / Math.max(1, totals.frames);
  const report = {
    ptys: count,
    fps: totals.frames / seconds,
    doomFps: totals.pictures / seconds,
    written: per(totals.written),
    kernelMs: per(totals.kernel),
    enginesMs: per(totals.engines),
    paintMs: per(totals.paint),
    megabytes: totals.bytes / 1e6 / seconds,
    webgpu: view.gpu,
    renderer: view.name,
    workMs: view.workMs,
    copyMs: view.copyMs,
  };
  Object.assign(window, { wallStats: report });
  element("fps").textContent = report.fps.toFixed(0);
  element("rate").textContent = round(report.megabytes * 1e3);
  element("written").textContent = round(report.written);
  element("kernel").textContent = report.kernelMs.toFixed(1);
  element("engines").textContent = report.enginesMs.toFixed(1);
  for (const total of Object.keys(totals) as (keyof typeof totals)[]) totals[total] = 0;
  since = now;
}, 1000);
setInterval(() => !document.hidden && inspect(), 100);
element("ptys").textContent = round(count);

play().catch(async (error: Error) => {
  if (error instanceof DoomEnded) {
    console.info(error.message);
    ended();
    return;
  }
  console.error(error);
  if (started && options.has("server")) return reconnect();
  stop(t("stopped"));
});
element("stopped").onclick = () => location.reload();
