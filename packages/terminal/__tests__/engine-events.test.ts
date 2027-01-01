/** What a program tells the page through the engine: messages, progress, its directory and the clipboard. */

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type {
  IClipboardProvider,
  IKittyNotificationSupport,
  ITerminalOptions,
} from "../lib/interfaces";
import type { Terminal } from "../lib/terminal";
import { createIsolatedTerminal } from "../lib/test-helpers";

let container: HTMLElement;
let term: Terminal;
let sent: string[];

async function open(clipboardProvider?: IClipboardProvider, options?: ITerminalOptions) {
  term = await createIsolatedTerminal({ cols: 20, rows: 4, clipboardProvider, ...options });
  term.open(container);
  sent = [];
  term.onData((data) => sent.push(data));
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
});

afterEach(() => {
  term.dispose();
  container.remove();
});

const question = "\x1b]52;c;?\x07";
const answer = (text: string) => `\x1b]52;c;${btoa(text)}\x07`;

describe("notifications of Kitty", () => {
  async function openWith(kittyNotifications?: IKittyNotificationSupport) {
    await open(undefined, { kittyNotifications });
  }

  test("are ignored without the option, and programs hear what the page can do", async () => {
    await openWith();
    const shown = vi.fn();
    term.onNotification(shown);
    term.write("\x1b]99;;Hi\x1b\\\x1b]99;i=1:p=?;\x1b\\");
    expect(shown).not.toHaveBeenCalled();
    expect(sent).toEqual([]);

    term.options.kittyNotifications = { reportClose: true, expiresAfter: true };
    term.write("\x1b]99;i=1:p=?;\x1b\\");
    expect(sent).toEqual(["\x1b]99;i=1:p=?;p=title,body,close,?:o=always:c=1:w=1\x1b\\"]);
  });

  test("come whole, with all that the program said", async () => {
    await openWith({});
    const shown: unknown[] = [];
    term.onNotification((event) => shown.push(event));
    term.onNotificationClose((id) => shown.push(id));
    const keys = `a=report,-focus:c=1:o=unfocused:u=2:w=0:f=${btoa("make")}:t=${btoa("ci")}:n=${btoa("x")}`;
    term.write(`\x1b]99;i=b1:d=0:${keys};Build\x1b\\\x1b]99;i=b1:d=0:p=body;done\x1b\\`);
    expect(shown).toEqual([]);
    term.write(
      "\x1b]99;i=b1:p=buttons;Open\u2028Later\x1b\\\x1b]99;;Short\x1b\\\x1b]99;i=b1:p=close;\x1b\\",
    );
    expect(shown).toEqual([
      {
        title: "Build",
        body: "done",
        kitty: {
          id: "b1",
          application: "make",
          buttons: ["Open", "Later"],
          kinds: ["ci"],
          icons: ["x"],
          sound: "system",
          occasion: "unfocused",
          urgency: "critical",
          expiresAfter: 0,
          focusOnClick: false,
          reportClick: true,
          reportClose: true,
        },
      },
      {
        title: "Short",
        body: "",
        kitty: {
          id: "",
          application: "",
          buttons: [],
          kinds: [],
          icons: [],
          sound: "system",
          occasion: "always",
          urgency: "normal",
          expiresAfter: null,
          focusOnClick: true,
          reportClick: false,
          reportClose: false,
        },
      },
      "b1",
    ]);
  });

  test("report what became of them", async () => {
    await openWith({});
    term.notificationActivated("b1");
    term.notificationActivated("b1", 2);
    term.notificationClosed("b1");
    term.notificationClosed("b\r1");
    expect(sent).toEqual([
      "\x1b]99;i=b1;\x1b\\",
      "\x1b]99;i=b1;2\x1b\\",
      "\x1b]99;i=b1:p=close;\x1b\\",
    ]);
  });
});

test("sequences that the engine doesn't handle reach their listener up to the limit", async () => {
  await open(undefined, { unknownSequences: 5 });
  const seen: unknown[] = [];
  term.onUnknownSequence((event) => seen.push(event));
  term.write("\x1b]7400;a\x07");
  expect(seen.splice(0)).toEqual([
    { kind: "osc", content: "7400;", truncated: true, terminator: "\x07" },
  ]);
  term.options.unknownSequences = 0;
  term.write("\x1b]7400;a\x07");
  term.options.unknownSequences = 7;
  term.write("\x1b]7400;\u00fc\x07\x1b_hello you\x1b\\\x1b]2;title\x07");
  expect(seen).toEqual([
    { kind: "osc", content: "7400;\u00fc", truncated: false, terminator: "\x07" },
    { kind: "apc", content: "hello y", truncated: true, terminator: "\x1b\\" },
  ]);
  expect(() => (term.options.unknownSequences = -1)).toThrow(RangeError);
});

describe("messages of a program", () => {
  test("notifications, progress and the directory reach their listeners", async () => {
    await open();
    const seen: unknown[] = [];
    term.onNotification((event) => seen.push(event));
    term.onProgress((event) => seen.push(event));
    term.onWorkingDirectoryChange((uri) => seen.push(uri));
    term.write(
      "\x1b]9;done\x07\x1b]777;notify;Build;\u00fcber\x1b\\\x1b]9;4;1;30\x07\x1b]9;4;3\x07",
    );
    term.write("\x1b]7;file://host/home/me\x07");
    expect(seen).toEqual([
      { title: "", body: "done" },
      { title: "Build", body: "\u00fcber" },
      { state: 1, value: 30 },
      { state: 3, value: null },
      "file://host/home/me",
    ]);
  });

  test("a reset ends the progress, and only once", async () => {
    await open();
    const states: number[] = [];
    term.onProgress(({ state }) => states.push(state));
    term.write("\x1bc");
    expect(states).toEqual([]);
    term.write("\x1b]9;4;1;30\x07\x1bc\x1bc");
    expect(states).toEqual([1, 0]);
    term.write("\x1b]9;4;2\x07");
    term.reset();
    expect(states).toEqual([1, 0, 2, 0]);
  });

  test("a listener may dispose the terminal", async () => {
    await open();
    let calls = 0;
    term.onNotification(() => {
      calls++;
      term.dispose();
    });
    term.write("\x1b]9;one\x07\x1b]9;two\x07");
    expect(calls).toBe(1);
  });

  test("a listener may dispose the terminal during a reset", async () => {
    await open();
    term.write("\x1b]9;4;1;30\x07");
    term.onProgress(() => term.dispose());
    term.reset();
    expect(() => term.write("x")).toThrow(/disposed/);
  });
});

describe("clipboard of a program", () => {
  test("nothing happens without a provider", async () => {
    await open();
    term.write(`\x1b]52;c;aGk=\x07${question}`);
    await Promise.resolve();
    expect(sent).toEqual([]);
  });

  test("a provider that only writes answers no question", async () => {
    const writeText = vi.fn<(selection: string, text: string) => void>();
    await open({ writeText });
    term.write(`\x1b]52;c;aGk=\x07\x1b]52;p;w7w=\x07${question}`);
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
    expect(writeText.mock.calls).toEqual([
      ["c", "hi"],
      ["p", "\u00fc"],
    ]);
    expect(sent).toEqual([]);
  });

  test("questions are answered one after the other", async () => {
    const waiting: ((text: string) => void)[] = [];
    await open({ readText: () => new Promise((resolve) => waiting.push(resolve)) });
    term.write(question + question);
    expect(waiting.length).toBe(1);
    waiting[0]("one");
    await vi.waitFor(() => expect(waiting.length).toBe(2));
    waiting[1]("two");
    await vi.waitFor(() => expect(sent.join("")).toBe(answer("one") + answer("two")));
  });

  test("texts are written one after the other, the newest of those that wait", async () => {
    const calls: [string, string][] = [];
    const waiting: (() => void)[] = [];
    await open({
      writeText: (selection, text) => {
        calls.push([selection, text]);
        return new Promise((resolve) => waiting.push(resolve));
      },
    });
    const write = (selection: string, text: string) => `\x1b]52;${selection};${btoa(text)}\x07`;
    term.write(write("c", "1") + write("c", "2") + write("p", "3") + write("c", "4"));
    expect(calls).toEqual([["c", "1"]]);
    waiting[0]();
    await vi.waitFor(() => expect(waiting.length).toBe(2));
    waiting[1]();
    await vi.waitFor(() => expect(waiting.length).toBe(3));
    expect(calls).toEqual([
      ["c", "1"],
      ["c", "4"],
      ["p", "3"],
    ]);
  });

  test("another provider gets nothing of what the last one was asked", async () => {
    const waiting: ((text: string) => void)[] = [];
    await open({ readText: () => new Promise((resolve) => waiting.push(resolve)) });
    term.write(question + question);
    const readText = vi.fn(() => "other");
    term.options.clipboardProvider = { readText };
    waiting[0]("secret");
    await new Promise((done) => setTimeout(done));
    expect(readText).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    term.write(question);
    await vi.waitFor(() => expect(sent.join("")).toBe(answer("other")));
  });

  test("more than 64 questions at once get no answer", async () => {
    await open({ readText: () => "x" });
    term.write(question.repeat(40));
    term.write(question.repeat(40));
    await vi.waitFor(() => expect(sent.join("")).toBe(answer("x").repeat(64)));
  });

  test("an answer has the clipboard and the end of its question", async () => {
    await open({ readText: () => "x" });
    term.write("\x1b]52;0;?\x1b\\");
    await vi.waitFor(() => expect(sent.join("")).toBe("\x1b]52;0;eA==\x1b\\"));
  });

  test("a long text reaches the provider whole, and its error is reported", async () => {
    const text = "0123456789".repeat(1000);
    const writeText = vi.fn(() => Promise.reject(new Error("not allowed")));
    await open({ writeText });
    const errors: unknown[] = [];
    term.onListenerError((error) => errors.push(error));
    expectConsoleError(/clipboard provider failed/);
    term.write(`\x1b]52;c;${btoa(text)}\x07`);
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(writeText).toHaveBeenCalledWith("c", text);
  });

  test("an error refuses and is reported", async () => {
    await open({ readText: () => Promise.reject(new Error("not allowed")) });
    const errors: unknown[] = [];
    term.onListenerError((error) => errors.push(error));
    expectConsoleError(/clipboard provider failed/);
    term.write(question);
    await vi.waitFor(() => expect(sent.join("")).toBe(answer("")));
    expect(errors).toEqual([{ event: "clipboard", error: new Error("not allowed") }]);
  });

  test("a reset drops the questions that wait", async () => {
    let resolve = (_: string) => {};
    await open({ readText: () => new Promise((done) => (resolve = done)) });
    term.write(question);
    term.reset();
    resolve("secret");
    await new Promise((done) => setTimeout(done));
    expect(sent).toEqual([]);
  });

  test("an answer after dispose goes nowhere", async () => {
    let resolve = (_: string) => {};
    await open({ readText: () => new Promise((done) => (resolve = done)) });
    term.write(question);
    term.dispose();
    resolve("secret");
    await new Promise((done) => setTimeout(done));
    expect(sent).toEqual([]);
  });

  test("the provider can change while the terminal is open", async () => {
    await open();
    term.options.clipboardProvider = { readText: () => "now" };
    term.write(question);
    await vi.waitFor(() => expect(sent.join("")).toBe(answer("now")));
    term.options.clipboardProvider = undefined;
    term.write(question);
    await new Promise((done) => setTimeout(done));
    expect(sent.join("")).toBe(answer("now"));
  });

  test("a text that is too long counts as refused", async () => {
    await open({ readText: () => "x".repeat(2 * 1024 * 1024) });
    term.write(question);
    await vi.waitFor(() => expect(sent.join("")).toBe(answer("")));
  });
});

describe("behind a pseudoconsole of Windows", () => {
  const press = (type: string, init: KeyboardEventInit) =>
    term.textarea!.dispatchEvent(
      new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init }),
    );
  const enter = { code: "Enter", key: "Enter", shiftKey: true };

  test("keys are records once the console asks for them", async () => {
    await open(undefined, { windowsPty: true });
    press("keydown", enter);
    expect(sent).toEqual(["\r"]);

    term.write("\x1b[?9001h");
    press("keyup", enter);
    press("keydown", enter);
    press("keyup", enter);
    expect(sent.slice(1)).toEqual([
      "\x1b[13;28;13;0;16;1_",
      "\x1b[13;28;13;1;16;1_",
      "\x1b[13;28;13;0;16;1_",
    ]);

    term.options.windowsPty = false;
    press("keydown", enter);
    expect(sent.at(-1)).toBe("\r");
  });

  test("letters, the space bar and modifier keys are records, too", async () => {
    await open(undefined, { windowsPty: true });
    const a = { code: "KeyA", key: "a" };
    press("keydown", a);
    press("keydown", { code: "ShiftLeft", key: "Shift", shiftKey: true });
    expect(sent).toEqual(["a"]);

    term.write("\x1b[?9001h");
    sent.length = 0;
    press("keydown", a);
    press("keyup", a);
    press("keydown", { code: "ShiftLeft", key: "Shift", shiftKey: true });
    press("keydown", { code: "Space", key: " ", shiftKey: true });
    press("keyup", { code: "Space", key: " ", shiftKey: true });
    press("keyup", { code: "ShiftLeft", key: "Shift" });
    expect(sent).toEqual([
      "\x1b[65;30;97;1;0;1_",
      "\x1b[65;30;97;0;0;1_",
      "\x1b[16;42;0;1;16;1_",
      "\x1b[32;57;32;1;16;1_",
      "\x1b[32;57;32;0;16;1_",
      "\x1b[16;42;0;0;0;1_",
    ]);
  });

  test("text that the keyboard composed stays text", async () => {
    await open(undefined, { windowsPty: true });
    term.write("\x1b[?9001h");
    press("keydown", { code: "KeyQ", key: "@", ctrlKey: true, altKey: true });
    expect(sent).toEqual(["@"]);
  });

  test("a larger size leaves the scrollback where it is", async () => {
    for (const windowsPty of [false, true]) {
      await open(undefined, { windowsPty });
      term.write("1\r\n2\r\n3\r\n4\r\n5\r\n6");
      expect(term.buffer.active.baseY).toBe(2);
      term.resize(20, 6);
      expect(term.buffer.active.baseY).toBe(windowsPty ? 2 : 0);
      if (!windowsPty) term.dispose();
    }
  });
});
