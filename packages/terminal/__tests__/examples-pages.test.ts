/**
 * Every example page in examples/ is a Vite page that a reader can start, and
 * the examples README says how.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const examplesRoot = join(packageRoot, "examples");

const pages = readdirSync(examplesRoot, { withFileTypes: true })
  .filter(
    (entry) => entry.isDirectory() && existsSync(join(examplesRoot, entry.name, "index.html")),
  )
  .map((entry) => entry.name);

describe("example pages", () => {
  test("there are example pages to check", () => {
    expect(pages.length).toBeGreaterThan(0);
  });

  test.each(pages)("%s has an icon link, so no favicon request fails", (name) => {
    const html = readFileSync(join(examplesRoot, name, "index.html"), "utf8");
    expect(html).toMatch(/<link rel="icon"/);
  });

  test.each(pages)("%s is listed in the examples README", (name) => {
    const readme = readFileSync(join(examplesRoot, "README.md"), "utf8");
    expect(readme).toContain(`[\`${name}/\`](./${name}/)`);
  });

  test("the examples README shows how to start a page", () => {
    const readme = readFileSync(join(examplesRoot, "README.md"), "utf8");
    expect(readme).toContain("npx vite node_modules/@termsplit/terminal/examples/");
  });
});
