import { TerminalSearch } from "../search";
import type { ITerminalAddon, ITerminalApi, ITerminalCore } from "../interfaces";
import type { Terminal } from "../terminal";

/**
 * Default addon: in-terminal search. Owns a TerminalSearch engine and wires it
 * to the terminal's buffer, scrollback, and renderer highlight decoration.
 */
export class SearchAddon implements ITerminalAddon {
  private engine?: TerminalSearch;
  private frameDisposable?: { dispose(): void };

  /** Called by `loadAddon`: creates the search engine for the terminal. */
  activate(terminal: ITerminalCore): void {
    const api = terminal as ITerminalApi;
    this.engine = new TerminalSearch({
      getBuffer: () => api.buffer.active,
      getDimensions: () => api.state!.getDimensions(),
      getScrollbackLength: () => api.getScrollbackLength(),
      // Frames move the matches below.
      getFirstRow: () => (terminal as Terminal).wasmTerm?.getFirstRow() ?? 0,
      isAlternateScreen: () => api.state?.isAlternateScreen() ?? false,
      // Producer scrollback is lazy: peek reads resident pages only (no fetch storm
      // during a scan); explicit submit prefetches the newest bounded window.
      peekScrollbackLine: (offset) => api.state?.peekScrollbackLine(offset) ?? null,
      isScrollbackRowWrapped: (offset) => api.state?.isScrollbackRowWrapped(offset) ?? false,
      prefetchScrollback: () => api.state?.prefetchScrollback() ?? Promise.resolve(),
      getGraphemeString: (row, col) => api.state?.getGraphemeString(row, col) ?? "",
      getScrollbackGraphemeString: (offset, col) =>
        api.state?.getScrollbackGraphemeString(offset, col) ?? "",
      setHighlights: (matches, activeIndex) =>
        api.decorations?.setSearchHighlights(matches, activeIndex),
      revealRow: (absoluteRow: number) => {
        // The alternate screen has no scrollback: its view stays at the bottom.
        const top = api.state?.isAlternateScreen() ? api.getScrollbackLength() : absoluteRow;
        api.scrollToLine(top);
      },
    });

    // Producer search highlights are stored in the same ring-relative absolute
    // coordinates as scrollback pages. Rebase them when a capped ring evicts;
    // discard them when reflow/reset changes the coordinate epoch.
    let identity = api.state?.getScrollbackIdentity?.() ?? null;
    this.frameDisposable = api.state?.onFrameApplied?.(() => {
      const next = api.state?.getScrollbackIdentity?.() ?? null;
      if (identity && next) {
        if (next.epoch !== identity.epoch || next.origin < identity.origin) {
          this.engine?.clearDecorations();
        } else if (next.origin > identity.origin) {
          this.engine?.advanceBufferOrigin(next.origin - identity.origin);
        }
      }
      identity = next;
    });
  }

  /** The search engine. Throws if accessed before activate(). */
  get search(): TerminalSearch {
    if (!this.engine) throw new Error("SearchAddon not activated");
    return this.engine;
  }

  /** Moves the matches with their text after output. */
  followRows(): void {
    this.engine?.followRows();
  }

  /** Releases the frame subscription. */
  dispose(): void {
    this.frameDisposable?.dispose();
    this.frameDisposable = undefined;
    this.engine?.dispose();
    this.engine = undefined;
  }
}
