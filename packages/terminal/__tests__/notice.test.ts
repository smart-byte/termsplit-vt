/**
 * NOTICE must carry the copyright line and license text of every component that the
 * shipped WebAssembly module contains, and must name the Blood compiler version that
 * built it.
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const notice = readFileSync(join(packageRoot, "NOTICE"), "utf8");
const workspace = readFileSync(join(packageRoot, "../../blood/workspace.blood"), "utf8");
const compiler = /toolchain: "([^"]+)"/.exec(workspace)?.[1];

const copyrightLines = [
  "Copyright (c) 2026 Anomaly",
  "Copyright (c) 2024 Mitchell Hashimoto, Ghostty contributors",
  "Copyright (c) 2019 Daniel Eklöf",
  "Copyright © 1991-2026 Unicode, Inc.",
  "Copyright (c) 2026 Jacob Sandlund",
  "Copyright 1985, 1989, 1998  The Open Group",
  "Copyright 2016 Eric Biggers",
  "Copyright 2024 Google LLC",
  "Copyright (c) Meta Platforms, Inc. and affiliates",
];

describe("NOTICE", () => {
  test.each(copyrightLines)("carries %s", (line) => {
    expect(notice).toContain(line);
  });

  test("names the Blood compiler that builds the module, and no other", () => {
    expect(compiler).toMatch(/^\d+\.\d+\.\d+$/);
    expect(notice).toContain(`Blood compiler ${compiler} `);
    expect(notice).toContain(`tree/v${compiler}`);
    expect(new Set(notice.match(/\b0\.0\.\d+/g))).toEqual(new Set([compiler]));
  });

  test("gives each third-party component its own heading", () => {
    for (const heading of [
      "Blood (MIT)",
      "Ghostty (MIT)",
      "foot (MIT)",
      "Unicode Character Database, Unicode 18.0.0 (Unicode License v3)",
      "uucode 0.2.0 (MIT)",
      "X11 color names (X11 license)",
      "libdeflate (MIT)",
      "Zstandard (BSD)",
    ]) {
      expect(notice).toMatch(new RegExp(`^${heading.replace(/[()]/g, "\\$&")}$`, "m"));
    }
  });
});
