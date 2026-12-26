// Runs compare.ts in headless Chrome and prints the per-picture differences.
// Usage: [BASE=http://127.0.0.1:5173] node checks/compare-run.mjs [cell], with `pnpm dev` running.
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const require = createRequire(new URL("../package.json", import.meta.url));
const { chromium } = require("playwright");
const base = process.env.BASE ?? "http://127.0.0.1:5173";
const cell = Number(process.argv[2] ?? 2);
const browser = await chromium.launch({
  channel: "chrome",
  args: ["--enable-unsafe-webgpu", "--ignore-gpu-blocklist"],
});
const page = await browser.newPage({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 1,
});
page.setDefaultTimeout(0);
page.on("response", (r) => {
  if (r.status() >= 400) console.log("HTTP", r.status(), r.url().slice(0, 160));
});
page.on("worker", (w) => console.log("WORKER", w.url().slice(0, 120)));
page.on("pageerror", (e) => console.log("PAGEERROR", String(e).slice(0, 400)));
page.on("console", (m) => {
  if (m.text().startsWith("LOG ")) console.log(m.text());
  else if (m.type() === "error" || m.type() === "warning")
    console.log("CONSOLE", m.type(), m.text().slice(0, 300));
});
await page.goto(`${base}/checks/compare.html`);
await page.waitForFunction(() => window.ready === true);
const result = await page.evaluate((cell) => window.compare(cell), cell);
console.log(JSON.stringify(result, null, 1));
const sample = await page.evaluate(() => window.sample);
if (sample) {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const folder = join(
    process.env.DOOM_WEB_WORK ??
      fileURLToPath(new URL("../../../target/doom-web", import.meta.url)),
    "checks",
  );
  mkdirSync(folder, { recursive: true });
  for (const [kind, url] of Object.entries(sample))
    writeFileSync(
      join(folder, `sample-${kind}-${cell}.png`),
      Buffer.from(url.split(",")[1], "base64"),
    );
}
const worst = Math.max(...result.map((r) => r.worstChannelDifference));
console.log("pictures", result.length, "worst channel difference", worst);
await browser.close();
