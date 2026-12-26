import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tsc = join(root, "node_modules/typescript/bin/tsc");
const cwd = mkdtempSync(join(tmpdir(), "termsplit-consumer-"));
const pkg = join(cwd, "node_modules/@termsplit/terminal");

/** Names of the custom sections of a WebAssembly binary, read from its section headers. */
function customSectionNames(bytes) {
  const names = [];
  let pos = 8;
  const leb = () => {
    let value = 0;
    let shift = 0;
    let byte;
    do {
      byte = bytes[pos++];
      value += (byte & 0x7f) * 2 ** shift;
      shift += 7;
    } while (byte & 0x80);
    return value;
  };
  while (pos < bytes.length) {
    const id = bytes[pos++];
    const size = leb();
    const end = pos + size;
    if (id === 0) {
      const nameLength = leb();
      names.push(Buffer.from(bytes.subarray(pos, pos + nameLength)).toString("utf8"));
    }
    pos = end;
  }
  return names;
}

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

const esmTypes = `
import {
  Terminal,
  WebGPURenderer,
  CanvasRenderer,
  configureWebGPUResources,
  prepareTerminalCanvasRead,
  type IStateSource,
  type TerminalCell,
  type TerminalRenderer,
} from "@termsplit/terminal";
import {
  FrameStateSource,
  ModeBits,
  decodeFrameUpdate,
  type FrameUpdate,
} from "@termsplit/terminal/frames";
import {
  createWasmTerminal,
  init,
  getEngine,
  VtEngine,
  VtTerminal,
  WasmStateSource,
  createStateSource,
} from "@termsplit/terminal/wasm";
import { TerminalSurface, type TerminalView } from "@termsplit/terminal/surface";

export async function verifyTypes(container: HTMLElement) {
  configureWebGPUResources({ atlasBytes: 8 * 1024 * 1024 });
  const frameSource = new FrameStateSource(80, 24);
  const frameTerminal: Terminal = new Terminal({ state: frameSource, renderer: "webgpu" });
  const handle = createStateSource({ backend: "frames" });
  if (handle.kind === "frame") {
    handle.feedFrame({} as FrameUpdate);
  }
  await init();
  const engine: VtEngine = getEngine();
  const vt: VtTerminal = engine.createTerminal(80, 24);
  const surface = await TerminalSurface.create(document.createElement("canvas"));
  const view: TerminalView | undefined = surface?.add(vt, { left: 1, top: 2, element: container });
  view?.remove();
  const wasmSource: IStateSource = new WasmStateSource(vt);
  const wasmTerminal: Terminal = await createWasmTerminal({ renderer: "webgpu" });
  wasmTerminal.open(container);
  wasmTerminal.write("hello");
  const r: TerminalRenderer | undefined = wasmTerminal.renderer;
  wasmTerminal.dispose();
  frameTerminal.dispose();
  return {
    r,
    wasmSource,
    ModeBits,
    decodeFrameUpdate,
    WebGPURenderer,
    CanvasRenderer,
    prepareTerminalCanvasRead,
    cell: null as TerminalCell | null,
  };
}
`;

const cjsTypes = `
import root = require("@termsplit/terminal");
import frames = require("@termsplit/terminal/frames");
import wasm = require("@termsplit/terminal/wasm");
import surface = require("@termsplit/terminal/surface");

export function verifyCjsTypes() {
  const source = new frames.FrameStateSource(80, 24);
  const term = new root.Terminal({ state: source, renderer: "webgpu" });
  const handle = wasm.createStateSource({ backend: "frames" });
  const port = new surface.TerminalSurfacePort(new MessageChannel().port1);
  return { term, handle, port, bits: frames.ModeBits.ALT_SCREEN };
}
`;

const runtimeChecks = `
assert.equal(Terminal, fromWasm.Terminal);
assert.equal(typeof fromFrames.FrameStateSource, "function");
assert.equal(typeof fromFrames.ModeBits.ALT_SCREEN, "number");
assert.equal(typeof fromSurface.TerminalSurface.create, "function");

// 1. Frame protocol smoke test (zero WASM)
const frameSource = new fromFrames.FrameStateSource(10, 2);
frameSource.beginFrameStream();
frameSource.onFrame({
  schema_version: fromFrames.FRAME_SCHEMA_VERSION,
  session_id: "smoke",
  stream_epoch: "epoch-1",
  sequence: 1,
  cursor: { x: 2, y: 0, visible: true, blinking: false, shape: "Block" },
  modes: fromFrames.ModeBits.AUTOWRAP,
  hyperlinks: [],
  payload: {
    Full: [
      {
        wrapped: false,
        cells: [
          { codepoint: 0x68, fg: "Default", bg: "Default", flags: 0, width: 1, hyperlink_id: 0, grapheme_idx: 0 },
          { codepoint: 0x69, fg: { Palette: 2 }, bg: "Default", flags: 0, width: 1, hyperlink_id: 0, grapheme_idx: 0 },
        ],
      },
      {
        wrapped: false,
        cells: [
          { codepoint: 0x20, fg: "Default", bg: "Default", flags: 0, width: 1, hyperlink_id: 0, grapheme_idx: 0 },
          { codepoint: 0x20, fg: "Default", bg: "Default", flags: 0, width: 1, hyperlink_id: 0, grapheme_idx: 0 },
        ],
      },
    ],
  },
});
assert.equal(frameSource.getLine(0)[0].codepoint, 0x68);
assert.equal(frameSource.getLine(0)[1].codepoint, 0x69);
frameSource.dispose();

// 2. WASM VtEngine smoke test
fromWasm.VtEngine.load().then((engine) => {
  const terminal = engine.createTerminal(16, 2);
  const encoder = engine.createKeyEncoder();
  try {
    assert.equal(terminal.getUnicodeVersion(), "18.0.0");
    terminal.write("\\x1b]2;demo\\x07hello\\x07");
    assert.equal(terminal.getCursor().x, 5);
    assert.equal(terminal.takeTitle(), "demo");
    assert.equal(terminal.takeBellCount(), 1);
    assert.throws(() => terminal.restoreSnapshot(Uint8Array.of(0)), {
      name: "Error",
      message: /terminal snapshot failed/,
    });
    terminal.write("!");
    assert.equal(terminal.getCursor().x, 6);
    const arrowUp = encoder.encode({
      action: fromWasm.KeyAction.PRESS,
      key: fromWasm.Key.UP,
      mods: 0,
    });
    assert.equal(new TextDecoder().decode(arrowUp), "\\x1b[A");
  } finally {
    encoder.dispose();
    terminal.free();
  }
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
`;

try {
  // Extract outside the workspace so neither source paths nor dev dependencies
  // can mask missing files or undeclared types in the package.
  if (process.argv[2]) copyFileSync(process.argv[2], join(cwd, "package.tgz"));
  else execFileSync("pnpm", ["pack", "--pack-destination", cwd], { cwd: root });
  const [tarball] = readdirSync(cwd).filter((file) => file.endsWith(".tgz"));
  assert.ok(tarball, "there is no tarball");
  mkdirSync(pkg, { recursive: true });
  execFileSync("tar", ["-xzf", tarball, "--strip-components=1", "-C", pkg], { cwd });

  for (const file of [
    "LICENSE",
    "NOTICE",
    "README.md",
    "CHANGELOG.md",
    "docs/FRAME-PROTOCOL.md",
    "docs/WEBGPU.md",
    "docs/MIGRATION.md",
    "docs/bit-layout.json",
    "dist/index.js",
    "dist/index.cjs",
    "dist/index.d.ts",
    "dist/index.d.cts",
    "dist/frames.js",
    "dist/frames.cjs",
    "dist/frames.d.ts",
    "dist/frames.d.cts",
    "dist/wasm.js",
    "dist/wasm.cjs",
    "dist/wasm.d.ts",
    "dist/wasm.d.cts",
    "dist/surface.js",
    "dist/surface.cjs",
    "dist/surface.d.ts",
    "dist/surface.d.cts",
    "dist/termsplit_vt_wasm_bg.wasm",
  ]) {
    assert.ok(readFileSync(join(pkg, file)).length > 0, `Missing or empty packed file: ${file}`);
  }

  for (const forbidden of [
    "AGENTS.md",
    "dist/test-helpers.d.ts",
    "dist/test-helpers.d.cts",
    "dist/renderers/webgpu-resources.d.ts",
    "dist/renderers/webgpu-cells.d.ts",
    "dist/renderers/webgpu-device.d.ts",
    "dist/surface/elements.d.ts",
    "dist/surface/glyphs.d.ts",
    "dist/surface/painter.d.ts",
    "dist/surface/views.d.ts",
  ]) {
    assert.equal(existsSync(join(pkg, forbidden)), false, `Forbidden file shipped: ${forbidden}`);
  }

  const distFiles = walkFiles(join(pkg, "dist"));
  for (const file of distFiles) {
    assert.equal(file.endsWith(".map"), false, `Unexpected source or declaration map: ${file}`);
  }
  for (const dtsFile of distFiles.filter((f) => /\.d\.c?ts$/.test(f))) {
    const content = readFileSync(dtsFile, "utf8");
    assert.doesNotMatch(
      content,
      /generated\/termsplit_vt_wasm|reference types=["']@webgpu\/types["']|from ["']@webgpu\/types["']|GPUDevice|GPUTexture|GPUCommandEncoder/,
      `Internal/ambient type leaked into ${dtsFile}`,
    );
  }

  // Bundlers resolve every module that they find in the text, also in a branch for Node.js,
  // and stop a build for the browser at a module of Node.js.
  for (const file of distFiles.filter((f) => /\.c?js$/.test(f))) {
    for (const [, , name] of readFileSync(file, "utf8").matchAll(
      /\b(?:from|import|(?:require|import)\((?:\s|\/\*.*?\*\/)*)\s*(["'`])([^"'`]+)\1/gs,
    )) {
      assert.equal(isBuiltin(name), false, `${file} loads the module ${name} of Node.js`);
    }
  }

  const wasm = "termsplit_vt_wasm_bg.wasm";
  const bytes = readFileSync(join(pkg, "dist", wasm));
  assert.ok(
    bytes.equals(readFileSync(join(root, "lib/generated", wasm))),
    "Packed WASM differs from the generated binding. Rebuild the package.",
  );
  const module = new WebAssembly.Module(bytes);
  assert.equal(
    WebAssembly.Module.imports(module).length,
    0,
    "The engine module must not import host functions",
  );
  const exportNames = new Set(WebAssembly.Module.exports(module).map(({ name }) => name));
  for (const name of ["memory", "blood_alloc", "blood_free", "tsvt_encode_key"]) {
    assert.ok(exportNames.has(name), `Missing export ${name} in packed WASM`);
  }
  assert.deepEqual(
    customSectionNames(bytes),
    [],
    "Custom sections (debug names, producers) in packed WASM",
  );

  const collectReachableJs = (entryFile) => {
    const seen = new Set();
    const queue = [entryFile];
    while (queue.length > 0) {
      const current = queue.pop();
      if (seen.has(current)) continue;
      seen.add(current);
      const source = readFileSync(current, "utf8");
      for (const match of source.matchAll(
        /(?:from\s*|require\(\s*|import\(\s*)["'](\.[^"']+)["']/g,
      )) {
        const target = join(dirname(current), match[1]);
        if (existsSync(target) && !seen.has(target)) queue.push(target);
      }
    }
    return [...seen];
  };

  for (const ext of ["js", "cjs"]) {
    for (const entry of ["index", "frames"]) {
      for (const file of collectReachableJs(join(pkg, `dist/${entry}.${ext}`))) {
        assert.doesNotMatch(
          readFileSync(file, "utf8"),
          /termsplit_vt_wasm/,
          `${entry}.${ext} transitively references WASM via ${file}`,
        );
      }
    }
    for (const entry of ["index", "frames", "wasm"]) {
      for (const file of collectReachableJs(join(pkg, `dist/${entry}.${ext}`))) {
        assert.doesNotMatch(
          readFileSync(file, "utf8"),
          /TerminalSurfacePort|TerminalView/,
          `${entry}.${ext} loads the surface via ${file}`,
        );
      }
    }
    // A surface takes only terminals of the class that it loads itself.
    const engines = ["wasm", "surface"].map((entry) =>
      collectReachableJs(join(pkg, `dist/${entry}.${ext}`)).filter((file) =>
        /new URL\((["'`])\.\/termsplit_vt_wasm_bg\.wasm\1,/.test(readFileSync(file, "utf8")),
      ),
    );
    assert.equal(engines[0].length, 1, `wasm.${ext} finds the engine module in one file`);
    assert.deepEqual(engines[1], engines[0], `surface.${ext} and wasm.${ext} share the engine`);
  }

  writeFileSync(join(cwd, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(join(cwd, "consumer.mts"), esmTypes);
  writeFileSync(join(cwd, "consumer.cts"), cjsTypes);
  const run = (...args) => execFileSync(process.execPath, args, { cwd, stdio: "inherit" });

  // Strict TypeScript verification with skipLibCheck: false across Bundler, Node16, NodeNext
  run(
    tsc,
    "--strict",
    "--noEmit",
    "--skipLibCheck",
    "false",
    "--module",
    "ESNext",
    "--moduleResolution",
    "Bundler",
    "--target",
    "ES2022",
    "--lib",
    "DOM,DOM.Iterable,ES2022",
    "consumer.mts",
  );
  for (const mode of ["Node16", "NodeNext"]) {
    run(
      tsc,
      "--strict",
      "--noEmit",
      "--skipLibCheck",
      "false",
      "--module",
      mode,
      "--moduleResolution",
      mode,
      "--target",
      "ES2022",
      "--lib",
      "DOM,DOM.Iterable,ES2022",
      "consumer.mts",
      "consumer.cts",
    );
  }

  // Runtime ESM smoke test
  run(
    "--input-type=module",
    "-e",
    `
    import assert from "node:assert/strict";
    import { Terminal } from "@termsplit/terminal";
    import * as fromFrames from "@termsplit/terminal/frames";
    import * as fromWasm from "@termsplit/terminal/wasm";
    import * as fromSurface from "@termsplit/terminal/surface";
    ${runtimeChecks}
  `,
  );

  // Runtime CJS smoke test
  run(
    "--input-type=commonjs",
    "-e",
    `
    const assert = require("node:assert/strict");
    const { Terminal } = require("@termsplit/terminal");
    const fromFrames = require("@termsplit/terminal/frames");
    const fromWasm = require("@termsplit/terminal/wasm");
    const fromSurface = require("@termsplit/terminal/surface");
    ${runtimeChecks}
  `,
  );

  console.info(
    "Packed @termsplit/terminal passed tarball audit, strict Bundler/Node16/NodeNext TypeScript checks, and ESM/CJS runtime checks.",
  );
} finally {
  rmSync(cwd, { force: true, recursive: true });
}
