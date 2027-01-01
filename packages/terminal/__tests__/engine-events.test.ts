/** What a program tells the page through the engine: messages, progress, its directory and the clipboard. */

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { IClipboardProvider } from "../lib/interfaces";
import type { Terminal } from "../lib/terminal";
import { createIsolatedTerminal } from "../lib/test-helpers";

let container: HTMLElement;
let term: Terminal;
let sent: string[];

async function open(clipboardProvider?: IClipboardProvider) {
  term = await createIsolatedTerminal({ cols: 20, rows: 4, clipboardProvider });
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
