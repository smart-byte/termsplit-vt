import { describe, expect, test, vi } from "vitest";
import type { ILink } from "../types";
import { OSC8LinkProvider } from "./osc8-link-provider";

function fixture(initialUri: string) {
  let uri = initialUri;
  const terminal = {
    buffer: {
      active: {
        length: 1,
        getLine: (y: number) =>
          y === 0 ? { length: 1, getCell: () => ({ getHyperlinkId: () => 7 }) } : undefined,
      },
    },
    state: {
      getHyperlinkUri: () => uri,
      getHyperlinkUriById: () => uri,
    },
  };
  return { terminal, setUri: (next: string) => (uri = next) };
}

function linksFrom(provider: OSC8LinkProvider): ILink[] | undefined {
  let links: ILink[] | undefined;
  provider.provideLinks(0, (value) => {
    links = value;
  });
  return links;
}

test("a link that fills the whole scrollback is looked for in a bounded number of rows", () => {
  const { terminal } = fixture("https://example.test");
  const getLine = vi.fn(() => ({ length: 2, getCell: () => ({ getHyperlinkId: () => 7 }) }));
  terminal.buffer.active = { length: 100_000, getLine };
  let range: ILink["range"] | undefined;
  new OSC8LinkProvider(terminal).provideLinks(50_000, (links) => {
    range = links?.[0].range;
  });
  expect(range).toEqual({ start: { x: 0, y: 49_936 }, end: { x: 1, y: 50_064 } });
  expect(getLine.mock.calls.length).toBeLessThan(200);
});

describe("OSC8LinkProvider activation policy", () => {
  test("has no implicit navigation side effect without a host handler", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const blocked = vi.fn();
    const { terminal } = fixture("https://example.test");
    const provider = new OSC8LinkProvider(terminal, { onActivationBlocked: blocked });

    linksFrom(provider)![0].activate(new MouseEvent("click", { ctrlKey: true }));

    expect(open).not.toHaveBeenCalled();
    expect(blocked).toHaveBeenCalledWith({ provider: "osc8", reason: "missing-handler" });
    open.mockRestore();
    warning.mockRestore();
  });

  test("blocks a non-allowlisted URI instead of opening it", () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const activate = vi.fn();
    const blocked = vi.fn();
    const { terminal } = fixture("javascript:alert(1)");
    const provider = new OSC8LinkProvider(terminal, {
      activateHandler: activate,
      onActivationBlocked: blocked,
    });

    linksFrom(provider)![0].activate(new MouseEvent("click", { ctrlKey: true }));

    expect(activate).not.toHaveBeenCalled();
    expect(blocked).toHaveBeenCalledWith({ provider: "osc8", reason: "scheme-not-allowed" });
    expect(warning).toHaveBeenCalledOnce();
    warning.mockRestore();
  });

  test("re-resolves the URI at activation time", () => {
    const activate = vi.fn();
    const { terminal, setUri } = fixture("https://old.example");
    const provider = new OSC8LinkProvider(terminal, { activateHandler: activate });
    const link = linksFrom(provider)![0];
    setUri("https://new.example");

    link.activate(new MouseEvent("click", { metaKey: true }));

    expect(activate).toHaveBeenCalledWith("https://new.example", expect.any(MouseEvent));
  });
});
