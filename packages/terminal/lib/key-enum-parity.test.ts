import { describe, expect, it } from "vitest";

import { Key, KeyAction, Mods } from "./types";

/**
 * Parity guard for the libghostty-compatible input enums.
 *
 * `Key`, `Mods`, and `KeyAction` are serialized as raw integers: they travel over
 * frame producer wires as `key: u32`, `mods: u16`, `action: u32`, and they are passed
 * into the WASM `KeyEncoder`. Their values must stay those of libghostty.
 *
 * Any drift silently mis-encodes keystrokes: a lost `Fn = 146` in JS shifts every key
 * numbered 146 and above off by one.
 */
describe("Key enum parity with the libghostty key codes", () => {
  it("is the contiguous set 0..=175 (no gaps, no duplicates)", () => {
    const values = Object.values(Key)
      .filter((v): v is number => typeof v === "number")
      .sort((a, b) => a - b);
    // libghostty Key is contiguous Unidentified=0 .. Paste=175.
    expect(values).toEqual(Array.from({ length: 176 }, (_, i) => i));
  });

  it("anchors representative keys <= 145", () => {
    // Names are the TS spellings; values are libghostty's (key.rs).
    const anchors: Array<[number, number]> = [
      [Key.UNIDENTIFIED, 0],
      [Key.BACKSLASH, 2],
      [Key.ZERO, 6],
      [Key.A, 20],
      [Key.Z, 45],
      [Key.ENTER, 58],
      [Key.TAB, 64],
      [Key.DELETE, 68],
      [Key.HOME, 71],
      [Key.DOWN, 75],
      [Key.LEFT, 76],
      [Key.RIGHT, 77],
      [Key.UP, 78],
      [Key.KP_0, 80],
      [Key.KP_ENTER, 97],
      [Key.ESCAPE, 120],
      [Key.F1, 121],
      [Key.F25, 145],
    ];
    for (const [actual, expected] of anchors) expect(actual).toBe(expected);
  });

  it("pins the full >= 146 region", () => {
    // Every entry from Fn..Paste, mapped TS-name -> libghostty value (key.rs:526-555).
    const above: Array<[number, number]> = [
      [Key.FN, 146],
      [Key.FN_LOCK, 147],
      [Key.PRINT_SCREEN, 148],
      [Key.SCROLL_LOCK, 149],
      [Key.PAUSE, 150],
      [Key.BROWSER_BACK, 151],
      [Key.BROWSER_FAVORITES, 152],
      [Key.BROWSER_FORWARD, 153],
      [Key.BROWSER_HOME, 154],
      [Key.BROWSER_REFRESH, 155],
      [Key.BROWSER_SEARCH, 156],
      [Key.BROWSER_STOP, 157],
      [Key.EJECT, 158],
      [Key.LAUNCH_APP_1, 159],
      [Key.LAUNCH_APP_2, 160],
      [Key.LAUNCH_MAIL, 161],
      [Key.MEDIA_PLAY_PAUSE, 162],
      [Key.MEDIA_SELECT, 163],
      [Key.MEDIA_STOP, 164],
      [Key.MEDIA_TRACK_NEXT, 165],
      [Key.MEDIA_TRACK_PREVIOUS, 166],
      [Key.POWER, 167],
      [Key.SLEEP, 168],
      [Key.AUDIO_VOLUME_DOWN, 169],
      [Key.AUDIO_VOLUME_MUTE, 170],
      [Key.AUDIO_VOLUME_UP, 171],
      [Key.WAKE_UP, 172],
      [Key.COPY, 173],
      [Key.CUT, 174],
      [Key.PASTE, 175],
    ];
    for (const [actual, expected] of above) expect(actual).toBe(expected);
  });
});

describe("Mods parity with the libghostty modifier bitmask", () => {
  it("matches the ghostty modifier bitmask", () => {
    // bindings.rs:64-69
    expect(Mods.NONE).toBe(0);
    expect(Mods.SHIFT).toBe(1);
    expect(Mods.CTRL).toBe(2);
    expect(Mods.ALT).toBe(4);
    expect(Mods.SUPER).toBe(8);
    expect(Mods.CAPSLOCK).toBe(16);
    expect(Mods.NUMLOCK).toBe(32);
  });
});

describe("KeyAction parity with the libghostty action values", () => {
  it("matches GHOSTTY_KEY_ACTION_* (Release=0, Press=1, Repeat=2)", () => {
    // bindings.rs:1918-1922 / key.rs:562-568
    expect(KeyAction.RELEASE).toBe(0);
    expect(KeyAction.PRESS).toBe(1);
    expect(KeyAction.REPEAT).toBe(2);
  });
});
