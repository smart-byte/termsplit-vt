/**
 * The WebSocket example is meant to be copied. Disposing it while its socket is open must not
 * leave a listener that writes to the disposed terminal when the socket reports its close.
 */

import { afterEach, describe, expect, test, vi } from "vitest";
import { mountWebSocketTerminal } from "../examples/websocket-pty/client";

class FakeWebSocket extends EventTarget {
  static OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = FakeWebSocket.OPEN;
  binaryType = "blob";

  constructor(readonly url: string) {
    super();
    FakeWebSocket.instances.push(this);
  }

  send(): void {}

  close(): void {
    this.readyState = 3;
  }
}

describe("websocket-pty example", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    FakeWebSocket.instances = [];
  });

  test("dispose removes the socket listeners before the terminal is disposed", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const container = document.createElement("div");
    document.body.appendChild(container);

    const handle = await mountWebSocketTerminal(container, "ws://127.0.0.1:1/pty");
    const socket = FakeWebSocket.instances[0]!;
    handle.dispose();

    expect(() => socket.dispatchEvent(new Event("close"))).not.toThrow();
    container.remove();
  });
});
