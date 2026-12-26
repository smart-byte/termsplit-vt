import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { defineConfig, type Plugin } from "vite";
import { markdownToHtml } from "./src/markdown";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
// doom/build.sh output (doom.wasm, freedoom1.wad) is served as static assets.
const work = process.env.DOOM_WEB_WORK ?? here("../../target/doom-web");
// The engine module that the pages load, as Vite bundles it.
const engine = here("../../packages/terminal/lib/generated/termsplit_vt_wasm_bg.wasm");
// Cross-origin isolation lets the Doom worker sleep with Atomics.wait.
const isolation = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// The sizes and hashes of the packed files come from the kernel build's `files.json`, so the page
// cannot keep sums of an older build. doom.wasm is pinned from its own bytes.
const assetsId = "virtual:doom-assets";
function assetPins(): Plugin {
  return {
    name: "doom-assets",
    resolveId: (id) => (id === assetsId ? id : undefined),
    load(id) {
      if (id !== assetsId) return undefined;
      const listing = `${work}/assets/files.json`;
      if (!existsSync(listing))
        this.error(`${listing} is missing: the kernel build writes it beside the packed files`);
      const files = JSON.parse(readFileSync(listing, "utf8"));
      const pin = (name: string) => {
        const entry = files[name];
        if (
          !entry ||
          typeof entry.size !== "number" ||
          typeof entry.sha256 !== "string" ||
          typeof entry.packedBytes !== "number"
        )
          this.error(`${listing} has no size, sha256 or packedBytes for ${name}`);
        // The packed file itself is copied next to the page, so it has to be there in full.
        const path = `${work}/assets/${name}`;
        if (!existsSync(path))
          this.error(`${path} is missing: the kernel build writes it beside files.json`);
        if (statSync(path).size !== entry.packedBytes)
          this.error(
            `${path} has ${statSync(path).size} bytes, ${listing} says ${entry.packedBytes}`,
          );
        return {
          url: name,
          size: entry.size,
          sha256: entry.sha256,
          packedBytes: entry.packedBytes,
        };
      };
      const kernel = pin("linux.wasm.gzip");
      const game = pin("freedoom1.wad.gzip");
      const wasmPath = `${work}/assets/doom.wasm`;
      if (!existsSync(wasmPath))
        this.error(`${wasmPath} is missing: pnpm doom builds it into the assets folder`);
      const wasm = readFileSync(wasmPath);
      const wasmGzip = gzipSync(wasm).length;
      const engineGzip = gzipSync(readFileSync(engine)).length;
      return [
        `export const KERNEL = ${JSON.stringify({ url: kernel.url, size: kernel.size, sha256: kernel.sha256 })};`,
        `export const GAME = ${JSON.stringify({ url: game.url, size: game.size, sha256: game.sha256 })};`,
        `export const DOOM_WASM = ${JSON.stringify({ url: "doom.wasm", size: wasm.length, sha256: sha256(wasm) })};`,
        // What the wall loads: both packed files and the engine. The demo loads the game, doom.wasm
        // and the engine. The totals are the bytes of the files as the server sends them.
        `export const DOWNLOAD_BYTES = ${kernel.packedBytes + game.packedBytes};`,
        `export const WALL_BYTES = ${kernel.packedBytes + game.packedBytes + engineGzip};`,
        `export const DEMO_BYTES = ${game.packedBytes + wasmGzip + engineGzip};`,
      ].join("\n");
    },
  };
}

const licensesId = "virtual:licenses";
function licensesPage(): Plugin {
  return {
    name: "licenses-page",
    resolveId: (id) => (id === licensesId ? id : undefined),
    load(id) {
      if (id !== licensesId) return undefined;
      const file = `${work}/assets/LICENSES.md`;
      if (!existsSync(file)) this.error(`${file} is missing: the kernel build writes it`);
      this.addWatchFile(file);
      const html = markdownToHtml(readFileSync(file, "utf8"));
      return `export const LICENSES_HTML = ${JSON.stringify(html)};`;
    },
  };
}

// The SIL Open Font License asks for its text beside the font, which the pages carry.
function fontLicense(): Plugin {
  return {
    name: "font-license",
    apply: "build",
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "LICENSE-Geist.txt",
        source: readFileSync(here("fonts/LICENSE-Geist.txt")),
      });
    },
  };
}

export default defineConfig({
  root: here("."),
  // Relative addresses in the built pages, so that the folder works at any path.
  base: "./",
  publicDir: `${work}/assets`,
  plugins: [assetPins(), licensesPage(), fontLicense()],
  resolve: {
    // The terminal package from this checkout's source, so the demo runs the current code.
    alias: [
      {
        find: "@termsplit/terminal/wasm",
        replacement: here("../../packages/terminal/lib/wasm.ts"),
      },
      {
        find: "@termsplit/terminal/surface",
        replacement: here("../../packages/terminal/lib/surface.ts"),
      },
    ],
  },
  worker: { format: "es", plugins: () => [assetPins()] },
  server: { headers: isolation, fs: { allow: [here("../.."), work] } },
  preview: { headers: isolation },
  build: {
    target: "es2022",
    outDir: `${work}/dist`,
    emptyOutDir: true,
    rolldownOptions: { input: [here("widgets.html"), here("index.html"), here("licenses.html")] },
  },
});
