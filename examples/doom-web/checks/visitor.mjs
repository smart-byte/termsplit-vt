// Visitor checks for the wall page: refusals, failed and slow downloads, a second tab, leaving,
// a hidden tab, a lost GPU device, a resized window and the keys of edit mode.
// Usage: [BASE=http://127.0.0.1:4496] node checks/visitor.mjs [name ...]. Each test opens its own browser context.
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const require = createRequire(new URL("../package.json", import.meta.url));
const { chromium, devices } = require("playwright");
const shots =
  process.env.SHOTS ??
  join(
    process.env.DOOM_WEB_WORK ??
      fileURLToPath(new URL("../../../target/doom-web", import.meta.url)),
    "checks",
    "visitor",
  );
mkdirSync(shots, { recursive: true });
const base = process.env.BASE ?? "http://127.0.0.1:4496";
const only = process.argv.slice(2);
const browser = await chromium.launch({
  channel: "chrome",
  args: ["--enable-unsafe-webgpu", "--ignore-gpu-blocklist"],
});
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const wait = async (what, test, ms = 60000) => {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await test();
    if (last) return last;
    await sleep(200);
  }
  throw new Error(`timed out: ${what}`);
};
const isStarted = (page) => page.evaluate(() => window.wallStats?.fps > 0);
/** Records the bytes that the page sends to the machines, as `input` messages. */
const recordInput = (page) =>
  page.addInitScript(() => {
    const sent = (window.__sent = []);
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, ...rest) {
      if (message && message.type === "input") sent.push(...message.bytes);
      return post.call(this, message, ...rest);
    };
  });
const errorsOf = (page, list) => {
  page.on("pageerror", (e) => list.push("pageerror " + String(e).slice(0, 300)));
  page.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning")
      list.push(m.type() + " " + m.text().slice(0, 300));
  });
};
const fresh = async (options = {}, init = null) => {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    ...options,
  });
  if (init) await context.addInitScript(init);
  return context;
};
const tests = {
  async refusals() {
    const cases = {
      "no WebGPU": [{}, () => Object.defineProperty(navigator, "gpu", { value: undefined })],
      "no JSPI": [{}, () => delete WebAssembly.Suspending],
      "low memory": [
        {},
        () => Object.defineProperty(Navigator.prototype, "deviceMemory", { get: () => 4 }),
      ],
    };
    const found = {};
    for (const [name, [options, init]] of Object.entries(cases)) {
      const context = await fresh(options, init);
      const page = await context.newPage();
      const requested = [];
      page.on("request", (r) => /\.gzip$/.test(r.url()) && requested.push(r.url()));
      await page.goto(`${base}/index.html`);
      const message = await wait(
        name,
        () =>
          page.evaluate(() => {
            const box = document.getElementById("start-message");
            return !box.hidden && box.textContent;
          }),
        20000,
      );
      const buttons = await page.evaluate(() =>
        ["start-play", "start-demo"].every(
          (id) => document.getElementById(id).getClientRects().length === 0,
        ),
      );
      if (!(await page.isVisible("#start-small a"))) throw new Error(`${name}: no smaller demo`);
      found[name] = { message, buttonsHidden: buttons, downloads: requested.length };
      await context.close();
    }
    // A page without cross-origin isolation: the headers of the document are removed.
    const context = await fresh();
    const page = await context.newPage();
    await page.route("**/index.html", async (route) => {
      const response = await route.fetch();
      const headers = { ...response.headers() };
      delete headers["cross-origin-opener-policy"];
      delete headers["cross-origin-embedder-policy"];
      await route.fulfill({ response, headers });
    });
    await page.goto(`${base}/index.html`);
    found["no isolation"] = await wait(
      "isolation",
      () =>
        page.evaluate(() => {
          const box = document.getElementById("start-message");
          return !box.hidden && box.textContent;
        }),
      20000,
    );
    await context.close();
    return found;
  },
  async download() {
    const context = await fresh();
    const page = await context.newPage();
    const errors = [];
    errorsOf(page, errors);
    let failures = 0;
    await page.route("**/*.gzip", async (route) => {
      if (failures++ < 1) return route.abort("failed");
      return route.continue();
    });
    await page.goto(`${base}/index.html`);
    await page.click("#start-play");
    const shown = await wait(
      "error shown",
      () =>
        page.evaluate(
          () =>
            !document.getElementById("start-error").hidden &&
            document.getElementById("start-error").textContent,
        ),
      30000,
    );
    await page.screenshot({ path: `${shots}/download-failed.png` });
    await page.click("#start-retry");
    await wait("started after retry", () => isStarted(page));
    await context.close();
    return { shown, retryStarted: true, errors: errors.slice(0, 5) };
  },
  async slow() {
    const context = await fresh();
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 50,
      downloadThroughput: 1_000_000,
      uploadThroughput: 1_000_000,
    });
    await page.goto(`${base}/index.html`);
    await page.click("#start-play");
    const samples = new Set();
    const end = Date.now() + 60000;
    while (Date.now() < end && !(await isStarted(page))) {
      samples.add(await page.evaluate(() => document.getElementById("start-bar").textContent));
      await sleep(300);
    }
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
    await context.close();
    return {
      distinctProgressTexts: samples.size,
      first: [...samples][0],
      last: [...samples].at(-1),
    };
  },
  async secondTab() {
    const context = await fresh();
    const first = await context.newPage();
    await first.goto(`${base}/index.html`);
    await first.click("#start-play");
    await wait("first started", () => isStarted(first));
    const second = await context.newPage();
    const requested = [];
    second.on("request", (r) => /\.gzip$/.test(r.url()) && requested.push(r.url()));
    await second.goto(`${base}/index.html`);
    // The lock is taken on Play, so the second tab is refused when it plays.
    await second.click("#start-play");
    const message = await wait(
      "second refused",
      () =>
        second.evaluate(() => {
          const box = document.getElementById("start-message");
          return !box.hidden && box.textContent;
        }),
      20000,
    );
    await second.screenshot({ path: `${shots}/second-tab.png` });
    const stillRunning = await isStarted(first);
    await first.close();
    // Closing the first tab frees the lock: the second tab can start then.
    await second.reload();
    await second.click("#start-play").catch(() => {});
    await context.close();
    return { message, downloadsInSecondTab: requested.length, stillRunning };
  },
  async leaving() {
    const context = await fresh();
    const page = await context.newPage();
    const errors = [];
    errorsOf(page, errors);
    await page.goto(`${base}/index.html`);
    await page.click("#start-play");
    await wait("started", () => isStarted(page));
    // Workers of the whole browser, from its own session, before and after the page is left.
    const browserCdp = await browser.newBrowserCDPSession();
    const workers = async () =>
      (await browserCdp.send("Target.getTargets")).targetInfos.filter((t) => t.type === "worker")
        .length;
    const before = await workers();
    const memoryBefore = await page.evaluate(() => performance.memory?.usedJSHeapSize ?? null);
    await page.goto("about:blank");
    await sleep(4000);
    const afterLeaving = await workers();
    const after = await context.newPage();
    await after.goto(`${base}/index.html`);
    const message = await wait(
      "free lock",
      () =>
        after.evaluate(() => {
          const box = document.getElementById("start-message");
          return box.hidden ? "start screen" : box.textContent;
        }),
      20000,
    );
    await context.close();
    await browserCdp.detach().catch(() => {});
    return {
      workersBefore: before,
      workersAfterLeaving: afterLeaving,
      memoryBefore,
      lockAfterLeaving: message,
      errors: errors.slice(0, 5),
    };
  },
  // Headless Chrome keeps every page visible, so the page is frozen the way a background tab is:
  // its animation frames and timers stop. The wall must go on after it is thawed.
  async hidden() {
    const context = await fresh();
    const page = await context.newPage();
    const errors = [];
    errorsOf(page, errors);
    await page.goto(`${base}/index.html`);
    await page.click("#start-play");
    await wait("started", () => isStarted(page));
    const cdp = await context.newCDPSession(page);
    const before = await page.evaluate(() => window.wallStats.doomFps);
    await cdp.send("Page.setWebLifecycleState", { state: "frozen" });
    await sleep(6000);
    await cdp.send("Page.setWebLifecycleState", { state: "active" });
    const after = await wait(
      "pictures after thaw",
      async () => (await page.evaluate(() => window.wallStats?.doomFps ?? 0)) > 5,
      30000,
    );
    await sleep(2000);
    const later = await page.evaluate(() => window.wallStats.doomFps);
    await context.close();
    return {
      doomFpsBeforeFreeze: before,
      doomFpsAfterThaw: later,
      thawed: after,
      errors: errors.slice(0, 5),
    };
  },
  async deviceLost() {
    const context = await fresh({}, () => {
      const request = GPUAdapter.prototype.requestDevice;
      GPUAdapter.prototype.requestDevice = function (...args) {
        return request
          .apply(this, args)
          .then((device) => ((window.__devices ??= []).push(device), device));
      };
    });
    const page = await context.newPage();
    const errors = [];
    errorsOf(page, errors);
    await page.goto(`${base}/index.html`);
    await page.click("#start-play");
    await wait("started", () => isStarted(page));
    const before = await page.evaluate(() => window.wallStats.doomFps);
    await page.evaluate(() => window.__devices.at(-1).destroy());
    await sleep(1000);
    const after = await wait(
      "pictures after loss",
      () => page.evaluate(() => window.__devices.length > 1 && window.wallStats.fps > 0),
      20000,
    );
    await sleep(2000);
    const doom = await page.evaluate(() => window.wallStats.doomFps);
    await page.screenshot({ path: `${shots}/device-lost.png` });
    await context.close();
    return {
      devicesSeen: after,
      doomFpsBefore: before,
      doomFpsAfter: doom,
      errors: errors.slice(0, 5),
    };
  },
  async resize() {
    const context = await fresh();
    const page = await context.newPage();
    const errors = [];
    errorsOf(page, errors);
    await page.goto(`${base}/index.html`);
    await page.click("#start-play");
    await wait("started", () => isStarted(page));
    await page.setViewportSize({ width: 900, height: 600 });
    await sleep(2500);
    const small = await page.evaluate(() => window.wallStats.fps);
    await page.screenshot({ path: `${shots}/resized-900x600.png` });
    await page.setViewportSize({ width: 1440, height: 900 });
    await sleep(2500);
    const big = await page.evaluate(() => window.wallStats.fps);
    await context.close();
    return { fpsSmall: small, fpsBig: big, errors: errors.slice(0, 5) };
  },
  async keys() {
    const context = await fresh();
    const page = await context.newPage();
    await page.goto(`${base}/index.html`);
    await page.click("#start-play");
    await wait("started", () => isStarted(page));
    await page.mouse.click(700, 420);
    await wait(
      "inspector",
      () => page.evaluate(() => !document.getElementById("inspector").hidden),
      20000,
    );
    await page.keyboard.press("Tab");
    const focused = await page.evaluate(
      () =>
        document.activeElement?.tagName +
        " " +
        (document.activeElement?.id || document.activeElement?.textContent),
    );
    await page.keyboard.press("Escape");
    const closed = await wait(
      "Esc leads out",
      () => page.evaluate(() => document.getElementById("inspector").hidden),
      10000,
    ).then(
      () => true,
      () => false,
    );
    const names = await page.evaluate(() =>
      [...document.querySelectorAll("#inspector button, #inspector [role=group]")].map((b) =>
        (b.getAttribute("aria-label") || b.textContent).trim(),
      ),
    );
    await context.close();
    return { focusAfterTab: focused, escLeadsOut: closed, accessibleNames: names };
  },
};
// Plain texts for each way a download can fail; no technical error text reaches the visitor.
tests.downloadReasons = async () => {
  const found = {};
  for (const [name, route] of Object.entries({
    "server 404": (r) => r.fulfill({ status: 404, body: "missing" }),
    "connection reset": (r) => r.abort("connectionreset"),
  })) {
    const context = await fresh();
    const page = await context.newPage();
    let failures = 0;
    await page.route("**/*.gzip", async (r) => (failures++ < 1 ? route(r) : r.continue()));
    await page.goto(`${base}/index.html`);
    await page.click("#start-play");
    found[name] = await wait(
      "error shown",
      () =>
        page.evaluate(() => {
          const box = document.getElementById("start-error");
          return !box.hidden && box.textContent;
        }),
      30000,
    );
    await context.close();
  }
  return found;
};
// Hidden pages take no pictures; the wall goes on when the page is visible again (simulated: headless
// Chrome does not hide tabs, so `document.hidden` and `visibilitychange` are set by the test).
tests.hiddenFlag = async () => {
  const context = await fresh();
  const page = await context.newPage();
  await page.goto(`${base}/index.html`);
  await page.click("#start-play");
  await wait("started", () => isStarted(page));
  await sleep(1500);
  const running = await page.evaluate(() => window.wallStats.fps);
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await sleep(2500);
  const hiddenPictures = await page.evaluate(() => window.wallStats.fps);
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await wait("pictures after visible", () => page.evaluate(() => window.wallStats.fps > 5), 20000);
  await context.close();
  return { fpsVisible: running, fpsWhileHidden: hiddenPictures };
};
// The keyboard way to a pixel: column and row fields, then Enter.
tests.keyboardPixel = async () => {
  const context = await fresh();
  const page = await context.newPage();
  await page.goto(`${base}/index.html`);
  await page.click("#start-play");
  await wait("started", () => isStarted(page));
  await page.fill("#pixel-x", "12");
  await page.fill("#pixel-y", "34");
  await page.focus("#pixel-y");
  await page.keyboard.press("Enter");
  const name = await wait(
    "inspector by keyboard",
    () =>
      page.evaluate(
        () =>
          !document.getElementById("inspector").hidden &&
          document.getElementById("name").textContent,
      ),
    20000,
  );
  await page.keyboard.press("Escape");
  await wait(
    "Esc closes",
    () => page.evaluate(() => document.getElementById("inspector").hidden),
    10000,
  );
  await page.fill("#pixel-y", "999");
  await page.focus("#pixel-y");
  await page.keyboard.press("Enter");
  await sleep(800);
  const refused = await page.evaluate(() => document.getElementById("inspector").hidden);
  await context.close();
  return { name, outOfRangeIgnored: refused };
};
// The same with the mouse: a click in a field leaves the keys to it.
tests.mousePixel = async () => {
  const context = await fresh();
  const page = await context.newPage();
  await page.goto(`${base}/index.html`);
  await page.click("#start-play");
  await wait("started", () => isStarted(page));
  // The second one is typed while the first terminal is open and has the keyboard.
  const opened = [];
  for (const [column, row] of [
    ["12", "34"],
    ["300", "150"],
  ]) {
    for (const [field, value] of [
      ["#pixel-x", column],
      ["#pixel-y", row],
    ]) {
      await page.click(field, { clickCount: 3 });
      await page.keyboard.type(value);
      const shown = await page.inputValue(field);
      if (shown !== value) throw new Error(`${field} shows ${shown} after typing ${value}`);
    }
    await page.click("#open-terminal");
    const name = `Pixel ${column}, ${row}`;
    await wait(
      name,
      () =>
        page.evaluate(
          (name) =>
            !document.getElementById("inspector").hidden &&
            document.getElementById("name").textContent === name,
          name,
        ),
      20000,
    );
    opened.push(name);
  }
  await context.close();
  return { opened };
};
tests.mouseAim = async () => {
  // The mouse turns the player and shoots until it is let go. After that a click opens a pixel.
  const context = await fresh();
  const page = await context.newPage();
  await recordInput(page);
  await page.goto(`${base}/index.html`);
  await page.click("#start-play");
  await wait("started", () => isStarted(page));
  // The new game melts onto the screen.
  await sleep(4000);
  const locked = () => page.evaluate(() => document.pointerLockElement?.id ?? null);
  const picture = async () => (await page.screenshot()).toString("base64");
  /** The share of the picture above Doom's status bar that differs clearly. */
  const change = (a, b) =>
    page.evaluate(
      async (pictures) => {
        const [one, two] = await Promise.all(
          pictures.map(async (data) => {
            const image = await createImageBitmap(
              new Blob([Uint8Array.from(atob(data), (sign) => sign.charCodeAt(0))]),
            );
            const paper = new OffscreenCanvas(image.width, image.height).getContext("2d");
            paper.drawImage(image, 0, 0);
            return paper.getImageData(0, 0, image.width, Math.floor(image.height * 0.6)).data;
          }),
        );
        let changed = 0;
        for (let at = 0; at < one.length; at += 4)
          changed += Math.abs(one[at] - two[at]) + Math.abs(one[at + 1] - two[at + 1]) > 24;
        return changed / (one.length / 4);
      },
      [a, b],
    );
  await page.mouse.move(700, 300);
  await page.keyboard.press("m");
  await wait("mouse aim", async () => (await locked()) === "stage", 5000);
  const ahead = await picture();
  // A quarter of a turn to the right in steps, as a hand moves, and back.
  const sweep = async (by) => {
    for (let step = 0; step < 32; step++) {
      x += by / 32;
      await page.mouse.move(x, 300);
      await sleep(16);
    }
    await sleep(700);
  };
  let x = 100;
  await page.mouse.move(x, 300);
  await sleep(700);
  const start = await picture();
  await sweep(1024);
  const right = await picture();
  await page.screenshot({ path: `${shots}/mouse-aim.png` });
  await sweep(-1024);
  const back = await picture();
  const found = {
    firstMove: await change(ahead, start),
    turned: await change(start, right),
    returned: await change(start, back),
  };
  if (found.turned < 0.05 || found.returned > found.turned / 3)
    throw new Error(`the mouse does not turn the player: ${JSON.stringify(found)}`);
  const keys = () =>
    page.evaluate(() => {
      const all = [];
      const size = { a: 5, k: 3, l: 3, m: 2 };
      for (let at = 0; at < window.__sent.length; ) {
        const letter = String.fromCharCode(window.__sent[at]);
        if (letter === "k") all.push(window.__sent.slice(at + 1, at + 3).join());
        if (!size[letter]) return all;
        at += size[letter];
      }
      return all;
    });
  await page.mouse.down();
  await sleep(200);
  await page.mouse.up();
  await sleep(200);
  const fired = (await keys()).filter((key) => key.endsWith(",163"));
  if (fired.join(" ") !== "1,163 0,163") throw new Error(`a click sent ${fired.join(" ")}`);
  if (!(await page.isHidden("#inspector"))) throw new Error("a shot opened a pixel");
  await page.mouse.down();
  await page.keyboard.press("m");
  await wait("mouse let go", async () => (await locked()) === null, 5000);
  await sleep(200);
  const last = (await keys()).at(-1);
  if (last !== "0,163") throw new Error(`the game still fires after the mouse is let go: ${last}`);
  await page.mouse.up();
  await page.mouse.click(700, 300);
  await wait("pixel opened", () => page.isVisible("#inspector"), 20000);
  await context.close();
  return found;
};
// Touch devices are refused with a text that names the requirement, and nothing is downloaded.
tests.tablet = async () => {
  const context = await fresh({ ...devices["iPad Pro 11"] });
  const page = await context.newPage();
  const requested = [];
  page.on("request", (r) => /\.gzip$/.test(r.url()) && requested.push(r.url()));
  await page.goto(`${base}/index.html`);
  const message = await wait(
    "touch refusal",
    () =>
      page.evaluate(() => {
        const box = document.getElementById("start-message");
        return !box.hidden && box.textContent;
      }),
    20000,
  ).catch((e) => String(e));
  const pointer = await page.evaluate(() => matchMedia("(pointer: coarse)").matches);
  if (await page.isVisible("#start-small a")) throw new Error("offers a demo that refuses too");
  await context.close();
  return { message, pointerCoarse: pointer, downloads: requested.length };
};
// A key held when the window loses focus gets its release: a browser sends no keyup then.
tests.releaseOnBlur = async () => {
  const context = await fresh();
  const page = await context.newPage();
  await recordInput(page);
  await page.goto(`${base}/index.html`);
  await page.click("#start-play");
  await wait("started", () => isStarted(page));
  await page.keyboard.down("ArrowRight");
  await page.waitForTimeout(300);
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await page.waitForTimeout(300);
  const sent = await page.evaluate(() => window.__sent);
  await context.close();
  const press = sent.findIndex((_, i) => [107, 1, 0xae].every((b, k) => sent[i + k] === b));
  const release = sent.findIndex(
    (_, i) => i > press && [107, 0, 0xae].every((b, k) => sent[i + k] === b),
  );
  return { pressed: press >= 0, released: release >= 0 };
};
// A download that never answers fails with its text and a retry button, after the stall time.
tests.stalled = async () => {
  const context = await fresh();
  const page = await context.newPage();
  await page.route("**/linux.wasm.gzip", () => {});
  await page.goto(`${base}/index.html`);
  await page.click("#start-play");
  const shown = await wait(
    "stall text",
    () =>
      page.evaluate(() => {
        const box = document.getElementById("start-error");
        return !box.hidden && box.textContent;
      }),
    60000,
  );
  const retry = await page.evaluate(() => !document.getElementById("start-retry").hidden);
  await context.close();
  return { shown, retry };
};
// A failure of a machine after the start ends the wall with a reason and a retry button.
tests.machineFailure = async () => {
  const context = await fresh();
  const page = await context.newPage();
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, ...rest) {
      if (message && message.type === "start" && "machines" in message) window.__machines = this;
      return post.call(this, message, ...rest);
    };
  });
  await page.goto(`${base}/index.html`);
  await page.click("#start-play");
  await wait("started", () => isStarted(page));
  // A question without a pixel is a request the machines cannot answer.
  await page.evaluate(() => window.__machines.postMessage({ type: "state" }));
  const shown = await wait(
    "stopped text",
    () =>
      page.evaluate(() => {
        const text = document.getElementById("message").textContent;
        return text.startsWith("The wall stopped") && text;
      }),
    20000,
  );
  const retry = await page.evaluate(() => !document.getElementById("stopped").hidden);
  await context.close();
  return { shown, retry, raw: shown.includes("TypeError") };
};
// A browser whose clock counts whole milliseconds: a picture that changes nothing takes 0 ms, and
// the wall has to go on after it, through the still title into Doom's demo.
tests.coarseClock = async () => {
  const context = await fresh();
  const page = await context.newPage();
  // Playwright does not see the requests of a worker's own workers, so the worker that starts the
  // machines gets their code with the other clock in front.
  await context.route("**/machines.worker-*.js", async (route) => {
    const response = await route.fetch();
    const code = await response.text();
    const [name] = code.match(/linux\.worker-[\w-]+\.js/);
    const machine = await (await fetch(new URL(name, route.request().url()))).text();
    const clock =
      "const exact = performance.now.bind(performance); performance.now = () => Math.floor(exact());";
    const start = `const Plain = Worker;
      const source = ${JSON.stringify(clock + machine)};
      self.Worker = function (_, options) {
        return new Plain(URL.createObjectURL(new Blob([source], { type: "text/javascript" })), options);
      };`;
    await route.fulfill({ response, body: start + code });
  });
  await page.goto(`${base}/index.html`);
  await page.click("#start-demo");
  await wait("started", () => isStarted(page));
  await wait(
    "Doom's demo after the title",
    () => page.evaluate(() => window.wallStats.written > 10000 && window.wallStats.fps > 1),
    60000,
  );
  await context.close();
  return "goes on";
};
// Sixteen terminals with programs stay open; a seventeenth is refused with a text.
tests.windowLimit = async () => {
  const context = await fresh();
  const page = await context.newPage();
  await page.goto(`${base}/index.html`);
  await page.click("#start-play");
  await wait("started", () => isStarted(page));
  const open = async (x) => {
    await page.fill("#pixel-x", String(x));
    await page.fill("#pixel-y", "10");
    await page.click("#open-terminal");
  };
  for (let x = 10; x < 26; x++) {
    await open(x);
    await wait(
      `pixel ${x}`,
      () =>
        page.evaluate(
          (name) => document.getElementById("name").textContent === name,
          `Pixel ${x}, 10`,
        ),
      20000,
    );
    await page.click("#shell");
    await wait(
      `shell at ${x}`,
      () =>
        page.evaluate(() => document.getElementById("state").textContent.includes("sh (process")),
      20000,
    );
  }
  await open(26);
  const refused = await wait(
    "refusal",
    () =>
      page.evaluate(() => {
        const text = document.getElementById("message").textContent;
        return text.includes("terminals are open") && text;
      }),
    20000,
  );
  const opened = await page.evaluate(() => document.getElementById("name").textContent);
  await context.close();
  return { refused, stillOn: opened };
};
// A tab that only shows the start screen holds no lock: another tab can play.
tests.startScreenOnly = async () => {
  const context = await fresh();
  const idle = await context.newPage();
  await idle.goto(`${base}/index.html`);
  await wait("start screen", () => idle.evaluate(() => !document.getElementById("start").hidden));
  const playing = await context.newPage();
  await playing.goto(`${base}/index.html`);
  await playing.click("#start-play");
  await wait("second tab started", () => isStarted(playing));
  await context.close();
  return { started: true };
};
/** Opens the terminal of a pixel from the bar, then waits until its window is selected. */
const openFromBar = async (page, x, y) => {
  await page.fill("#pixel-x", String(x));
  await page.fill("#pixel-y", String(y));
  await page.click("#open-terminal");
  await wait(`window ${x},${y}`, () =>
    page.evaluate(() => !!document.querySelector(".window.selected")),
  );
};
/** The text that the inspector's byte dump shows, from its hex columns. */
const dumpText = (page) =>
  page.evaluate(() => {
    const bytes = [];
    for (const row of document.querySelectorAll("#bytes > div"))
      for (const hex of row.textContent.slice(0, 23).trim().split(/\s+/).filter(Boolean))
        bytes.push(parseInt(hex, 16));
    return new TextDecoder().decode(new Uint8Array(bytes));
  });

tests.burstPaste = async () => {
  // A paste is one burst of about 200 KB: every byte must reach the program (wc counts them all).
  const context = await fresh();
  const page = await context.newPage();
  const errors = [];
  errorsOf(page, errors);
  await page.goto(`${base}/index.html`);
  await page.click("#start-play");
  await wait("started", () => isStarted(page), 240000);
  await openFromBar(page, 10, 10);
  await page.click("#shell");
  await sleep(4000);
  await page.locator(".window.selected").click();
  await page.keyboard.type("wc -c\n", { delay: 20 });
  await sleep(1000);
  const line =
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_=+[]{};:,.<>/?|~!@#$%^&*()ABCDEFGHIJ";
  const text = (line.slice(0, 79) + "\n").repeat(2500);
  await page.keyboard.insertText(text);
  await page.keyboard.press("Control+d");
  // The count is what wc prints after the end of its input. Without one, the end of the output is reported.
  // Linux prints it inside of an echoed line if the terminal is still busy with the echo.
  const counted = await wait(
    "wc output",
    async () => {
      const found = (await dumpText(page)).match(/\d+(?=\r\n)/g);
      return found ? Number(found.at(-1)) : false;
    },
    120000,
  ).catch(() => null);
  const tail = counted === null ? (await dumpText(page)).slice(-120) : undefined;
  await context.close();
  return { sent: text.length, counted, tail, errors: errors.slice(0, 3) };
};

tests.lostDeviceStops = async () => {
  // The device cannot be restored: the wall stops, says so, and offers to start over.
  const context = await fresh({}, () => {
    const request = GPUAdapter.prototype.requestDevice;
    let count = 0;
    GPUAdapter.prototype.requestDevice = function (...args) {
      if (++count > 1) return Promise.reject(new Error("no device for the test"));
      return request
        .apply(this, args)
        .then((device) => ((window.__devices ??= []).push(device), device));
    };
  });
  const page = await context.newPage();
  await page.goto(`${base}/index.html`);
  await page.click("#start-play");
  await wait("started", () => isStarted(page));
  await page.evaluate(() => window.__devices[0].destroy());
  await wait(
    "stopped",
    () => page.evaluate(() => !document.getElementById("stopped").hidden),
    30000,
  );
  await sleep(2000);
  const state = await page.evaluate(() => ({
    message: document.getElementById("message").textContent,
    fps: window.wallStats.fps,
  }));
  await page.screenshot({ path: `${shots}/device-stopped.png` });
  await context.close();
  return state;
};

tests.noAdapterRefused = async () => {
  // WebGPU is there, but no adapter: the page refuses before anything is downloaded.
  const context = await fresh({}, () => {
    GPU.prototype.requestAdapter = async () => null;
  });
  const page = await context.newPage();
  const requested = [];
  page.on("request", (r) => /\.gzip$/.test(r.url()) && requested.push(r.url()));
  await page.goto(`${base}/index.html`);
  const message = await wait("refusal", () =>
    page.evaluate(() => {
      const text = document.getElementById("start-message");
      return !text.hidden && text.textContent;
    }),
  );
  await sleep(1000);
  await context.close();
  return { message, requested };
};

tests.doubleOpenOne = async () => {
  // Two pixels opened in one turn: one window stays open, and it is the only selected one.
  const context = await fresh();
  const page = await context.newPage();
  await page.goto(`${base}/index.html`);
  await page.click("#start-play");
  await wait("started", () => isStarted(page), 240000);
  await page.evaluate(() => {
    const x = document.getElementById("pixel-x"),
      y = document.getElementById("pixel-y");
    const form = document.getElementById("pixel-form");
    x.value = "20";
    y.value = "20";
    form.requestSubmit();
    x.value = "21";
    y.value = "20";
    form.requestSubmit();
  });
  await sleep(6000);
  const opened = await page.evaluate(() => ({
    windows: document.querySelectorAll(".window").length,
    selected: document.querySelectorAll(".window.selected").length,
  }));
  await page.keyboard.press("Escape");
  await sleep(1000);
  const afterEscape = await page.evaluate(() => ({
    windows: document.querySelectorAll(".window").length,
    selected: document.querySelectorAll(".window.selected").length,
  }));
  await context.close();
  return { opened, afterEscape };
};

tests.formUnderStart = async () => {
  // During the download the form under the start screen must not submit: Enter stays on the page.
  const context = await fresh();
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 50,
    downloadThroughput: 300_000,
    uploadThroughput: 300_000,
  });
  await page.goto(`${base}/index.html`);
  await page.click("#start-play");
  await wait(
    "download bar",
    () => page.evaluate(() => !document.getElementById("start-bar").hidden),
    30000,
  );
  await page.evaluate(() => (window.__mark = 1));
  await page.focus("#open-terminal").catch(() => {});
  await page.keyboard.press("Enter");
  await sleep(2500);
  const after = await page.evaluate(() => ({
    mark: window.__mark ?? null,
    url: location.pathname + location.search,
    startHidden: document.getElementById("start").hidden,
  }));
  await context.close();
  return after;
};

tests.keyDuringDownload = async () => {
  // A key pressed while the game data loads must not stop the commands that come after the start.
  const context = await fresh();
  const page = await context.newPage();
  await recordInput(page);
  const errors = [];
  errorsOf(page, errors);
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 50,
    downloadThroughput: 300_000,
    uploadThroughput: 300_000,
  });
  await page.goto(`${base}/index.html`);
  await page.click("#start-play");
  await wait(
    "download bar",
    () => page.evaluate(() => !document.getElementById("start-bar").hidden),
    30000,
  );
  await page.keyboard.press("ArrowUp");
  await wait("started", () => isStarted(page), 240000);
  const before = await page.evaluate(() => window.__sent.length);
  await page.click("#play");
  await sleep(1500);
  const after = await page.evaluate(() => window.__sent.length);
  await context.close();
  return { before, after, sent: after - before, errors: errors.slice(0, 3) };
};

tests.demoWaitsForPlay = async () => {
  // The 400-terminal demo loads nothing before Play, and shows its age notice first.
  const context = await fresh();
  const page = await context.newPage();
  const requested = [];
  page.on("request", (r) => /\.gzip$|\.wasm$/.test(r.url()) && requested.push(r.url()));
  await page.goto(`${base}/widgets.html?grid=20x20`);
  await sleep(5000);
  const before = { requested: [...requested], notice: await page.textContent("#start-age") };
  await page.click("#start-play");
  await wait("game data", async () => requested.some((u) => /freedoom1/.test(u)), 60000);
  await context.close();
  return { before, afterPlay: requested.length > 0 };
};

tests.startPicture = async () => {
  // A picture of the game fills both start screens at every size and hides the page behind it.
  const found = {};
  for (const [width, height] of [
    [1280, 800],
    [2560, 1300],
    [390, 844],
  ]) {
    const context = await fresh({ viewport: { width, height } });
    const page = await context.newPage();
    for (const name of ["index", "widgets"]) {
      const loaded = page.waitForResponse((r) => /scene-.*\.png$/.test(r.url()) && r.ok());
      await page.goto(`${base}/${name}.html`);
      await loaded;
      const { size, color } = await page.evaluate(() => {
        const style = getComputedStyle(document.getElementById("start"));
        const probe = document.createElement("i");
        probe.style.cssText = `position:absolute;width:${style.backgroundSize.split(", ").at(-1).split(" ")[0]}`;
        document.body.append(probe);
        const size = probe.getBoundingClientRect().width;
        probe.remove();
        return { size, color: style.backgroundColor };
      });
      if (color !== "rgb(0, 0, 0)") throw new Error(`${name}: the page shows through: ${color}`);
      if (size < width || (size / 320) * 200 < height || size % 320)
        throw new Error(`${name} at ${width}x${height}: the picture is ${size} wide`);
      found[`${name} ${width}x${height}`] = size / 320;
    }
    await context.close();
  }
  return found;
};

tests.stageNumbers = async () => {
  // The numbers of the bar are not live regions, and the download text is not announced each chunk.
  const context = await fresh();
  const page = await context.newPage();
  await page.goto(`${base}/index.html`);
  const attributes = await page.evaluate(() => ({
    outputs: [...document.querySelectorAll("#numbers output")].map((o) =>
      o.getAttribute("aria-live"),
    ),
    startBarRole: document.getElementById("start-bar").getAttribute("role"),
    startBarLive: document.getElementById("start-bar").getAttribute("aria-live"),
  }));
  await context.close();
  return attributes;
};

tests.layoutFit = async () => {
  // At 1920x1080 the wall fills most of the stage.
  const context = await fresh({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  await page.goto(`${base}/index.html`);
  await page.click("#start-play");
  await wait("picture", () => isStarted(page), 240000);
  await sleep(1500);
  const sizes = await page.evaluate(() => {
    const box = (el) => el.getBoundingClientRect();
    const canvas = box(document.querySelector("#wall canvas"));
    const stage = box(document.getElementById("stage"));
    return { canvas: [canvas.width, canvas.height], stage: [stage.width, stage.height] };
  });
  await context.close();
  return {
    ...sizes,
    share: (sizes.canvas[0] * sizes.canvas[1]) / (sizes.stage[0] * sizes.stage[1]),
  };
};

tests.resizedStart = async () => {
  // The window gets smaller while the workers start: each terminal still fills its place, sharply.
  const context = await fresh({ viewport: { width: 1920, height: 1200 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  await page.goto(`${base}/index.html`);
  const worker = page.waitForEvent("worker", { predicate: (one) => /surface/.test(one.url()) });
  await page.click("#start-play");
  await worker;
  await page.setViewportSize({ width: 1400, height: 900 });
  await wait("picture", () => isStarted(page), 240000);
  await sleep(5000);
  const canvas = page.locator("#wall canvas");
  const size = await canvas.evaluate((el) => [el.width, el.height]);
  const picture = (await canvas.screenshot()).toString("base64");
  /** The share of terminals that have one color. */
  const even = await page.evaluate(
    async ([data, across, down]) => {
      const bytes = Uint8Array.from(atob(data), (sign) => sign.charCodeAt(0));
      const image = await createImageBitmap(new Blob([bytes]));
      const paper = new OffscreenCanvas(image.width, image.height).getContext("2d");
      paper.drawImage(image, 0, 0);
      const { data: colors, width } = paper.getImageData(0, 0, image.width, image.height);
      const [w, h] = [image.width / across, image.height / down];
      const color = (x, y) => colors.slice((y * width + x) * 4, (y * width + x) * 4 + 3).join();
      let even = 0;
      for (let y = 0; y < down; y++)
        for (let x = 0; x < across; x++)
          even += color(x * w, y * h) === color(x * w + w - 1, y * h + h - 1);
      return even / (across * down);
    },
    [picture, 320, 200],
  );
  await context.close();
  if (even < 0.99) throw new Error(`only ${even} of the terminals have one color`);
  return { size, even };
};

const results = {};
for (const [name, test] of Object.entries(tests)) {
  if (only.length && !only.includes(name)) continue;
  try {
    results[name] = await test();
  } catch (error) {
    results[name] = "FAIL " + String(error.message ?? error).slice(0, 400);
  }
  console.log(name, JSON.stringify(results[name]));
}
// Playwright can wait forever for a browser that is already gone.
await Promise.race([browser.close(), new Promise((done) => setTimeout(done, 5000))]);
process.exit(Object.values(results).some((result) => String(result).startsWith("FAIL")) ? 1 : 0);
