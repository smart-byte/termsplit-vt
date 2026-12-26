/**
 * Bit-layout conformance: `docs/bit-layout.json` fixes the bit positions of `CellFlags` and `ModeBits`.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { ModeBits } from "../lib/sources/frame-source";
import { CellFlags } from "../lib/types";

const standaloneSpecPath = resolve(import.meta.dirname, "../docs/bit-layout.json");
const spec = JSON.parse(readFileSync(standaloneSpecPath, "utf8")) as {
  cellFlags: Record<string, number>;
  modeBits: Record<string, number>;
};

/**
 * Reduce a TS enum/const object to a plain name -> value record. Numeric enums
 * carry a reverse value -> name mapping too; keep only the forward (numeric)
 * entries so the comparison is name -> bit.
 */
function bitRecord(obj: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [name, value] of Object.entries(obj)) {
    if (typeof value === "number") out[name] = value;
  }
  return out;
}

describe("bit-layout conformance (TS mirrors the wire spec)", () => {
  test("CellFlags matches docs/bit-layout.json", () => {
    expect(bitRecord(CellFlags as unknown as Record<string, unknown>)).toEqual(spec.cellFlags);
  });

  test("ModeBits matches docs/bit-layout.json", () => {
    expect(bitRecord(ModeBits)).toEqual(spec.modeBits);
  });
});
