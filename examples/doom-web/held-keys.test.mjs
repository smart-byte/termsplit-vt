import assert from "node:assert/strict";
import { test } from "node:test";
import { load } from "./load.mjs";

const { doomKey, HeldKeys } = await load("./src/held-keys.ts");

test("a key is pressed once until it is released", () => {
  const held = new HeldKeys();
  assert.equal(held.press(0xad), true);
  assert.equal(held.press(0xad), false);
  assert.equal(held.release(0xad), true);
  assert.equal(held.release(0xad), false);
});

test("releaseAll returns every held key once and forgets them", () => {
  const held = new HeldKeys();
  held.press(0xa3);
  held.press(0xa2);
  assert.deepEqual(held.releaseAll().sort(), [0xa2, 0xa3]);
  assert.deepEqual(held.releaseAll(), []);
  assert.equal(held.release(0xa3), false);
});

/** A keydown on an element of the page that matches the selectors in `on`. */
const down = (code, on = [], held = {}) => ({
  code,
  ctrlKey: false,
  metaKey: false,
  ...held,
  target: { closest: (selector) => (selector.split(", ").some((s) => on.includes(s)) ? {} : null) },
});

test("keys go to Doom unless they are for the page or the browser", () => {
  assert.equal(doomKey(down("ArrowUp")), 0xad);
  assert.equal(doomKey(down("KeyZ")), undefined);
  // Ctrl shoots, so it is held while other keys are pressed. Its zoom keys stay the browser's.
  assert.equal(doomKey(down("KeyW", [], { ctrlKey: true })), 0xad);
  assert.equal(doomKey(down("Digit3", [], { ctrlKey: true })), 0x33);
  assert.equal(doomKey(down("Minus")), 0x2d);
  assert.equal(doomKey(down("Minus", [], { ctrlKey: true })), undefined);
  assert.equal(doomKey(down("Equal", [], { ctrlKey: true })), undefined);
  // Cmd belongs to the browser and the system.
  assert.equal(doomKey(down("KeyW", [], { metaKey: true })), undefined);
});

test("controls keep the keys that work them", () => {
  for (const control of ["button", "a"]) {
    for (const code of ["Enter", "Space", "Tab"])
      assert.equal(doomKey(down(code, [control])), undefined, `${code} on ${control}`);
    assert.equal(doomKey(down("ArrowUp", [control])), 0xad);
  }
  for (const field of ["input", "select"])
    assert.equal(doomKey(down("ArrowUp", [field])), undefined, field);
});
