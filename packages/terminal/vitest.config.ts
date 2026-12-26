import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Run the same frame fixtures against local sources or a separately built checkout.
const root = process.env.TERMSPLIT_VT_ROOT;
const entry = root
  ? resolve(root, "packages/terminal/dist")
  : fileURLToPath(new URL("./lib", import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@termsplit\/terminal$/,
        replacement: resolve(entry, root ? "index.js" : "index.ts"),
      },
      {
        find: /^@termsplit\/terminal\/frames$/,
        replacement: resolve(entry, root ? "frames.js" : "frames.ts"),
      },
      {
        find: /^@termsplit\/terminal\/wasm$/,
        replacement: resolve(entry, root ? "wasm.js" : "wasm.ts"),
      },
      {
        find: /^@termsplit\/terminal\/surface$/,
        replacement: resolve(entry, root ? "surface.js" : "surface.ts"),
      },
    ],
  },
  server: root ? { fs: { allow: [fileURLToPath(new URL("../../", import.meta.url)), entry] } } : {},
  assetsInclude: ["**/*.wasm"],
  test: {
    environment: "happy-dom",
    include: ["__tests__/**/*.test.ts", "lib/**/*.test.ts"],
    setupFiles: ["__tests__/setup.ts"],
  },
});
