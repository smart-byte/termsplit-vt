import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Terminal } from "../lib/terminal";
import { FrameStateSource } from "../lib/sources/frame-source";
import type { FrameRow, FrameUpdate } from "../lib/types/frame";

const clickedUrl = "https://clicked.example";
const replacementUrl = "https://replacement.example";

function row(text: string): FrameRow {
  return {
    wrapped: false,
    cells: Array.from(text, (char) => ({
      codepoint: char.codePointAt(0)!,
      fg: "Default",
      bg: "Default",
      flags: 0,
      width: 1,
      hyperlink_id: 0,
      grapheme_idx: 0,
    })),
  };
}

// Let real provider promises and the DOM event handler finish before asserting
// that no external navigation happened.
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("terminal link activation gestures", () => {
  let host: HTMLElement;
  let terminal: Terminal;
  let state: FrameStateSource;
  let activate: ReturnType<typeof vi.fn>;
  let sequence: number;

  function frame(payload: FrameUpdate["payload"]): FrameUpdate {
    return {
      sequence: ++sequence,
      payload,
      cursor: { x: 0, y: 0, visible: true, blinking: false, shape: "Block" },
      modes: 0,
      hyperlinks: [],
      scrollback_total: 10,
    };
  }

  function mouse(type: string, col = 1, viewportRow = 0, init: MouseEventInit = {}) {
    const event = new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: 20 + (col + 0.5) * terminal.renderer!.charWidth,
      clientY: 40 + (viewportRow + 0.5) * terminal.renderer!.charHeight,
      ...init,
    });
    terminal.renderer!.getCanvas().dispatchEvent(event);
    return event;
  }

  function click(col = 1, viewportRow = 0, init: MouseEventInit = { metaKey: true }) {
    mouse("mousedown", col, viewportRow, init);
    mouse("mouseup", col, viewportRow, init);
    mouse("click", col, viewportRow, init);
  }

  // File-path detection is asynchronous and shares each row scan with
  // URL providers. Hold only that external work; keep the real detector/opener.
  async function pendingClick() {
    let release: (() => void) | undefined;
    let delayed = false;
    terminal.registerLinkProvider({
      provideLinks(_y, callback) {
        if (delayed) callback(undefined);
        else {
          delayed = true;
          release = () => callback(undefined);
        }
      },
    });
    click();
    await settle();
    expect(release).toBeTypeOf("function");
    expect(activate).not.toHaveBeenCalled();
    return release!;
  }

  beforeEach(() => {
    sequence = 0;
    host = document.createElement("div");
    document.body.appendChild(host);
    state = new FrameStateSource(40, 3);
    activate = vi.fn();
    terminal = new Terminal({ state, cols: 40, rows: 3, urlLinks: { activateHandler: activate } });
    terminal.open(host);
    state.onFrame(frame({ Full: [row(clickedUrl), row("ordinary output"), row("")] }));
    const canvas = terminal.renderer!.getCanvas();
    vi.spyOn(canvas, "getBoundingClientRect").mockImplementation(
      () =>
        new DOMRect(20, 40, 40 * terminal.renderer!.charWidth, 3 * terminal.renderer!.charHeight),
    );
  });

  afterEach(() => {
    terminal.dispose();
    host.remove();
  });

  test.each([
    "another click",
    "window blur",
    "mouse leave",
    "scroll",
    "row replacement",
    "reattach",
  ])(
    "cancels a delayed link open after %s and permits a fresh deliberate click",
    async (interruption) => {
      const release = await pendingClick();
      if (interruption === "another click") click(1, 1, {});
      if (interruption === "window blur") window.dispatchEvent(new Event("blur"));
      if (interruption === "mouse leave")
        terminal.element!.dispatchEvent(new MouseEvent("mouseleave"));
      if (interruption === "scroll") terminal.scrollToLine(terminal.getScrollbackLength() - 1);
      if (interruption === "row replacement") {
        state.onFrame(frame({ Incremental: [{ y: 0, ...row(replacementUrl) }] }));
      }
      if (interruption === "reattach") {
        const nextHost = document.createElement("div");
        host.appendChild(nextHost);
        terminal.reattach(nextHost);
      }
      release();
      await settle();
      expect(activate).not.toHaveBeenCalled();

      terminal.scrollToBottom();
      click();
      await settle();
      expect(activate).toHaveBeenCalledOnce();
      expect(activate.mock.calls[0][0]).toBe(
        interruption === "row replacement" ? replacementUrl : clickedUrl,
      );
    },
  );

  test("keeps a deliberate delayed click valid when only another row repaints", async () => {
    const release = await pendingClick();
    state.onFrame(frame({ Incremental: [{ y: 1, ...row("updated output") }] }));
    release();
    await settle();
    expect(activate).toHaveBeenCalledOnce();
    expect(activate.mock.calls[0][0]).toBe(clickedUrl);
  });

  test.each(["plain click", "drag onto link", "modifier added on release", "orphan click"])(
    "does not open a URL on %s",
    async (gesture) => {
      if (gesture === "plain click") click(1, 0, {});
      else {
        if (gesture === "drag onto link") mouse("mousedown", 1, 1, { metaKey: true });
        if (gesture === "modifier added on release") mouse("mousedown", 1, 0);
        mouse("mouseup", 1, 0, { metaKey: true });
        mouse("click", 1, 0, { metaKey: true });
      }
      await settle();
      expect(activate).not.toHaveBeenCalled();
    },
  );

  test("a click in the space below a scrolled viewport cannot open an off-screen link", async () => {
    terminal.scrollToLine(terminal.getScrollbackLength() - 3);
    // The first live row is now just below the viewport; its URL is invisible.
    click(1, 3);
    await settle();
    expect(activate).not.toHaveBeenCalled();
  });
});
