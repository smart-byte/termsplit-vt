/** The WASM example is meant to be copied: a PTY that talks at once must get its answers. */

import { expect, test } from "vitest";
import { mountWasmTerminal } from "../examples/wasm-backend";

test("the wasm example answers output that arrives while it subscribes", async () => {
  const container = document.body.appendChild(document.createElement("div"));
  const written: string[] = [];
  const handle = await mountWasmTerminal(container, {
    onData(callback) {
      callback(new TextEncoder().encode("\x1b[5n"));
      return () => {};
    },
    write: (data) => written.push(data),
  });
  expect(written).toEqual(["\x1b[0n"]);
  handle.dispose();
  container.remove();
});
