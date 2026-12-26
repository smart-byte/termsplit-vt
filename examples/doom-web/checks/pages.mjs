// Page checks for the three Doom pages: widths and zoom, German, names of buttons, the browsers
// sentence, downloads that fail on the demo, and the numbers of the demo's address.
// Usage: BASE=http://127.0.0.1:PORT node checks/pages.mjs [name ...]
import { createRequire } from "node:module";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const require = createRequire(new URL("../package.json", import.meta.url));
const { chromium } = require("playwright");
const base = process.env.BASE ?? "http://127.0.0.1:4497";
const shots =
  process.env.SHOTS ??
  join(
    process.env.DOOM_WEB_WORK ??
      fileURLToPath(new URL("../../../target/doom-web", import.meta.url)),
    "checks",
    "pages",
  );
mkdirSync(shots, { recursive: true });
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
  throw new Error(`timed out: ${what} (last ${JSON.stringify(last)})`);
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
const errorsOf = (page, list) => {
  page.on("pageerror", (e) => list.push("pageerror " + String(e).slice(0, 300)));
  page.on("console", (m) => {
    if (m.type() === "error") list.push("error " + m.text().slice(0, 300));
  });
};
const pageUrl = (name, lang = "en", query = {}) => {
  const url = new URL(`${base}/${name}`);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  if (lang === "de") url.searchParams.set("lang", "de");
  return url.href;
};

/** Words that only an English page shows; the licenses text itself is English and not checked. */
const ENGLISH = [
  "Play",
  "Try again",
  "Watch the demo",
  "Back to Doom",
  "Freeze",
  "Reset",
  "Run a shell",
  "Run Doom",
  "Program",
  "Size",
  "Cell",
  "Read",
  "frames per second",
  "KB per second",
  "written per frame",
  "Loading",
  "Starting",
  "Not started",
  "Licenses and source",
  "Open",
  "Column",
  "Row",
  "Changed pixels",
  "Every pixel",
  "New game",
  "Waiting",
  "Press",
  "Arrows",
  "Click",

  "the",
  "and",
  "with",
  "from",
  "Stop",
  "machine",
  "Doom is",
  "The wall",
  "This page",

  "Modes",
  "Scrollback",
];
const BROWSERS = {
  "index.html en":
    "This page needs WebGPU and WebAssembly JSPI: a current Chrome, Edge, Firefox or Safari on a computer.",
  "index.html de":
    "Diese Seite braucht WebGPU und WebAssembly JSPI: ein aktuelles Chrome, Edge, Firefox oder Safari auf einem Computer.",
  "widgets.html en":
    "Runs in a current Chrome, Edge, Firefox or Safari on a computer, fastest with WebGPU.",
  "widgets.html de":
    "Läuft in einem aktuellen Chrome, Edge, Firefox oder Safari auf einem Computer, am schnellsten mit WebGPU.",
};

/** The English words that show on the page (outside the licenses text) and in its labels. */
const visibleEnglish = (page) =>
  page.evaluate((words) => {
    const found = new Set();
    const check = (text) => {
      // The name of the font license is a proper name in both languages.
      text = text.replace(/SIL Open Font License/g, "");
      for (const word of words) {
        const pattern = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (new RegExp(`(^|[^\\p{L}])${pattern}($|[^\\p{L}])`, "u").test(text)) found.add(word);
      }
    };
    const licenses = document.getElementById("licenses");
    const clone = document.body.cloneNode(true);
    clone.querySelector("#licenses")?.remove();
    for (const el of clone.querySelectorAll("[hidden]")) el.remove();
    check(clone.innerText ?? clone.textContent);
    for (const el of document.querySelectorAll("[aria-label]"))
      if (!licenses?.contains(el)) check(el.getAttribute("aria-label"));
    for (const el of document.querySelectorAll("option, optgroup"))
      check(el.textContent || el.label || "");
    check(document.title);
    return [...found];
  }, ENGLISH);

const tests = {
  async overflow() {
    const widths = [160, 195, 320, 384, 390, 512, 720, 768, 1024, 1440];
    const found = [];
    for (const name of ["index.html", "widgets.html", "licenses.html"])
      for (const lang of ["en", "de"])
        for (const width of widths) {
          const context = await fresh({ viewport: { width, height: 800 } });
          const page = await context.newPage();
          await page.goto(pageUrl(name, lang));
          await sleep(600);
          const over = await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          );
          if (over > 0) found.push({ name, lang, width, over });
          await context.close();
        }
    // The demo after Play: the stage scrolls, the page does not.
    for (const width of [320, 390]) {
      const context = await fresh({ viewport: { width, height: 800 } });
      const page = await context.newPage();
      await page.goto(pageUrl("widgets.html"));
      await page.click("#start-play");
      await wait(
        "demo stage",
        () => page.evaluate(() => document.querySelectorAll(".pane").length > 0),
        60000,
      );
      await sleep(500);
      const over = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      if (over > 0) found.push({ name: "widgets.html after Play", width, over });
      await context.close();
    }
    return { overflowing: found };
  },

  /** The license text in its code blocks is read whole on a phone: no line is cut off sideways. */
  async licenseLines() {
    const found = [];
    for (const width of [320, 390]) {
      const context = await fresh({ viewport: { width, height: 800 } });
      const page = await context.newPage();
      await page.goto(pageUrl("licenses.html"));
      await sleep(400);
      const cut = await page.evaluate(() =>
        [...document.querySelectorAll("#licenses pre")]
          .map((pre, index) => ({ index, scroll: pre.scrollWidth, shown: pre.clientWidth }))
          .filter((block) => block.scroll > block.shown),
      );
      for (const block of cut) found.push({ width, ...block });
      await context.close();
    }
    return { cut: found };
  },

  /** 200 % zoom: a device pixel ratio of 2 at half the CSS width of the 320 to 1440 px screens. */
  async zoom() {
    const widths = [160, 195, 384, 512, 720];
    const found = [];
    for (const name of ["index.html", "widgets.html", "licenses.html"])
      for (const lang of ["en", "de"])
        for (const width of widths) {
          const context = await fresh({ viewport: { width, height: 800 }, deviceScaleFactor: 2 });
          const page = await context.newPage();
          await page.goto(pageUrl(name, lang));
          await sleep(600);
          const over = await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          );
          const dpr = await page.evaluate(() => window.devicePixelRatio);
          if (over > 0 || dpr !== 2) found.push({ name, lang, width, over, dpr });
          await context.close();
        }
    for (const width of [160, 195]) {
      const context = await fresh({ viewport: { width, height: 800 }, deviceScaleFactor: 2 });
      const page = await context.newPage();
      await page.goto(pageUrl("widgets.html"));
      await page.click("#start-play");
      await wait(
        "demo stage at 200 %",
        () => page.evaluate(() => document.querySelectorAll(".pane").length > 0),
        60000,
      );
      await sleep(500);
      const over = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      if (over > 0) found.push({ name: "widgets.html after Play", width, over });
      await context.close();
    }
    return { overflowing: found };
  },

  /** The start button can be scrolled into the window on a short or narrow screen. */
  async reachable() {
    const sizes = [
      [320, 480, 1],
      [390, 664, 1],
      [160, 284, 2],
      [195, 800, 2],
      [160, 800, 2],
    ];
    const found = [];
    for (const name of ["widgets.html", "index.html"])
      for (const lang of ["en", "de"])
        for (const [width, height, dpr] of sizes) {
          const context = await fresh({ viewport: { width, height }, deviceScaleFactor: dpr });
          const page = await context.newPage();
          await page.goto(pageUrl(name, lang));
          await sleep(400);
          const box = await page.evaluate(() => {
            const button = document.getElementById("start-play");
            button.scrollIntoView({ block: "center" });
            const r = button.getBoundingClientRect();
            return { top: r.top, bottom: r.bottom, height: innerHeight };
          });
          if (box.top < 0 || box.bottom > box.height)
            found.push({ name, lang, width, height, ...box });
          await context.close();
        }
    return { unreachable: found };
  },

  async german() {
    const found = {};
    for (const name of ["index.html", "widgets.html", "licenses.html"]) {
      const context = await fresh();
      const page = await context.newPage();
      await page.goto(pageUrl(name, "de"));
      await sleep(800);
      const lang = await page.evaluate(() => document.documentElement.lang);
      const title = await page.title();
      const english = await visibleEnglish(page);
      const links = await page.evaluate(() =>
        // #language leads to the English page.
        [...document.querySelectorAll("a[href]:not(#language)")]
          .map((a) => a.getAttribute("href"))
          .filter((href) => /\.html(\?|$)/.test(href) && !/lang=de/.test(href)),
      );
      found[name] = { lang, title, english, linksWithoutLanguage: links };
      await context.close();
    }
    return found;
  },

  async browsers() {
    const found = {};
    for (const name of ["index.html", "widgets.html"])
      for (const lang of ["en", "de"]) {
        const context = await fresh();
        const page = await context.newPage();
        await page.goto(pageUrl(name, lang));
        found[`${name} ${lang}`] = await wait(
          "sentence",
          () =>
            page.evaluate(
              (sentence) =>
                [...document.querySelectorAll("body *")].some(
                  (el) =>
                    el.childElementCount === 0 &&
                    el.textContent.trim() === sentence &&
                    el.getClientRects().length > 0,
                ),
              BROWSERS[`${name} ${lang}`],
            ),
          20000,
        ).then(() => "shown");
        await context.close();
      }
    return found;
  },

  async unnamedButtons() {
    const context = await fresh({}, () =>
      Object.defineProperty(navigator, "gpu", { value: undefined }),
    );
    const page = await context.newPage();
    await page.goto(pageUrl("index.html"));
    await wait(
      "refusal shown",
      () => page.evaluate(() => !document.getElementById("start-message").hidden),
      20000,
    );
    const unnamed = await page.evaluate(() =>
      [...document.querySelectorAll("button")]
        .filter((b) => b.getClientRects().length > 0)
        .filter((b) => !(b.textContent.trim() || b.getAttribute("aria-label")))
        .map((b) => b.id || b.outerHTML.slice(0, 80)),
    );
    const visible = await page.evaluate(() =>
      [...document.querySelectorAll("button")]
        .filter((b) => b.getClientRects().length > 0)
        .map((b) => b.id || b.textContent.trim()),
    );
    await context.close();
    return { unnamed, visibleButtons: visible };
  },

  async demoDownloadFails() {
    const context = await fresh();
    const page = await context.newPage();
    const errors = [];
    errorsOf(page, errors);
    let failures = 0;
    await page.route("**/*.gzip", async (route) =>
      failures++ < 1 ? route.abort("failed") : route.continue(),
    );
    await page.goto(pageUrl("widgets.html"));
    await page.click("#start-play");
    const shown = await wait(
      "failure shown",
      () =>
        page.evaluate(() =>
          document.getElementById("retry").hidden
            ? ""
            : document.getElementById("problem").textContent,
        ),
      60000,
    );
    await page.screenshot({ path: `${shots}/demo-download-failed.png` });
    await page.click("#retry");
    await wait("frames after retry", () => page.evaluate(() => !!window.doomStats?.panes), 120000);
    await context.close();
    return { shown, errors: errors.slice(0, 3) };
  },

  async demoDamagedFile() {
    const context = await fresh();
    const page = await context.newPage();
    await page.route("**/doom.wasm", async (route) => {
      const response = await route.fetch();
      const body = Buffer.from(await response.body());
      body[body.length >> 1] ^= 0x40;
      await route.fulfill({ response, body });
    });
    await page.goto(pageUrl("widgets.html"));
    await page.click("#start-play");
    const shown = await wait(
      "damaged shown",
      () =>
        page.evaluate(() =>
          document.getElementById("retry").hidden
            ? ""
            : document.getElementById("problem").textContent,
        ),
      60000,
    );
    await context.close();
    return { shown };
  },

  /** The wall names the Linux machines it runs: the machines of the address, and one for Doom. */
  async machinesText() {
    const found = {};
    for (const [lang, machines] of [
      ["en", undefined],
      ["en", "4"],
      ["de", "4"],
    ]) {
      const context = await fresh();
      const page = await context.newPage();
      const url = pageUrl("index.html", lang, machines ? { machines } : {});
      await page.goto(url);
      await sleep(300);
      found[`${lang} ${machines ?? "default"}`] = await page.evaluate(
        () =>
          document
            .getElementById("start-about")
            .textContent.match(/(\S+) Linux[ -](machines|Rechner)/)?.[1],
      );
      await context.close();
    }
    return found;
  },

  /** One flipped byte in the middle of the game data: the demo says the file is damaged. */
  async demoFlipGame() {
    const context = await fresh();
    const page = await context.newPage();
    await page.route("**/freedoom1.wad.gzip", async (route) => {
      const response = await route.fetch();
      const body = Buffer.from(await response.body());
      body[body.length >> 1] ^= 0x40;
      await route.fulfill({ response, body });
    });
    await page.goto(pageUrl("widgets.html"));
    await page.click("#start-play");
    const shown = await wait("damaged text", () =>
      page.evaluate(() =>
        document.getElementById("retry").hidden
          ? ""
          : document.getElementById("problem").textContent,
      ),
    );
    await context.close();
    const expected = "A downloaded file is damaged and was dropped. Try again.";
    if (shown !== expected) throw new Error(`demo shows ${JSON.stringify(shown)}`);
    return { shown };
  },

  /** A page that answers instead of the game data: the server text, in both languages. */
  async demoPageInsteadOfFile() {
    const result = {};
    for (const lang of ["en", "de"]) {
      const context = await fresh();
      const page = await context.newPage();
      await page.route("**/freedoom1.wad.gzip", (route) =>
        route.fulfill({
          status: 200,
          contentType: "text/html",
          body: "<!doctype html><title>Moved</title>",
        }),
      );
      await page.goto(pageUrl("widgets.html", lang));
      await page.click("#start-play");
      result[lang] = await wait(`${lang} server text`, () =>
        page.evaluate(() =>
          document.getElementById("retry").hidden
            ? ""
            : document.getElementById("problem").textContent,
        ),
      );
      await context.close();
    }
    const expected = {
      en: "The server does not offer the game files. Try again later.",
      de: "Der Server bietet die Spieldateien nicht an. Versuche es später erneut.",
    };
    for (const lang of ["en", "de"])
      if (result[lang] !== expected[lang]) throw new Error(`${lang}: ${result[lang]}`);
    return result;
  },

  /** A flipped byte in the kernel on the wall: the start screen says the file is damaged. */
  async wallFlipKernel() {
    const context = await fresh();
    const page = await context.newPage();
    await page.route("**/linux.wasm.gzip", async (route) => {
      const response = await route.fetch();
      const body = Buffer.from(await response.body());
      body[body.length >> 1] ^= 0x40;
      await route.fulfill({ response, body });
    });
    await page.goto(pageUrl("index.html"));
    await page.click("#start-play");
    const shown = await wait("wall damaged text", () =>
      page.evaluate(() => {
        const failure = document.getElementById("start-error");
        return failure.hidden ? "" : failure.textContent;
      }),
    );
    await context.close();
    const expected = "A downloaded file is damaged and was dropped. Try again.";
    if (shown !== expected) throw new Error(`wall shows ${JSON.stringify(shown)}`);
    return { shown };
  },

  /** Doom quits in the demo: the page says so and "Play again" starts a new game. */
  async demoQuit() {
    const context = await fresh();
    const page = await context.newPage();
    await page.goto(pageUrl("widgets.html"));
    await page.click("#start-play");
    await wait(
      "frames",
      () =>
        page.evaluate(() => /frames per second/.test(document.getElementById("stats").textContent)),
      120000,
    );
    // The new game must use the layout that is on the page by then, not the one of the first game.
    await page.click('#layouts button[data-layout="4x4"]');
    await wait("the other layout", () => page.evaluate(() => window.doomStats?.grid === "4x4"));
    for (const key of ["Escape", "ArrowUp", "Enter", "KeyY"]) {
      await page.keyboard.press(key);
      await sleep(400);
    }
    const ended = await wait("ended", () =>
      page.evaluate(() =>
        document.getElementById("retry").hidden
          ? ""
          : document.getElementById("problem").textContent,
      ),
    );
    const again = await page.evaluate(() => document.getElementById("retry").textContent);
    await sleep(2500);
    const kept = await page.evaluate(() => document.getElementById("problem").textContent);
    const numbers = await page.evaluate(() => document.getElementById("stats").textContent);
    // Enter works the button that has the focus: the keys are no longer Doom's.
    await page.keyboard.press("Enter");
    await wait(
      "frames after Play again",
      () =>
        page.evaluate(() => /frames per second/.test(document.getElementById("stats").textContent)),
      120000,
    );
    const problem = await page.evaluate(() => document.getElementById("problem").textContent);
    await context.close();
    if (ended !== "Doom has ended." || again !== "Play again" || kept !== ended)
      throw new Error(`ended ${JSON.stringify({ ended, again, kept })}`);
    if (numbers || problem) throw new Error(`both texts: ${JSON.stringify({ numbers, problem })}`);
    return { ended, again };
  },

  /** Terminals that cannot start: the text for it, and a button that loads the page anew. */
  async demoCannotDraw() {
    const context = await fresh({}, () => {
      HTMLCanvasElement.prototype.getContext = () => {
        throw new Error("no canvas");
      };
      Object.defineProperty(navigator, "gpu", { value: undefined });
    });
    const page = await context.newPage();
    await page.goto(pageUrl("widgets.html"));
    await page.click("#start-play");
    const shown = await wait("failure shown", () =>
      page.evaluate(() =>
        document.getElementById("retry").hidden
          ? ""
          : document.getElementById("problem").textContent,
      ),
    );
    await Promise.all([page.waitForNavigation(), page.keyboard.press("Enter")]);
    await context.close();
    if (shown !== "Doom could not start. Try again.") throw new Error(shown);
    return { shown };
  },

  /** F6 moves to the controls, Esc back to Doom, and a clicked layout leaves Enter to Doom. */
  async demoKeys() {
    const context = await fresh();
    const page = await context.newPage();
    await page.goto(pageUrl("widgets.html"));
    await page.click("#start-play");
    await wait("frames", () => page.evaluate(() => window.doomStats?.presented > 5), 120000);
    const focus = () =>
      page.evaluate(() => document.activeElement.dataset.layout ?? document.activeElement.tagName);
    const seen = [];
    await page.keyboard.press("F6");
    seen.push(await focus());
    await page.keyboard.press("Tab");
    seen.push(await focus());
    await page.keyboard.press("Enter");
    await wait("Enter picks a layout", () =>
      page.evaluate(() => document.querySelectorAll(".pane").length === 4),
    );
    await page.keyboard.press("Escape");
    seen.push(await focus());
    await page.click('#layouts button[data-layout="4x4"]');
    seen.push(await focus());
    const taken = (init) =>
      page.evaluate((init) => {
        const event = new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
        document.body.dispatchEvent(event);
        return event.defaultPrevented;
      }, init);
    const zoom = await taken({ code: "Minus", ctrlKey: true });
    const reload = await taken({ code: "KeyW", metaKey: true });
    const walk = await taken({ code: "KeyW", ctrlKey: true });
    await context.close();
    if (seen.join() !== "1x1,2x2,BODY,BODY" || zoom || reload || !walk)
      throw new Error(JSON.stringify({ seen, zoom, reload, walk }));
    return { seen };
  },

  /** The controls of the wall are inside a small window, or its bar scrolls to them. */
  async wallBar() {
    const found = [];
    for (const lang of ["en", "de"])
      for (const [width, height] of [
        [160, 400],
        [320, 256],
        [320, 700],
        [390, 700],
        [512, 700],
        [640, 480],
        [1024, 700],
      ]) {
        const context = await fresh({ viewport: { width, height } });
        const page = await context.newPage();
        await page.goto(pageUrl("index.html", lang));
        await wait("start screen", () =>
          page.evaluate(() => !document.getElementById("start").hidden),
        );
        const cut = await page.evaluate(() => {
          document.getElementById("start").hidden = true;
          const bar = document.getElementById("bar");
          return [...bar.querySelectorAll("button:not([hidden]), a, input")]
            .filter((control) => {
              control.scrollIntoView({ block: "nearest", inline: "nearest" });
              const { left, right, top, bottom } = control.getBoundingClientRect();
              return left < 0 || right > innerWidth || top < 0 || bottom > innerHeight + 1;
            })
            .map((control) => control.id);
        });
        const picture = await page.evaluate(() => document.getElementById("stage").clientHeight);
        if (cut.length || picture < height * 0.45)
          found.push({ lang, width, height, cut, picture });
        await page.screenshot({ path: `${shots}/wall-bar-${width}x${height}-${lang}.png` });
        await context.close();
      }
    if (found.length) throw new Error(JSON.stringify(found));
    return { cut: found };
  },

  /** Every page leads to itself in the other language, and keeps the rest of its address. */
  async otherLanguage() {
    const result = {};
    for (const [name, query] of [
      ["index.html", { machines: "12" }],
      ["widgets.html", { grid: "20x20" }],
      ["licenses.html", {}],
    ]) {
      const context = await fresh();
      const page = await context.newPage();
      await page.goto(pageUrl(name, "en", query));
      const seen = [];
      for (const text of ["Deutsch", "English"]) {
        await wait(`${name}: ${text}`, () =>
          page.evaluate((text) => document.getElementById("language").textContent === text, text),
        );
        await Promise.all([page.waitForNavigation(), page.click("#language")]);
        seen.push(await page.evaluate(() => document.documentElement.lang + location.search));
      }
      await context.close();
      const rest = new URLSearchParams(query).toString();
      const expected = [`de?${rest}${rest && "&"}lang=de`, `en${rest && "?"}${rest}`];
      if (seen.join() !== expected.join()) throw new Error(`${name}: ${seen}`);
      result[name] = seen;
    }
    return result;
  },

  /** Doom quits on the wall: the page says so and offers to start over, not an error. */
  async wallQuit() {
    const context = await fresh();
    const page = await context.newPage();
    await page.goto(pageUrl("index.html"));
    await page.click("#start-play");
    await wait("first picture", () => page.evaluate(() => window.wallStats?.doomFps > 0), 240000);
    for (const key of ["Escape", "ArrowUp", "Enter", "KeyY"]) {
      await page.keyboard.press(key);
      await sleep(400);
    }
    const shown = await wait(
      "ended",
      () =>
        page.evaluate(() =>
          document.getElementById("stopped").hidden
            ? ""
            : document.getElementById("message").textContent,
        ),
      60000,
    );
    const button = await page.evaluate(() => document.getElementById("stopped").textContent);
    await context.close();
    if (shown !== "Doom has ended." || button !== "Start again")
      throw new Error(`wall ${JSON.stringify({ shown, button })}`);
    return { shown, button };
  },

  /** The labels of the terminals and the singular for one terminal follow the language. */
  async germanLabels() {
    const result = {};
    for (const lang of ["en", "de"]) {
      const context = await fresh();
      const page = await context.newPage();
      await page.goto(pageUrl("widgets.html", lang, { grid: "1x1" }));
      await page.click("#start-play");
      const stats = await wait(
        "stats",
        () =>
          page.evaluate(() =>
            /frames per second|Bildern pro/.test(document.getElementById("stats").textContent)
              ? document.getElementById("stats").textContent
              : "",
          ),
        120000,
      );
      result[lang] = {
        stats: stats.split(",")[0],
        labels: await page.evaluate(() =>
          [...document.querySelectorAll("textarea")].map((t) => t.getAttribute("aria-label")),
        ),
        layout: await page.evaluate(() =>
          document.querySelector("#layouts button").getAttribute("aria-label"),
        ),
      };
      await context.close();
    }
    const expected = {
      en: { stats: "1 terminal", labels: ["Terminal input"], layout: "1 terminal" },
      de: { stats: "1 Terminal", labels: ["Terminal-Eingabe"], layout: "1 Terminal" },
    };
    for (const lang of ["en", "de"]) {
      if (
        result[lang].stats !== expected[lang].stats ||
        result[lang].layout !== expected[lang].layout ||
        result[lang].labels.some((l) => l !== expected[lang].labels[0])
      )
        throw new Error(`${lang} ${JSON.stringify(result[lang])}`);
    }
    return result;
  },

  /** An address that is not a layout gives the default: 8x8, 64 terminals. */
  async gridAddress() {
    const context = await fresh();
    const page = await context.newPage();
    await page.goto(pageUrl("widgets.html", "en", { grid: "2x5" }));
    await page.click("#start-play");
    await wait("panes", () => page.evaluate(() => (window.doomStats?.panes ?? 0) > 0), 120000);
    const panes = await page.evaluate(() => document.querySelectorAll(".pane").length);
    await context.close();
    if (panes !== 64) throw new Error(`grid=2x5 gives ${panes} terminals`);
    return { panes };
  },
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
