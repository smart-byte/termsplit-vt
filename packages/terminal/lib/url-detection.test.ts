/**
 * Tests for the UrlRegexProvider to ensure plain text URLs are correctly detected and made
 * clickable.
 */

import { describe, expect, test, vi } from "vitest";
import {
  createBrowserLinkHandler,
  UrlRegexProvider,
  type UrlRegexProviderOptions,
} from "./providers/url-regex-provider";
import type { ILink } from "./types";

function createMockTerminal(lineText: string) {
  const cells = Array.from(lineText).map((char) => ({
    getChars: () => char,
    getWidth: () => 1,
    getCodepoint: () => char.codePointAt(0) || 0,
  }));

  return {
    buffer: {
      active: {
        getLine: (y: number) => {
          if (y !== 0) return undefined;
          return {
            length: cells.length,
            isWrapped: false,
            getCell: (x: number) => cells[x],
            translateToString: () => lineText,
          };
        },
      },
    },
  };
}

function createMockTerminalFromCells(cells: Array<{ chars: string; width: number }>) {
  return {
    buffer: {
      active: {
        getLine: (y: number) => {
          if (y !== 0) return undefined;
          return {
            length: cells.length,
            isWrapped: false,
            getCell: (x: number) => {
              const cell = cells[x];
              if (!cell) return undefined;
              return {
                getChars: () => cell.chars,
                getWidth: () => cell.width,
                getCodepoint: () => cell.chars.codePointAt(0) || 0,
              };
            },
            translateToString: () => cells.map((cell) => cell.chars).join(""),
          };
        },
      },
    },
  };
}

/** Mock terminal whose buffer holds several rows; `isWrapped` marks soft-wrap
 *  continuations of the previous row. */
function createMockTerminalRows(
  rows: Array<{ text: string; isWrapped?: boolean; hyperlinkId?: number }>,
) {
  const lines = rows.map((row) => ({
    length: row.text.length,
    isWrapped: row.isWrapped ?? false,
    getCell: (x: number) => {
      const char = row.text[x];
      if (char === undefined) return undefined;
      return {
        getChars: () => char,
        getWidth: () => 1,
        getCodepoint: () => char.codePointAt(0) || 0,
        getHyperlinkId: () => row.hyperlinkId ?? 0,
      };
    },
    translateToString: () => row.text,
  }));
  return {
    buffer: {
      active: {
        getLine: (y: number) => lines[y],
      },
    },
  };
}

function getLinksForRow(
  rows: Array<{ text: string; isWrapped?: boolean }>,
  y: number,
): Promise<ILink[] | undefined> {
  const terminal = createMockTerminalRows(rows) as any;
  const provider = new UrlRegexProvider(terminal);
  return new Promise((resolve) => provider.provideLinks(y, resolve));
}

function getLinks(lineText: string): Promise<ILink[] | undefined> {
  const terminal = createMockTerminal(lineText) as any;
  const provider = new UrlRegexProvider(terminal);

  return new Promise((resolve) => {
    provider.provideLinks(0, resolve);
  });
}

function getLinksWithOptions(
  lineText: string,
  options?: UrlRegexProviderOptions,
): Promise<ILink[] | undefined> {
  const terminal = createMockTerminal(lineText) as any;
  const provider = new UrlRegexProvider(terminal, options);
  return new Promise((resolve) => provider.provideLinks(0, resolve));
}

function ctrlClick(): MouseEvent {
  return { ctrlKey: true, metaKey: false } as unknown as MouseEvent;
}

describe("URL Detection", () => {
  test("leaves OSC 8 spans authoritative, including a partial overlap on a wrapped row", async () => {
    const terminal = createMockTerminalRows([
      { text: "https://label.example/" },
      { text: "plan", isWrapped: true, hyperlinkId: 1 },
      { text: "https://plain.example" },
    ]) as any;
    const provider = new UrlRegexProvider(terminal);
    for (const y of [0, 1]) {
      const links = await new Promise<ILink[] | undefined>((done) =>
        provider.provideLinks(y, done),
      );
      expect(links).toBeUndefined();
    }
    const plain = await new Promise<ILink[] | undefined>((done) => provider.provideLinks(2, done));
    expect(plain?.map((link) => link.text)).toEqual(["https://plain.example"]);
  });

  test("detects HTTPS URLs", async () => {
    const links = await getLinks("Visit https://github.com for code");
    expect(links).toBeDefined();
    expect(links?.length).toBe(1);
    expect(links?.[0].text).toBe("https://github.com");
    expect(links?.[0].range.start.x).toBe(6);
    // End is inclusive - last character is at index 23 (https://github.com is 19 chars, starts at 6)
    expect(links?.[0].range.end.x).toBe(23);
  });

  test("detects HTTP URLs", async () => {
    const links = await getLinks("Check http://example.com");
    expect(links).toBeDefined();
    expect(links?.length).toBe(1);
    expect(links?.[0].text).toBe("http://example.com");
  });

  test("detects mailto: links", async () => {
    const links = await getLinks("Email: mailto:test@example.com");
    expect(links).toBeDefined();
    expect(links?.length).toBe(1);
    expect(links?.[0].text).toBe("mailto:test@example.com");
  });

  test("detects short addresses, but not a scheme alone", async () => {
    for (const url of ["tel:112", "ftp://a", "news:x", "ssh://ab"]) {
      expect((await getLinks(`see ${url}, please`))?.map((link) => link.text)).toEqual([url]);
    }
    for (const text of [
      "https://.",
      "http://",
      "gemini:///",
      "https://:80",
      "http://?q",
      "tel:.",
    ]) {
      expect(await getLinks(`see ${text}`)).toBeUndefined();
    }
  });

  test("detects ssh:// URLs", async () => {
    const links = await getLinks("Connect via ssh://user@server.com");
    expect(links).toBeDefined();
    expect(links?.length).toBe(1);
    expect(links?.[0].text).toBe("ssh://user@server.com");
  });

  test("detects git:// URLs", async () => {
    const links = await getLinks("Clone git://github.com/repo.git");
    expect(links).toBeDefined();
    expect(links?.length).toBe(1);
    expect(links?.[0].text).toBe("git://github.com/repo.git");
  });

  test("detects ftp:// URLs", async () => {
    const links = await getLinks("Download ftp://files.example.com/file");
    expect(links).toBeDefined();
    expect(links?.length).toBe(1);
    expect(links?.[0].text).toBe("ftp://files.example.com/file");
  });

  test("strips trailing period", async () => {
    const links = await getLinks("Check https://example.com.");
    expect(links).toBeDefined();
    expect(links?.length).toBe(1);
    expect(links?.[0].text).toBe("https://example.com");
    expect(links?.[0].text.endsWith(".")).toBe(false);
  });

  test("strips trailing comma", async () => {
    const links = await getLinks("See https://example.com, or else");
    expect(links).toBeDefined();
    expect(links?.length).toBe(1);
    expect(links?.[0].text).toBe("https://example.com");
  });

  test("strips trailing parenthesis", async () => {
    const links = await getLinks("(see https://example.com)");
    expect(links).toBeDefined();
    expect(links?.length).toBe(1);
    expect(links?.[0].text).toBe("https://example.com");
  });

  test("strips trailing exclamation", async () => {
    const links = await getLinks("Visit https://example.com!");
    expect(links).toBeDefined();
    expect(links?.length).toBe(1);
    expect(links?.[0].text).toBe("https://example.com");
  });

  test("handles multiple URLs on same line", async () => {
    const links = await getLinks("https://a.com and https://b.com");
    expect(links).toBeDefined();
    expect(links?.length).toBe(2);
    expect(links?.[0].text).toBe("https://a.com");
    expect(links?.[1].text).toBe("https://b.com");
  });

  test("returns undefined when no URL present", async () => {
    const links = await getLinks("No URLs here");
    expect(links).toBeUndefined();
  });

  test("handles URLs with query parameters", async () => {
    const links = await getLinks("https://example.com?foo=bar&baz=qux");
    expect(links).toBeDefined();
    expect(links?.length).toBe(1);
    expect(links?.[0].text).toBe("https://example.com?foo=bar&baz=qux");
  });

  test("handles URLs with fragments", async () => {
    const links = await getLinks("https://example.com/page#section");
    expect(links).toBeDefined();
    expect(links?.length).toBe(1);
    expect(links?.[0].text).toBe("https://example.com/page#section");
  });

  test("handles URLs with ports", async () => {
    const links = await getLinks("https://example.com:8080/path");
    expect(links).toBeDefined();
    expect(links?.length).toBe(1);
    expect(links?.[0].text).toBe("https://example.com:8080/path");
  });

  test("maps URL ranges through wide-cell prefixes", async () => {
    const terminal = createMockTerminalFromCells([
      { chars: "中", width: 2 },
      { chars: "", width: 0 },
      ..." https://example.com".split("").map((chars) => ({ chars, width: 1 })),
    ]) as any;
    const provider = new UrlRegexProvider(terminal);
    const links = await new Promise<ILink[] | undefined>((resolve) =>
      provider.provideLinks(0, resolve),
    );

    expect(links?.[0].range.start.x).toBe(3);
  });

  test("does not detect file paths", async () => {
    const links = await getLinks("/home/user/file.txt");
    expect(links).toBeUndefined();
  });

  test("does not detect relative paths", async () => {
    const links = await getLinks("./relative/path");
    expect(links).toBeUndefined();
  });

  test("link has activate function", async () => {
    const links = await getLinks("https://example.com");
    expect(links).toBeDefined();
    expect(links?.length).toBe(1);
    expect(typeof links?.[0].activate).toBe("function");
  });

  test("detects tel: URLs", async () => {
    const links = await getLinks("Call tel:+1234567890");
    expect(links).toBeDefined();
    expect(links?.length).toBe(1);
    expect(links?.[0].text).toBe("tel:+1234567890");
  });

  test("detects magnet: URLs", async () => {
    const links = await getLinks("Download magnet:?xt=urn:btih:abc123");
    expect(links).toBeDefined();
    expect(links?.length).toBe(1);
    expect(links?.[0].text).toContain("magnet:?xt=urn:btih:abc123");
  });
});

describe("URL detection across soft-wrapped rows", () => {
  // git-push style: the PR URL soft-wraps in a narrow pane.
  const wrappedUrl = [
    { text: "Visit https://github.com/o/r/pull/new/feat" },
    { text: "ure-branch to review", isWrapped: true },
  ];

  test("joins wrapped rows when scanning the first row", async () => {
    const links = await getLinksForRow(wrappedUrl, 0);
    expect(links?.length).toBe(1);
    expect(links?.[0].text).toBe("https://github.com/o/r/pull/new/feature-branch");
    expect(links?.[0].range).toEqual({
      start: { x: 6, y: 0 },
      end: { x: 9, y: 1 },
    });
  });

  test("finds the same link when scanning the continuation row", async () => {
    const links = await getLinksForRow(wrappedUrl, 1);
    expect(links?.length).toBe(1);
    expect(links?.[0].text).toBe("https://github.com/o/r/pull/new/feature-branch");
    expect(links?.[0].range).toEqual({
      start: { x: 6, y: 0 },
      end: { x: 9, y: 1 },
    });
  });

  test("spans three rows", async () => {
    const links = await getLinksForRow(
      [
        { text: "remote: https://github.com/us" },
        { text: "er/repo/pull/new/my-", isWrapped: true },
        { text: "branch", isWrapped: true },
      ],
      1,
    );
    expect(links?.length).toBe(1);
    expect(links?.[0].text).toBe("https://github.com/user/repo/pull/new/my-branch");
    expect(links?.[0].range).toEqual({
      start: { x: 8, y: 0 },
      end: { x: 5, y: 2 },
    });
  });

  test("keeps a typed space at the wrap boundary from fusing tokens", async () => {
    const links = await getLinksForRow(
      [{ text: "see https://x.co " }, { text: "is down", isWrapped: true }],
      0,
    );
    expect(links?.length).toBe(1);
    expect(links?.[0].text).toBe("https://x.co");
    expect(links?.[0].range).toEqual({
      start: { x: 4, y: 0 },
      end: { x: 15, y: 0 },
    });
  });

  test("does not report a link for a continuation row it does not touch", async () => {
    const links = await getLinksForRow(
      [
        { text: "https://a.com and then plain text that wraps" },
        { text: "with no url on this row", isWrapped: true },
      ],
      1,
    );
    expect(links).toBeUndefined();
  });
});

describe("URL activation", () => {
  test("invokes activateHandler with the matched uri on ctrl-click", async () => {
    const handler = vi.fn();
    const links = await getLinksWithOptions("see https://example.com here", {
      activateHandler: handler,
    });
    links?.[0].activate(ctrlClick());
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0]).toBe("https://example.com");
  });

  test("blocks a scheme outside the allowlist", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handler = vi.fn();
    const blocked = vi.fn();
    const links = await getLinksWithOptions("call ssh://user@host.example here", {
      activateHandler: handler,
      allowedSchemes: ["http", "https"],
      onActivationBlocked: blocked,
    });
    links?.[0].activate(ctrlClick());
    expect(handler).not.toHaveBeenCalled();
    expect(blocked).toHaveBeenCalledWith({ provider: "url", reason: "scheme-not-allowed" });
    warning.mockRestore();
  });

  test("has no implicit navigation side effect without a host handler", async () => {
    const spy = vi.spyOn(window, "open").mockReturnValue(null);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const blocked = vi.fn();
    const links = await getLinksWithOptions("go https://example.com", {
      onActivationBlocked: blocked,
    });
    links?.[0].activate(ctrlClick());
    expect(spy).not.toHaveBeenCalled();
    expect(blocked).toHaveBeenCalledWith({ provider: "url", reason: "missing-handler" });
    spy.mockRestore();
    warning.mockRestore();
  });

  test("provides an explicit safe browser opener", () => {
    const open = vi.fn();
    const activate = createBrowserLinkHandler({ window: { open } });

    activate("https://example.com", ctrlClick());

    expect(open).toHaveBeenCalledWith("https://example.com", "_blank", "noopener,noreferrer");
  });
});
