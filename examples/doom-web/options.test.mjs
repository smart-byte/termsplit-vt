// Numbers in the address of the pages: whole numbers within a range, the default for anything that
// is not a number.
import assert from "node:assert/strict";
import { test } from "node:test";
import { load } from "./load.mjs";

const { LAYOUTS, wholeParam, gridParam, machinesParam, megabytesParam } =
  await load("./src/options.ts");

test("a number is taken as a whole number within its range", () => {
  assert.equal(wholeParam("12", 1, 32, 10), 12);
  assert.equal(wholeParam(" 7 ", 1, 32, 10), 7);
  assert.equal(wholeParam("2.9", 1, 32, 10), 2);
  assert.equal(wholeParam("0", 1, 32, 10), 1);
  assert.equal(wholeParam("-5", 1, 32, 10), 1);
  assert.equal(wholeParam("1000", 1, 32, 10), 32);
  assert.equal(wholeParam("1e9", 1, 4096, 288), 4096);
});

test("anything that is not a number gives the default", () => {
  for (const value of [null, "", "  ", "abc", "NaN", "Infinity", "12px", "0x10"])
    assert.equal(wholeParam(value, 1, 32, 10), 10, String(value));
});

test("a grid is one of the layouts of the page, as WxH", () => {
  for (const [x, y] of LAYOUTS)
    assert.deepEqual(gridParam(`${x}x${y}`, [8, 8]), [x, y], `${x}x${y}`);
  assert.deepEqual(gridParam("20x20", [8, 8]), [20, 20]);
});

test("a grid that is not one of the layouts gives the fallback", () => {
  // Divisors of 320 and 100 with at most 1,000 terminals, but not layouts of the page.
  for (const value of ["2x5", "10x5", "20x50", "1x100", "4x25", "320x3"])
    assert.deepEqual(gridParam(value, [8, 8]), [8, 8], value);
  for (const value of [null, "", "x", "1000x1", "320x100", "7x3", "0x0", "-4x2", "20", "20x20x1"])
    assert.deepEqual(gridParam(value, [8, 8]), [8, 8], String(value));
});

test("the machines of the wall are whole numbers from 3 to 32, default 10", () => {
  assert.equal(machinesParam("?machines=2"), 3);
  assert.equal(machinesParam("?machines=5"), 5);
  assert.equal(machinesParam("?machines=40"), 32);
  assert.equal(machinesParam("?machines=x"), 10);
  assert.equal(machinesParam("?"), 10);
});

test("the memory of each machine is what the terminals need with that many machines", () => {
  assert.equal(megabytesParam(null, 10), 288);
  assert.equal(megabytesParam(null, 3), 960);
  assert.equal(megabytesParam(null, 32), 90);
  // A value below the need is raised to it, so that the terminals fit.
  assert.equal(megabytesParam("1", 10), 288);
  assert.equal(megabytesParam("64", 10), 288);
  assert.equal(megabytesParam("400", 10), 400);
  // One machine has at most 1,024 MB.
  assert.equal(megabytesParam("4096", 10), 1024);
  assert.equal(megabytesParam("abc", 10), 288);
});
