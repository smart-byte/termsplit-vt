// Runs the plans of the terminal fuzzer through the browser module (WebAssembly, loaded in Node).
//
//   node plan_runner.mjs --module DIR [--state] PLAN...
//
// DIR holds termsplit_vt_wasm.js and termsplit_vt_wasm_bg.wasm (the files of the package's
// generated folder). Without --state every step that the module has runs, and after each step the
// public calls are checked: the cursor and the rows stay inside the screen, a snapshot restores into
// a fresh terminal and comes back as the same bytes, damaged snapshots are refused or give a working
// terminal, and a trap of the module is a failure. Prints "PLAN: ok" or "PLAN: KIND step N: detail".
// With --state the snapshot of the final state is printed in lowercase hex, one line per plan; the
// fuzzer's `state` command and the C plan runner print the same line for the same plan. A plan with
// reset or clear prints "unsupported": the module has no call for them.
// Exit 0 when all pass, 3 when a check fails, 2 when a plan or the module does not load.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const REPLY_LIMIT = 1048576 + 65536;
const DEFAULT = 0xffffffff;

const argv = process.argv.slice(2);
let dir = null;
let state = false;
const files = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--module") dir = argv[++i];
  else if (argv[i] === "--state") state = true;
  else files.push(argv[i]);
}
if (!dir || files.length === 0) {
  console.error("usage: node plan_runner.mjs --module DIR [--state] PLAN...");
  process.exit(2);
}
dir = resolve(dir);
const glue = await import(pathToFileURL(join(dir, "termsplit_vt_wasm.js")).href);
try {
  await glue.default({ module_or_path: readFileSync(join(dir, "termsplit_vt_wasm_bg.wasm")) });
} catch (e) {
  console.error(`module does not load: ${e}`);
  process.exit(2);
}
const { WasmTerminal } = glue;

function hexToBytes(s) {
  const out = new Uint8Array(s.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
  return out;
}
function bytesToHex(b) {
  return Array.from(b, (v) => v.toString(16).padStart(2, "0")).join("");
}
function same(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
function newTerminal(setup) {
  return new WasmTerminal(
    setup.cols,
    setup.rows,
    setup.scrollback,
    DEFAULT,
    DEFAULT,
    DEFAULT,
    new Uint32Array(0),
    setup.graphics,
  );
}
function parsePlan(text) {
  const lines = text.split("\n");
  const head = lines[0].trim().split(/\s+/);
  if (head.length !== 6 || head[0] !== "setup") return null;
  const setup = {
    cols: +head[1],
    rows: +head[2],
    scrollback: +head[3],
    graphics: +head[4],
    events: +head[5] !== 0,
  };
  const steps = [];
  for (const line of lines.slice(1)) {
    const words = line
      .trim()
      .split(/\s+/)
      .filter((w) => w !== "");
    if (words.length) steps.push(words);
  }
  return { setup, steps };
}

// A failure of a check: the kind, the step and a detail. Thrown and caught per plan.
class Failed extends Error {
  constructor(kind, detail) {
    super(detail);
    this.kind = kind;
  }
}

function drainReplies(t) {
  let n = 0;
  while (t.hasResponse()) {
    n += t.readResponse().length;
    if (n > REPLY_LIMIT)
      throw new Failed("reply_limit", "more replies waiting than the engine keeps");
  }
}

function checkScreen(t) {
  const cols = t.columns();
  const rows = t.rows();
  const cx = t.cursorX();
  const cy = t.cursorY();
  if (cx >= cols || cy >= rows)
    throw new Failed("cursor", `cursor ${cx},${cy} on a ${cols}x${rows} screen`);
  for (let y = 0; y < rows; y++) {
    const n = t.packRow(y);
    if (n > cols) throw new Failed("row", `row ${y} has ${n} cells on ${cols} columns`);
  }
  const sb = t.scrollbackLength();
  for (let i = 0; i < sb; i++) {
    const n = t.packScrollbackRow(i);
    if (n > cols) throw new Failed("row", `scrollback row ${i} has ${n} cells on ${cols} columns`);
  }
}

// Every listed image is stored and has the pixels of its size, and its part lies inside of it.
function checkImages(t, now) {
  const delay = t.advanceImages(now);
  if (delay === 0) throw new Failed("images", "the next frame of an animation is due at once");
  const places = t.imagePlacements().slice();
  const top = -t.scrollbackLength();
  for (let i = 0; i < places.length; i += 14) {
    const row = places[i + 2];
    const [id, , , , rows, , , , , x, y, width, height] = Uint32Array.from(
      places.subarray(i, i + 14),
    );
    const info = t.imageInfo(id);
    if (!info) throw new Failed("images", `image ${id} is listed and not stored`);
    if (width <= 0 || height <= 0 || x + width > info.width || y + height > info.height)
      throw new Failed(
        "images",
        `part ${x},${y} ${width}x${height} of ${info.width}x${info.height}`,
      );
    if (row + rows <= top || row >= t.rows())
      throw new Failed("images", `rows ${row}+${rows} from ${top} to ${t.rows()}`);
    if (t.imagePixels(id)?.data.length !== info.width * info.height * 4)
      throw new Failed("images", `image ${id} has no pixels`);
  }
}

function checkSnapshot(t, setup) {
  const a = t.snapshot(true);
  const fresh = newTerminal(setup);
  try {
    fresh.restoreSnapshot(a);
    const b = fresh.snapshot(true);
    if (!same(a, b))
      throw new Failed("snapshot_round_trip", "restored terminal snapshots to other bytes");
  } catch (e) {
    if (e instanceof Failed) throw e;
    throw new Failed("snapshot_restore", `a snapshot of the terminal was refused: ${e}`);
  } finally {
    fresh.free();
  }
  return a;
}

function checkDamage(t, setup, how, at) {
  const a = t.snapshot(true);
  const d = new Uint8Array(a);
  let len = d.length;
  if (how % 3 === 0) len = at % (d.length + 1);
  else if (how % 3 === 1) d[at % d.length] = (at * 31) & 0xff;
  else d[at % d.length] = 0xff;
  const cut = d.subarray(0, len);
  const fresh = newTerminal(setup);
  try {
    try {
      fresh.restoreSnapshot(cut);
    } catch (e) {
      if (e instanceof WebAssembly.RuntimeError) throw new Failed("trap", `${e}`);
      if (!same(t.snapshot(true), a))
        throw new Failed("damaged_snapshot", "a refused snapshot changed the terminal");
      return;
    }
    fresh.write(new TextEncoder().encode("damaged\r\n"));
    fresh.resize(7, 3);
    fresh.snapshot(true);
    checkScreen(fresh);
  } catch (e) {
    if (e instanceof Failed) throw e;
    if (e instanceof WebAssembly.RuntimeError) throw new Failed("trap", `${e}`);
    throw new Failed("damaged_snapshot", `${e}`);
  } finally {
    fresh.free();
  }
}

function runPlan(path, text) {
  const plan = parsePlan(text);
  if (!plan) return { code: 2, line: `${path}: no setup line` };
  const { setup } = plan;
  if (state) {
    const t = newTerminal(setup);
    try {
      for (const [op, ...args] of plan.steps) {
        if (op === "write") {
          const data = hexToBytes(args[0] ?? "");
          t.write(data);
          drainReplies(t);
        } else if (op === "resize") {
          t.resize(+args[0], +args[1]);
          drainReplies(t);
        } else if (op === "reset" || op === "clear") {
          return { code: 0, line: "unsupported" };
        }
      }
      return { code: 0, line: bytesToHex(t.snapshot(true)) };
    } catch (e) {
      console.error(`${path}: ${e.message ?? e}`);
      return { code: 0, line: "" };
    } finally {
      t.free();
    }
  }
  const t = newTerminal(setup);
  t.setCellSize(8, 16);
  t.setClipboard(true, true);
  drainReplies(t);
  let step = 0;
  let skipped = 0;
  try {
    checkScreen(t);
    for (const [op, ...args] of plan.steps) {
      step++;
      if (op === "write") {
        t.write(hexToBytes(args[0] ?? ""));
        drainReplies(t);
      } else if (op === "resize") {
        t.resize(+args[0], +args[1]);
        drainReplies(t);
      } else if (op === "reset" || op === "clear") {
        skipped++;
      } else if (op === "update") {
        t.update();
        t.markClean();
      } else if (op === "take") {
        drainReplies(t);
        while (t.takeTitle() !== undefined);
        for (let e = t.takeEvent(); e !== undefined; e = t.takeEvent())
          if (e.type === "clipboard-read") t.answerClipboard(e, "clipboard");
        drainReplies(t);
        t.takeBellCount();
      } else if (op === "snapshot") {
        checkSnapshot(t, setup);
      } else if (op === "damage") {
        checkDamage(t, setup, +args[0], +args[1]);
      } else {
        skipped++;
      }
      checkScreen(t);
      checkImages(t, step * 50);
    }
    checkSnapshot(t, setup);
    return { code: 0, line: `${path}: ok (${plan.steps.length} steps, ${skipped} skipped)` };
  } catch (e) {
    const kind =
      e instanceof Failed ? e.kind : e instanceof WebAssembly.RuntimeError ? "trap" : "exception";
    const detail = `${e.message ?? e}`;
    return { code: 3, line: `${path}: ${kind} step ${step}: ${detail}` };
  } finally {
    t.free();
  }
}

let worst = 0;
for (const path of files) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    console.error(`cannot read ${path}`);
    process.exit(2);
  }
  const r = runPlan(path, text);
  console.log(r.line);
  if (r.code === 2) process.exit(2);
  worst = Math.max(worst, r.code);
}
process.exit(worst);
