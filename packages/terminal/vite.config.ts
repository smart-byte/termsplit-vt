import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import dts from "vite-plugin-dts";

// Vite writes `new URL("termsplit_vt_wasm_bg.wasm", import.meta.url)`. Downstream
// bundlers copy the file only for a "./" request: webpack resolves a bare name
// as a package.
// The CommonJS build also gets a branch for Node.js. Vite splits the name of its
// module "url", but the minifier joins it, and bundlers for the browser stop there.
const bundledWasmUrl: Plugin = {
  name: "bundled-wasm-url",
  renderChunk: (code) =>
    code
      .replace(
        /new URL\((["'`])termsplit_vt_wasm_bg\.wasm\1/g,
        "new URL($1./termsplit_vt_wasm_bg.wasm$1",
      )
      .replace(/require\((["'])u\1 \+ \1rl\1\)/g, 'process.getBuiltinModule("url")'),
};

function walkDts(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkDts(full, out);
    } else if (entry.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

function rewriteRelativeSpecifiers(code: string, ext: ".js" | ".cjs", fileDir: string): string {
  const resolveTarget = (spec: string): string => {
    if (!spec.startsWith("./") && !spec.startsWith("../")) return spec;
    if (/\.(?:[cm]?js|json|wasm)$/.test(spec)) {
      return ext === ".cjs" ? spec.replace(/\.js$/, ".cjs") : spec;
    }
    // Prefer sibling `.d.ts` file over a directory of the same name (e.g. `./types.d.ts` vs `./types/`).
    const abs = resolve(fileDir, spec);
    if (existsSync(`${abs}.d.ts`)) return `${spec}${ext}`;
    try {
      if (statSync(abs).isDirectory()) return `${spec}/index${ext}`;
    } catch {}
    return `${spec}${ext}`;
  };

  return code
    .replace(
      /(\b(?:from|import)\s+["'])(\.\.?\/[^"']+)(["'])/g,
      (_m, pre: string, spec: string, post: string) => `${pre}${resolveTarget(spec)}${post}`,
    )
    .replace(
      /(\bimport\(\s*["'])(\.\.?\/[^"']+)(["']\s*\))/g,
      (_m, pre: string, spec: string, post: string) => `${pre}${resolveTarget(spec)}${post}`,
    );
}

/**
 * Post-process emitted declarations for strict `Node16` / `NodeNext` consumers
 * with `skipLibCheck: false`:
 *   1. Append explicit `.js` extensions to relative specifiers in `.d.ts`.
 *   2. Emit matching `.d.cts` files (with `.cjs` relative specifiers) for CJS
 *      `require()` exports in a `"type": "module"` package.
 */
function finalizeDeclarations(distDir: string): void {
  // Remove internal WebGPU implementation declarations (never imported by public .d.ts)
  // so no `@webgpu/types` references ship in `dist/`.
  for (const internal of [
    "renderers/webgpu-cells.d.ts",
    "renderers/webgpu-device.d.ts",
    "renderers/webgpu-resources.d.ts",
    "surface/elements.d.ts",
    "surface/glyphs.d.ts",
    "surface/painter.d.ts",
    "surface/views.d.ts",
  ]) {
    rmSync(join(distDir, internal), { force: true });
  }
  const files = walkDts(distDir);
  for (const file of files) {
    const dir = dirname(file);
    const raw = readFileSync(file, "utf8");
    const esm = rewriteRelativeSpecifiers(raw, ".js", dir);
    writeFileSync(file, esm, "utf8");
    const cjs = rewriteRelativeSpecifiers(raw, ".cjs", dir);
    writeFileSync(file.replace(/\.d\.ts$/, ".d.cts"), cjs, "utf8");
  }
}

export default defineConfig({
  assetsInclude: ["**/*.wasm"],
  // Asset URLs relative to the importing module, not to a site root.
  base: "./",
  build: {
    // Four entries: the WASM-free renderer/widget entry (`.`), the streamed
    // frame protocol adapter (`./frames`), the in-process VT WASM backend
    // (`./wasm`), and many terminals on one canvas (`./surface`). Keeping
    // `./wasm` separate ensures the generated WASM artifact is never pulled into
    // frame-only or custom-source bundles.
    lib: {
      entry: {
        index: "lib/index.ts",
        frames: "lib/frames.ts",
        wasm: "lib/wasm.ts",
        surface: "lib/surface.ts",
      },
      formats: ["es", "cjs"],
    },
    rollupOptions: { external: [] },
  },
  // Preserve shared declaration modules across public entries. Rolling each
  // entry into an independent .d.ts duplicates private class brands, so a
  // Terminal returned from /wasm is not assignable to the root Terminal type.
  plugins: [
    dts({
      rollupTypes: false,
      exclude: ["__tests__/**", "lib/**/*.test.ts", "lib/test-helpers.ts", "lib/generated/**"],
      afterBuild: () => finalizeDeclarations(resolve("dist")),
    }),
    bundledWasmUrl,
  ],
});
