// Tries every function of the wall in headless Chrome. Usage: [PORT=4496] node checks/check.mjs [NAME...]. Serve the build first (checks/serve-dist.mjs).
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const require = createRequire(new URL("../package.json", import.meta.url));
const { chromium } = require("playwright");
const out =
  process.env.SHOTS ??
  join(
    process.env.DOOM_WEB_WORK ??
      fileURLToPath(new URL("../../../target/doom-web", import.meta.url)),
    "checks",
  );
mkdirSync(out, { recursive: true });
const port = process.env.PORT ?? 4496;
const only = process.argv.slice(2);
const browser = await chromium.launch({
  channel: "chrome",
  args: ["--enable-unsafe-webgpu", "--ignore-gpu-blocklist"],
});
const page = await browser.newPage({
  viewport: { width: 1440, height: 900 },
  deviceScaleFactor: 2,
});
let problems = 0;
const complain = (text) => {
  problems++;
  console.log("  PAGE", text.slice(0, 300));
};
page.on("pageerror", (e) => complain(String(e)));
page.on("console", (m) => {
  if (["error", "warning"].includes(m.type())) complain(m.type() + " " + m.text());
});
// Records the bytes that the page sends to the machines, as `input` messages.
await page.addInitScript(() => {
  const sent = (window.__sent = []);
  const post = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (message, ...rest) {
    if (message && message.type === "input") sent.push(...message.bytes);
    return post.call(this, message, ...rest);
  };
});
const shot = (name) => page.screenshot({ path: `${out}/${name}.png` });
const sleep = (ms) => page.waitForTimeout(ms);
const state = () =>
  page.evaluate(() => {
    const rows = {};
    let key;
    for (const node of document.getElementById("state").children)
      node.tagName === "DT" ? (key = node.textContent) : (rows[key] = node.textContent);
    return {
      ...rows,
      open: !document.getElementById("inspector").hidden,
      name: document.getElementById("name").textContent,
      header: document.querySelector("#inspector header").style.background,
      message: document.getElementById("message").textContent,
      dump: document.getElementById("bytes").textContent.slice(-400),
    };
  });
const until = async (what, test, ms = 8000) => {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await state();
    if (test(last)) return last;
    await sleep(100);
  }
  throw new Error(`${what}: ${JSON.stringify(last)}`);
};
const bytes = (s) => Number((s.Read ?? "0").replace(/\D/g, ""));
// Waits until the byte counter of the pixel has not moved for `quiet` ms. Returns the count and
// how long the counter moved after the call (`at`, in ms).
const settled = async (quiet = 1000, limit = 8000) => {
  const start = Date.now();
  let last = bytes(await state());
  let since = start;
  while (Date.now() - start < limit) {
    await sleep(100);
    const now = bytes(await state());
    if (now !== last) {
      last = now;
      since = Date.now();
    } else if (Date.now() - since >= quiet) return { bytes: last, at: since - start };
  }
  throw new Error(`the counter keeps moving: ${last} bytes`);
};
const load = async () => {
  await page.goto(`http://127.0.0.1:${port}/index.html${process.env.QUERY ?? ""}`);
  await page.click("#start-play");
  await page.waitForFunction(() => window.wallStats?.fps > 0, null, { timeout: 60000 });
};
const leave = async () => {
  if ((await state()).open) await page.click("#leave");
  await sleep(1200);
};
// Opens a pixel in the state Doom gave it.
const pixel = async (x = 700, y = 420) => {
  await page.mouse.click(x, y);
  const s = await until("opened", (s) => s.open && s.Kernel);
  if (s.Program !== "Doom" || s.Size !== "1 × 1") {
    await page.click("#reset");
    return until("clean", (s) => s.Program === "Doom" && s.Kernel.startsWith("1 × 1"));
  }
  return s;
};
const size = (label) => page.click(`#sizes button[value="${label}"]`);
const tests = {
  async doom() {
    await shot("doom-0-demo");
    await page.keyboard.press("Escape");
    await sleep(900);
    await shot("doom-1-menu");
    for (const key of ["Enter", "Enter", "Enter"]) {
      await page.keyboard.press(key, { delay: 60 });
      await sleep(500);
    }
    await sleep(2500);
    await shot("doom-2-game");
    await page.keyboard.down("ArrowRight");
    await sleep(500);
    await page.keyboard.up("ArrowRight");
    await page.keyboard.down("ArrowUp");
    await sleep(1500);
    await page.keyboard.up("ArrowUp");
    await sleep(300);
    await shot("doom-3-walked");
    await page.keyboard.down("ControlLeft");
    await sleep(350);
    await shot("doom-4-fires");
    await page.keyboard.up("ControlLeft");
  },
  async typed() {
    await pixel();
    await sleep(900);
    await page.keyboard.type("A");
    await sleep(120);
    await shot("typed-1x1");
    await size("20x12");
    await until("size", (s) => s.Size === "20 × 12" && s.Kernel.startsWith("20 × 12"));
    await page.keyboard.type("hello doom");
    await sleep(700);
    await shot("typed-20x12");
    const s = await state();
    if (Number(/column (\d+)/.exec(s.Cursor)[1]) < 11) throw new Error("no echo: " + s.Cursor);
  },
  async freeze() {
    await pixel();
    await size("20x12");
    await page.keyboard.type("stay");
    await sleep(400);
    await page.click("#every");
    await sleep(600);
    await page.click("#freeze");
    const frozen = await settled(1000);
    const a = await state();
    const again = await settled(1000);
    const b = await state();
    if (a.header !== b.header) throw new Error("frozen pixel changed color");
    if (again.bytes !== frozen.bytes)
      throw new Error(`frozen pixel still reads: ${frozen.bytes} then ${again.bytes}`);
    await shot("freeze-on");
    await page.click("#freeze");
    await until("goes on", (s) => bytes(s) > frozen.bytes + 100);
    await sleep(500);
    await shot("freeze-off");
    await page.click("#changed");
  },
  async exit() {
    await pixel();
    await page.click("#shell");
    await until("shell", (s) => s.Program?.startsWith("sh "));
    await page.keyboard.type("echo $((6*7)) $(tty); stty size\n");
    await until("42", (s) => s.dump.includes("42"), 40000);
    await page.keyboard.type("exit\n");
    await until("Doom again", (s) => s.Program === "Doom");
    await sleep(600);
    await shot("exit");
  },
  async reset() {
    await pixel();
    await page.click("#shell");
    await until("shell", (s) => s.Program?.startsWith("sh "));
    await page.keyboard.type("ls -la /\n");
    await sleep(500);
    await page.click("#reset");
    const s = await until(
      "reset",
      (s) => s.Program === "Doom" && s.Size === "1 × 1" && s.Kernel.startsWith("1 × 1"),
    );
    if (s.Scrollback !== "0 rows") throw new Error("scrollback left: " + s.Scrollback);
    await sleep(500);
    await shot("reset");
  },
  async stop() {
    await pixel();
    await page.click("#shell");
    await until("shell", (s) => s.Program?.startsWith("sh "));
    await page.keyboard.type("sleep 100\n");
    await until("sleep", (s) => s.Program?.startsWith("sleep "));
    await page.click("#shell");
    await until("stopped", (s) => s.Program === "Doom");
  },
  async nested() {
    await pixel();
    await page.click("#nested");
    await until("relay", (s) => s.Program?.startsWith("relay "));
    // One whole picture of 80 x 48 cells takes more than this.
    await until("picture", (s) => bytes(s) > 40_000);
    await sleep(500);
    await shot("nested");
    await page.click("#leave");
    await sleep(1500);
    await shot("nested-home");
  },
  // The kernel has no `yes` program; a shell loop writes as much.
  async flood() {
    await pixel();
    await page.click("#shell");
    await until("shell", (s) => s.Program?.startsWith("sh "));
    await page.keyboard.type("while :; do echo 0123456789; done\n");
    await until("output flows", (s) => bytes(s) > 0, 30000);
    const from = await state();
    const t0 = Date.now();
    await until("output keeps flowing", (s) => bytes(s) > bytes(from) + 1e5, 30000);
    const rate = (bytes(await state()) - bytes(from)) / ((Date.now() - t0) / 1000);
    console.log(
      "  with a shell loop",
      Math.round(rate),
      "bytes per second",
      await page.evaluate(() => JSON.stringify(window.wallStats)),
    );
    await page.keyboard.press("Control+c");
    const stopped = await settled(800, 3000);
    if (stopped.at > 1000) throw new Error(`Ctrl+C took ${stopped.at} ms to stop it`);
    const game = await page.evaluate(() => window.wallStats?.doomFps ?? 0);
    console.log("  stopped after", stopped.at, "ms; game frames per second", game.toFixed(1));
    if (!(game > 0)) throw new Error("the game did not go on");
    const s = await state();
    console.log("  scrollback", s.Scrollback, "read", s.Read);
  },
  // Ctrl+[ reaches the program as the one Escape byte: a text command of one byte for the pixel.
  // The engine's encoder would send a CSI u sequence instead.
  async escape() {
    await pixel();
    await page.click("#shell");
    await until("shell", (s) => s.Program?.startsWith("sh "));
    await sleep(800);
    const { name } = await state();
    const [x, y] = name
      .match(/(\d+), (\d+)/)
      .slice(1)
      .map(Number);
    const pixelNumber = y * 320 + x;
    const packet = [116, pixelNumber & 255, pixelNumber >> 8, 1, 0, 27];
    const from = await page.evaluate(() => window.__sent.length);
    await page.keyboard.press("Control+BracketLeft");
    await sleep(800);
    const sent = await page.evaluate((from) => window.__sent.slice(from), from);
    const at = sent.findIndex((_, i) => packet.every((byte, k) => sent[i + k] === byte));
    if (at < 0)
      throw new Error(
        "no Escape byte for the pixel after Ctrl+[: " + JSON.stringify(sent.slice(0, 40)),
      );
  },
  async cut() {
    await pixel();
    await sleep(1200);
    const first = (await state()).name;
    await page.mouse.click(1052, 60);
    await until("other pixel", (s) => s.name !== first);
    await sleep(900);
    await shot("cut");
  },
  async reload() {
    await pixel();
    await page.click("#shell");
    await until("shell", (s) => s.Program?.startsWith("sh "));
    const { name } = await state();
    await load();
    await sleep(1500);
    const s = await state();
    if (s.open) throw new Error("inspector open");
    await shot("reload");
    await pixel();
    const t = await until("Doom", (s) => s.Program === "Doom");
    if (t.name !== name) throw new Error("other pixel " + t.name);
  },
};
let failed = 0;
await load();
await sleep(1500);
for (const [name, test] of Object.entries(tests)) {
  if (only.length && !only.includes(name)) continue;
  try {
    await test();
    console.log("ok  ", name);
  } catch (error) {
    failed++;
    console.log("FAIL", name, String(error.message ?? error).slice(0, 700));
    await shot("fail-" + name);
  }
  try {
    await leave();
  } catch (error) {
    console.log("  leave", String(error).slice(0, 200));
    await load();
  }
}
console.log("stats", await page.evaluate(() => JSON.stringify(window.wallStats)));
console.log(failed ? `${failed} failed` : "all passed", `(${problems} page messages)`);
// Playwright can wait forever for a browser that is already gone.
await Promise.race([browser.close(), new Promise((done) => setTimeout(done, 5000))]);
process.exit(failed || problems ? 1 : 0);
