// The start screen: nothing is downloaded, started or drawn before the visitor chooses to play.
// It also says what this browser lacks, and what the page needs from a visitor's machine.

import { DOWNLOAD_BYTES, WALL_BYTES } from "./assets";
import { dots } from "./dots";
import { machinesParam } from "./options";
import { failureText, megabytes, say, shared } from "./text";

const LOCK = "termsplit-doom-wall";
/**
 * Browsers report device memory rounded down and capped at 8 GB, so a value below this means
 * less than 8 GB.
 */
const MEMORY_GIGABYTES = 8;

const text = {
  number: ["64,000", "64.000"],
  title: ["terminals play Doom", "Terminals spielen Doom"],
  about: [
    "Every pixel is a terminal of its own, with a pseudo-terminal from a Linux kernel and a complete termsplit-vt engine. The {machines} Linux machines run in this page. Click a pixel to look inside while the game goes on.",
    "Jedes Pixel ist ein eigenes Terminal mit einem Pseudoterminal aus einem Linux-Kernel und einer vollständigen termsplit-vt-Engine. Die {machines} Linux-Rechner laufen direkt in deinem Browser. Ein Klick auf ein Pixel öffnet sein Terminal, das Spiel läuft weiter.",
  ],
  download: [
    "Loads about {mb} MB and uses about 4 GB of memory while it runs.",
    "Lädt rund {mb} MB und braucht im Betrieb rund 4 GB Speicher.",
  ],
  browsers: [
    "This page needs WebGPU and WebAssembly JSPI: a current Chrome, Edge, Firefox or Safari on a computer.",
    "Diese Seite braucht WebGPU und WebAssembly JSPI: eine aktuelle Version von Chrome, Edge, Firefox oder Safari auf einem Computer.",
  ],
  sound: ["No sound.", "Kein Ton."],
  demo: ["Watch the demo", "Demo ansehen"],
  starting: ["Starting Linux, then 64,000 terminals", "Linux startet, dann 64.000 Terminals"],
  noGpu: [
    "This browser has no WebGPU, so the wall cannot be drawn here.",
    "Dieser Browser hat kein WebGPU. Die Wand kann hier nicht gezeichnet werden.",
  ],
  noAdapter: [
    "This browser has WebGPU but no graphics adapter for it, so the wall cannot be drawn here.",
    "Dieser Browser hat WebGPU, aber keinen Grafikadapter dafür. Die Wand kann hier nicht gezeichnet werden.",
  ],
  noJspi: [
    "This browser has no WebAssembly JSPI, which the Linux machines need.",
    "Dieser Browser hat kein WebAssembly JSPI, das die Linux-Rechner brauchen.",
  ],
  noIsolation: [
    "This page is not cross-origin isolated, so it has no SharedArrayBuffer.",
    "Diese Seite ist nicht cross-origin-isoliert und hat daher keinen SharedArrayBuffer.",
  ],
  memory: [
    "This device reports less than 8 GB of memory. The wall needs about 4 GB while it runs, so it does not start here.",
    "Dieses Gerät meldet weniger als 8 GB Speicher. Die Wand braucht im Betrieb rund 4 GB und startet hier nicht.",
  ],
  smaller: ["Smaller demo with 400 terminals", "Kleinere Demo mit 400 Terminals"],
  other: [
    "Doom is running in another tab of this browser. Use that tab, or close it and reload this one.",
    "Doom läuft schon in einem anderen Tab dieses Browsers. Wechsle dorthin, oder schließe den anderen Tab und lade diese Seite neu.",
  ],
} as const;

const t = (key: keyof typeof text, values?: Record<string, string | number>) =>
  say(text[key], values);

const megabytesOf = (bytes: number) => Math.floor(bytes / 1e6);
const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const box = element("start");
const bar = element("start-bar");
const failure = element("start-error");
const play = element<HTMLButtonElement>("start-play");
const demo = element<HTMLButtonElement>("start-demo");
const retry = element<HTMLButtonElement>("start-retry");
const light = dots(element<HTMLCanvasElement>("dots"), t("number"));

/** Why this browser or device cannot run the wall, or nothing. */
export async function refusal(): Promise<string | undefined> {
  // First, since the smaller demo that the other reasons offer needs a keyboard, too.
  if (matchMedia("(pointer: coarse)").matches) return say(shared.touch);
  if (!navigator.gpu) return t("noGpu");
  if (!(await navigator.gpu.requestAdapter().catch(() => null))) return t("noAdapter");
  if (!("Suspending" in WebAssembly)) return t("noJspi");
  if (!crossOriginIsolated) return t("noIsolation");
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  if (memory !== undefined && memory < MEMORY_GIGABYTES) return t("memory");
  return undefined;
}

/**
 * Whether no other tab of this browser runs the wall. Called when the visitor chooses to play, so
 * that a tab which only shows the start screen holds nothing. The lock is held until the page is
 * left, which frees the memory of the machines too.
 */
export function claim(): Promise<boolean> {
  if (!navigator.locks) return Promise.resolve(true);
  return new Promise((ready) => {
    void navigator.locks.request(LOCK, { ifAvailable: true }, (lock) => {
      ready(lock !== null);
      return lock ? new Promise<void>(() => {}) : undefined;
    });
  });
}

element("start-title").innerHTML = `<span class="unseen">${t("number")}</span> ${t("title")}`;
element("start-about").textContent = t("about", { machines: machinesParam() + 1 });
element("start-needs").textContent = t("browsers");
element("start-age").textContent = say(shared.age);
element("start-sound").textContent = t("sound");
element("start-download").textContent = t("download", { mb: megabytes(WALL_BYTES) });
element("start-small").querySelector("a")!.textContent = t("smaller");
element("start-licenses").querySelector("a")!.textContent = say(shared.licenses);
retry.textContent = say(shared.retry);

/**
 * Shows the start screen with its buttons and resolves with the choice of the visitor. The
 * buttons stay until `begin` is called, so that a refusal can replace them.
 */
export function choose(): Promise<"play" | "demo"> {
  play.textContent = say(shared.play);
  demo.textContent = t("demo");
  light(1);
  box.hidden = false;
  play.focus();
  return new Promise((chosen) => {
    play.onclick = () => chosen("play");
    demo.onclick = () => chosen("demo");
  });
}

/** Replaces the buttons with the download bar, once the visitor's choice may start the download. */
export function begin(): void {
  element("start-buttons").hidden = true;
  bar.hidden = false;
}

/** Shows what keeps the wall from starting, in place of the buttons. */
export function refuse(reason: string): void {
  light(1);
  element("start-choice").hidden = true;
  element("start-message").textContent = reason;
  element("start-message").hidden = false;
  // A phone cannot run the smaller demo either, and another tab already plays.
  element("start-small").hidden = reason === say(shared.touch) || reason === t("other");
  box.hidden = false;
}

const received = { kernel: 0, game: 0 };
let flicker = 0;

/** Shows that the download begins. */
export function loading(): void {
  received.kernel = received.game = 0;
  progress("kernel", 0);
}

/**
 * Shows the bytes received of a file, and as many dots as the share of the whole download that is
 * here. The whole download is what the start screen names; the engine loads after these files.
 */
export function progress(file: "kernel" | "game", bytes: number): void {
  received[file] = bytes;
  const sum = received.kernel + received.game;
  if (sum >= DOWNLOAD_BYTES) return starting();
  bar.textContent = say(shared.progress, {
    received: megabytesOf(sum),
    total: megabytes(WALL_BYTES),
  });
  light(sum / WALL_BYTES);
}

/** Shows that the machines start. The dots flicker until the first picture hides them. */
export function starting(): void {
  bar.textContent = t("starting");
  if (flicker || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  let beat = 0;
  flicker = window.setInterval(() => light(1, ++beat % 60), 90);
}

/** Says why the wall could not start, and logs the details. Resolves when the visitor asks for another try. */
export function failed(error: Error): Promise<void> {
  console.error(error);
  clearInterval(flicker);
  flicker = 0;
  bar.hidden = true;
  failure.textContent = failureText(error);
  failure.hidden = false;
  retry.hidden = false;
  retry.focus();
  return new Promise((again) => {
    retry.onclick = () => {
      failure.hidden = true;
      retry.hidden = true;
      bar.hidden = false;
      again();
    };
  });
}

/** Hides the start screen once the first picture is on the wall. */
export function hideStart(): void {
  clearInterval(flicker);
  box.hidden = true;
}

/** The text of the other-tab refusal, for `refuse`. */
export const otherTab = () => t("other");
