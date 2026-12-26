// The licenses page shows LICENSES.md as HTML that the build makes. Every word of the file must be
// on the page, in the same order, and no Markdown syntax may be left in the text.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { load, loadVirtual } from "./load.mjs";

const { markdownToHtml } = await load("./src/markdown.ts");

const work =
  process.env.DOOM_WEB_WORK ?? fileURLToPath(new URL("../../target/doom-web", import.meta.url));
const listing = `${work}/assets/LICENSES.md`;

const decode = (text) =>
  text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
const words = (text) => text.match(/[\p{L}\p{N}]+/gu) ?? [];

test("the licenses page holds every word of LICENSES.md, in order, as HTML", async (t) => {
  if (!existsSync(listing)) return t.skip(`no ${listing}`);
  const markdown = readFileSync(listing, "utf8");
  const { LICENSES_HTML } = await loadVirtual("licenses-page", "licenses");
  assert.doesNotMatch(LICENSES_HTML, /<script|<style|<iframe/);
  const text = decode(LICENSES_HTML.replace(/<[^>]*>/g, " "));
  // A link shows its text; its address is not a word of the page.
  // A fence shows its code, not the name of its language.
  const shown = words(markdown.replace(/^```.*$/gm, "```").replace(/\]\([^)]*\)/g, "]"));
  assert.deepEqual(words(text), shown);
  // The license texts stand in fences and may hold any character.
  const prose = decode(LICENSES_HTML.replace(/<pre>.*?<\/pre>/gs, " ").replace(/<[^>]*>/g, " "));
  const syntax = prose.match(/.{0,40}[#|`].{0,40}/)?.[0];
  assert.equal(syntax, undefined, "no Markdown syntax is left in the text");
  const links = [...LICENSES_HTML.matchAll(/<a href="([^"]*)"/g)].map((m) => decode(m[1]));
  assert.equal(links.length, [...markdown.matchAll(/\]\(([^)]*)\)/g)].length);
  for (const href of links) assert.match(href, /^(https:\/\/|[A-Za-z0-9._-]+$)/, href);
});

test("a link escapes its address once and keeps only web and relative addresses", () => {
  const html = markdownToHtml(
    '[a](https://example.org/?x=1&y=2) [b](javascript:alert(1)) [c](LICENSES.md) [d](x"y)',
  );
  assert.match(html, /<a href="https:\/\/example\.org\/\?x=1&amp;y=2">a<\/a>/);
  assert.doesNotMatch(html, /&amp;amp;/);
  assert.doesNotMatch(html, /href="javascript:/);
  assert.match(html, />b<\/a>|b/);
  assert.match(html, /<a href="LICENSES\.md">c<\/a>/);
  assert.doesNotMatch(html, /<script/);
});

test("the text of a link may be code, and a link inside code stays text", () => {
  assert.equal(
    markdownToHtml("[`a<b`](https://example.org/a) `[c](https://example.org/d)`"),
    '<p><a href="https://example.org/a"><code>a&lt;b</code></a> ' +
      "<code>[c](https://example.org/d)</code></p>",
  );
});

test("every cell of a table carries the name of its column, for the cards of a phone", () => {
  const html = markdownToHtml("| Name | Licence |\n| --- | --- |\n| zlib | MIT & more |\n");
  assert.match(
    html,
    /<td data-label="Name">zlib<\/td><td data-label="Licence">MIT &amp; more<\/td>/,
  );
});
