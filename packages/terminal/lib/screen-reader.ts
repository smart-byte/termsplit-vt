/** Minimum time between two refreshes of the screen-reader mirror. */
export const SCREEN_READER_SYNC_INTERVAL_MS = 100;
/** Changed rows above this count are not read out; the user navigates the list instead. */
export const SCREEN_READER_MAX_ANNOUNCED_ROWS = 20;
export const SCREEN_READER_TOO_MUCH_OUTPUT =
  "Too much output to announce, navigate to rows manually to read.";

const VISUALLY_HIDDEN_STYLE = [
  "position:absolute",
  "width:1px",
  "height:1px",
  "margin:-1px",
  "padding:0",
  "border:0",
  "overflow:hidden",
  "clip:rect(0 0 0 0)",
  "clip-path:inset(50%)",
  "white-space:nowrap",
].join(";");

/**
 * Indexes of the rows of `next` that differ from `previous` once the screen is
 * shifted up by the best number of rows. Scrolling moves every row up by the same
 * count, so the shift with the fewest differing rows wins; ties keep the smallest
 * shift. The shift is at least `growth`, the number of rows that scrolled in since
 * the last comparison: a row that repeats the text above it would otherwise look
 * unchanged. Shifts beyond the announcement limit are not tried: such a change is
 * reported as too much output anyway.
 */
function changedRows(
  previous: readonly string[],
  next: readonly string[],
  growth: number,
): number[] {
  const all = next.map((_, index) => index);
  if (growth >= next.length) return all;
  const maxShift = Math.min(next.length - 1, SCREEN_READER_MAX_ANNOUNCED_ROWS);
  let best = all;
  for (let shift = growth; shift <= maxShift; shift++) {
    const changed: number[] = [];
    for (let index = 0; index < next.length; index++) {
      if (next[index] !== previous[index + shift]) changed.push(index);
    }
    if (changed.length < best.length) best = changed;
  }
  return best;
}

/**
 * Text copy of the visible rows for assistive technology. The rows form a list,
 * and changed rows are announced through a polite live region. Callers invoke
 * `requestSync()` on every render; the mirror reads the screen at most once per
 * `SCREEN_READER_SYNC_INTERVAL_MS` and arms a timer only while a refresh is due.
 */
export class ScreenReaderMirror {
  private readonly list: HTMLElement;
  private readonly live: HTMLElement;
  private rowTexts: string[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastSync = Number.NEGATIVE_INFINITY;
  private lastTopRow = 0;
  private disposed = false;

  /**
   * @param doc Owner document of `parent`.
   * @param parent Element that receives the list and the live region.
   * @param readRows Returns the text of the visible rows, top to bottom.
   * @param readTopRow Returns the number of the row at the top of the view. It grows by one for
   *   each row that scrolls out of the screen, also when the history is full, and stays 0 on the
   *   alternate screen.
   */
  constructor(
    doc: Document,
    parent: HTMLElement,
    private readonly readRows: () => string[],
    private readonly readTopRow: () => number,
  ) {
    this.list = doc.createElement("div");
    this.list.setAttribute("role", "list");
    this.list.setAttribute("aria-label", "Terminal screen");
    this.list.style.cssText = VISUALLY_HIDDEN_STYLE;

    this.live = doc.createElement("div");
    this.live.setAttribute("aria-live", "polite");
    this.live.setAttribute("aria-atomic", "false");
    this.live.style.cssText = VISUALLY_HIDDEN_STYLE;

    parent.append(this.list, this.live);
    this.sync();
  }

  /** Refreshes the mirror now if the last refresh is old enough, otherwise at the next interval. */
  requestSync(): void {
    if (this.disposed || this.timer !== null) return;
    const wait = this.lastSync + SCREEN_READER_SYNC_INTERVAL_MS - performance.now();
    if (wait <= 0) {
      this.sync();
    } else {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.sync();
      }, wait);
    }
  }

  /** Removes the nodes and cancels a pending refresh. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.list.remove();
    this.live.remove();
  }

  private sync(): void {
    this.lastSync = performance.now();
    const rows = this.readRows();
    const topRow = this.readTopRow();
    const growth = topRow - this.lastTopRow;
    this.lastTopRow = topRow;
    const doc = this.list.ownerDocument;

    while (this.list.childElementCount > rows.length) this.list.lastElementChild?.remove();
    while (this.list.childElementCount < rows.length) {
      const item = doc.createElement("div");
      item.setAttribute("role", "listitem");
      this.list.append(item);
    }

    rows.forEach((text, index) => {
      const item = this.list.children[index]!;
      if (item.textContent !== text) item.textContent = text;
    });
    const changed = changedRows(this.rowTexts, rows, Math.max(0, growth))
      .map((index) => rows[index]!)
      .filter((text) => text.length > 0);
    this.rowTexts = rows;

    if (changed.length > SCREEN_READER_MAX_ANNOUNCED_ROWS) {
      this.live.textContent = SCREEN_READER_TOO_MUCH_OUTPUT;
    } else if (changed.length > 0) {
      this.live.textContent = changed.join("\n");
    }
  }
}
