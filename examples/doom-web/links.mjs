#!/usr/bin/env node
// Opens every link of the built pages and checks that each one answers with its file. The pages
// are served from the build folder, as `vite preview` serves it. The page with the game is only
// requested, not opened: opening it starts the game.
//   node links.mjs [--port 4496]
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { preview } from "vite";

const argv = process.argv.slice(2);
const port = Number(argv[argv.indexOf("--port") + 1] || 4496);
const work =
  process.env.DOOM_WEB_WORK ?? fileURLToPath(new URL("../../target/doom-web", import.meta.url));
const dist = `${work}/dist`;
const pages = ["index.html", "widgets.html", "licenses.html"];
const base = `http://127.0.0.1:${port}/`;

let failures = 0;
const fail = (text) => {
  failures++;
  console.log("FAIL", text);
};

const server = await preview({
  root: fileURLToPath(new URL(".", import.meta.url)),
  preview: { host: "127.0.0.1", port, strictPort: true },
});
const browser = await chromium.launch({ channel: "chrome" });
try {
  const links = new Map();
  for (const page of pages) {
    const html = await (await fetch(base + page)).text();
    for (const [, href] of html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)) {
      const target = new URL(href, base + page);
      if (target.origin !== base.slice(0, -1)) continue;
      const path = target.pathname.replace(/^\//, "");
      links.set(target.href, { from: page, path, search: target.search });
    }
  }
  // The licenses file names the archives: each one has to be in the build as well.
  const licenses = readFileSync(`${dist}/LICENSES.md`, "utf8");
  for (const [, archive] of licenses.matchAll(/`([\w.-]+\.tar\.(?:gz|xz))`/g)) {
    links.set(base + archive, { from: "LICENSES.md", path: archive, search: "" });
  }

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  for (const [href, { from, path, search }] of links) {
    let file;
    try {
      file = statSync(`${dist}/${path}`);
    } catch {
      fail(`${from} links to ${path}, which is not in the build`);
      continue;
    }
    // The preview compresses text on the fly unless asked not to; the file is compared as it is.
    const response = await fetch(href, { headers: { "accept-encoding": "identity" } });
    const body = Buffer.from(await response.arrayBuffer());
    if (response.status !== 200) fail(`${href} answers ${response.status}`);
    else if (response.headers.get("content-encoding"))
      fail(
        `${href} is sent with Content-Encoding ${response.headers.get("content-encoding")}, so a browser unpacks it`,
      );
    else if (body.length !== file.size)
      fail(`${href} sends ${body.length} bytes, the build has ${file.size}`);
    else console.log("ok  ", from, "->", path + search, `(${body.length} bytes)`);
    if (response.status !== 200 || !path.endsWith(".html") || path === "widgets.html") continue;
    const page = await context.newPage();
    try {
      await page.goto(href + search, { waitUntil: "load" });
      if (path === "licenses.html") {
        await page.waitForFunction(() =>
          document.querySelector("#licenses")?.textContent.includes("doomgeneric"),
        );
      } else {
        await page.waitForSelector("#start-title", { state: "visible" });
        const hidden = await page.locator("#start-licenses a").isVisible();
        if (!hidden) fail("the licenses link is not visible on the start screen");
      }
      console.log("ok   opened", href + search);
    } catch (error) {
      fail(`${href} does not open: ${String(error).split("\n")[0]}`);
    } finally {
      await page.close();
    }
  }
  await context.close();
} finally {
  await browser.close();
  await server.close();
}
console.log(failures ? `${failures} failed` : "all links answer");
process.exitCode = failures ? 1 : 0;
