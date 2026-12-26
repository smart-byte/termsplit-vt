import type { ILink, ILinkProvider } from "./types";

const DEFAULT_LINK_PROVIDER_TIMEOUT_MS = 2_000;

interface LinkDetectorOptions {
  /** Maximum time one provider may hold a row scan open. */
  providerTimeoutMs?: number;
  /** Called with a link that is about to be disposed. */
  onDispose?: (link: ILink) => void;
}

interface PendingScan {
  cacheGeneration: number;
  rowGeneration: number;
  controller: AbortController;
  promise: Promise<void>;
}

/**
 * Manages link detection across multiple providers with hyperlink-id caching.
 */
export class LinkDetector {
  private providers: ILinkProvider[] = [];
  private linkCache = new Map<string, ILink>();
  private scannedRows = new Set<number>();
  private pendingScans = new Map<number, PendingScan>();
  private rowGenerations = new Map<number, number>();
  private cacheGeneration = 0;
  private disposed = false;
  private readonly providerTimeoutMs: number;
  private readonly onDispose?: (link: ILink) => void;

  /** `options.providerTimeoutMs` bounds how long a provider may hold a row scan open. */
  constructor(
    private terminal: ITerminalForLinkDetector,
    options: LinkDetectorOptions = {},
  ) {
    const timeout = options.providerTimeoutMs ?? DEFAULT_LINK_PROVIDER_TIMEOUT_MS;
    if (!Number.isFinite(timeout) || timeout < 0) {
      throw new RangeError("providerTimeoutMs must be a finite non-negative number");
    }
    this.providerTimeoutMs = timeout;
    this.onDispose = options.onDispose;
  }

  /**
   * Build a hyperlink cache key scoped by buffer region AND row. Normal-screen
   * scrollback rows carry page-local ids that collide across pages and with
   * live-frame ids. Live ids are row-scoped too: the producer merges the
   * hyperlink id→URI table across frames, so a globally-keyed live entry could
   * outlive its row's invalidation and activate a previously-detected target.
   * Continuation rows of a multi-row link miss this fast path and resolve via
   * the positional fallback in getLinkAt. The alternate screen has no history.
   */
  private hyperlinkKey(row: number, hyperlinkId: number): string {
    const state = this.terminal.state;
    const isAlt = state?.isAlternateScreen?.() ?? false;
    const scrollbackLength = state?.getScrollbackLength?.() ?? 0;
    const scope = !isAlt && row < scrollbackLength ? "s" : "l";
    return `${scope}:r${row}:h${hyperlinkId}`;
  }

  registerProvider(provider: ILinkProvider): void {
    if (this.disposed) throw new Error("LinkDetector is disposed");
    this.providers.push(provider);
    this.invalidateCache();
  }

  /**
   * @param col Column (0-based)
   * @param row Absolute row in buffer, including scrollback (0-based)
   */
  async getLinkAt(
    col: number,
    row: number,
    options: { refresh?: boolean } = {},
  ): Promise<ILink | undefined> {
    if (this.disposed) return undefined;
    if (options.refresh) this.invalidateRows(row, row);

    const line = this.terminal.buffer.active.getLine(row);
    if (!line || col < 0 || col >= line.length) {
      return undefined;
    }

    const cell = line.getCell(col);
    if (!cell) {
      return undefined;
    }
    const hyperlinkId = cell.getHyperlinkId();

    if (hyperlinkId > 0) {
      const cacheKey = this.hyperlinkKey(row, hyperlinkId);
      const link = this.linkCache.get(cacheKey);
      if (link && this.isPositionInLink(col, row, link)) return link;
    }

    if (!this.scannedRows.has(row)) {
      await this.scanRow(row);
      // A frame landing on this row mid-scan invalidates the result
      // (performScan discards without caching). Refresh callers (click
      // activation) need an answer now — retry once against the new row
      // generation. Hover misses self-heal on the next mousemove instead,
      // and a single retry cannot loop under continuous repaints.
      if (options.refresh && !this.disposed && !this.scannedRows.has(row)) {
        await this.scanRow(row);
      }
    }

    if (hyperlinkId > 0) {
      const cacheKey = this.hyperlinkKey(row, hyperlinkId);
      const link = this.linkCache.get(cacheKey);
      if (link && this.isPositionInLink(col, row, link)) return link;
    }

    for (const link of this.linkCache.values()) {
      if (this.isPositionInLink(col, row, link)) {
        return link;
      }
    }

    return undefined;
  }

  private async scanRow(row: number): Promise<void> {
    if (this.disposed) return;

    const cacheGeneration = this.cacheGeneration;
    const rowGeneration = this.rowGenerations.get(row) ?? 0;
    const existing = this.pendingScans.get(row);
    if (
      existing &&
      existing.cacheGeneration === cacheGeneration &&
      existing.rowGeneration === rowGeneration
    ) {
      await existing.promise;
      return;
    }
    existing?.controller.abort();

    const controller = new AbortController();
    const promise = this.performScan(row, cacheGeneration, rowGeneration, controller).finally(
      () => {
        if (this.pendingScans.get(row)?.controller === controller) {
          this.pendingScans.delete(row);
        }
      },
    );
    this.pendingScans.set(row, { cacheGeneration, rowGeneration, controller, promise });
    await promise;
  }

  private async performScan(
    row: number,
    cacheGeneration: number,
    rowGeneration: number,
    controller: AbortController,
  ): Promise<void> {
    const allLinks: ILink[] = [];

    for (const provider of this.providers) {
      // Sequential by design: distinct links retain provider order, while a
      // later provider can deliberately replace the same cache identity
      // (an embedder can replace the built-in activation of an OSC 8 file link).
      // eslint-disable-next-line no-await-in-loop
      const links = await this.requestProvider(provider, row, controller.signal);

      if (!this.isScanCurrent(row, cacheGeneration, rowGeneration, controller.signal)) {
        this.disposeLinks(links ? [...allLinks, ...links] : allLinks);
        return;
      }

      if (links) {
        const rejected: ILink[] = [];
        for (const link of links) {
          if (this.isValidLink(link, row)) allLinks.push(link);
          else rejected.push(link);
        }
        this.disposeLinks(rejected);
      }
    }

    if (!this.isScanCurrent(row, cacheGeneration, rowGeneration, controller.signal)) {
      this.disposeLinks(allLinks);
      return;
    }
    for (const link of allLinks) {
      this.cacheLink(link);
    }
    this.scannedRows.add(row);
  }

  /**
   * Bridge the callback provider API into a bounded, cancellable lookup. A
   * timed-out/throwing/malformed provider fails closed and cannot complete the
   * scan later through a stale callback.
   */
  private requestProvider(
    provider: ILinkProvider,
    row: number,
    parentSignal: AbortSignal,
  ): Promise<ILink[] | undefined> {
    return new Promise((resolve) => {
      const controller = new AbortController();
      let settled = false;
      let acceptedLinks: Set<ILink> | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (links: ILink[] | undefined): void => {
        if (settled) {
          if (Array.isArray(links)) {
            this.disposeLinks(
              links.filter((link) => !acceptedLinks?.has(link) && !this.isLinkCached(link)),
            );
          }
          return;
        }
        settled = true;
        acceptedLinks = Array.isArray(links) ? new Set(links) : undefined;
        if (timer !== undefined) clearTimeout(timer);
        parentSignal.removeEventListener("abort", onAbort);
        resolve(Array.isArray(links) ? links : undefined);
      };
      const onAbort = (): void => {
        controller.abort();
        finish(undefined);
      };

      if (parentSignal.aborted) {
        onAbort();
        return;
      }
      parentSignal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        controller.abort();
        finish(undefined);
      }, this.providerTimeoutMs);

      try {
        provider.provideLinks(row, finish, controller.signal);
      } catch {
        finish(undefined);
      }
    });
  }

  private isScanCurrent(
    row: number,
    cacheGeneration: number,
    rowGeneration: number,
    signal: AbortSignal,
  ): boolean {
    return (
      !this.disposed &&
      !signal.aborted &&
      cacheGeneration === this.cacheGeneration &&
      rowGeneration === (this.rowGenerations.get(row) ?? 0)
    );
  }

  private isValidLink(link: ILink, scannedRow: number): boolean {
    if (!link || typeof link !== "object" || typeof link.text !== "string") return false;
    if (typeof link.activate !== "function") return false;
    const target = link.activationTarget;
    if (
      !target ||
      (target.kind !== "host" && (target.kind !== "uri" || typeof target.resolve !== "function"))
    ) {
      return false;
    }
    const start = link.range?.start;
    const end = link.range?.end;
    if (!start || !end) return false;
    const coords = [start.x, start.y, end.x, end.y];
    if (!coords.every((value) => Number.isSafeInteger(value) && value >= 0)) return false;
    if (start.y > end.y || (start.y === end.y && start.x > end.x)) return false;
    return scannedRow >= start.y && scannedRow <= end.y;
  }

  private cacheLink(link: ILink): void {
    const { start } = link.range;
    const line = this.terminal.buffer.active.getLine(start.y);
    if (line) {
      const cell = line.getCell(start.x);
      if (!cell) {
        const { start: s, end: e } = link.range;
        this.setCachedLink(`r${s.y}:${s.x}-${e.y}:${e.x}`, link);
        return;
      }
      const hyperlinkId = cell.getHyperlinkId();

      if (hyperlinkId > 0) {
        const key = this.hyperlinkKey(start.y, hyperlinkId);
        const cached = this.linkCache.get(key);
        // Links to the same address have the same id. One further along the row goes by its range.
        if (!cached || this.isPositionInLink(start.x, start.y, cached)) {
          this.setCachedLink(key, link);
          return;
        }
      }
    }

    const { start: s, end: e } = link.range;
    this.setCachedLink(`r${s.y}:${s.x}-${e.y}:${e.x}`, link);
  }

  private setCachedLink(key: string, link: ILink): void {
    const replaced = this.linkCache.get(key);
    this.linkCache.set(key, link);
    if (replaced && replaced !== link && !this.isLinkCached(replaced)) this.disposeLink(replaced);
  }

  /** Whether a link that was found is still valid. */
  isLinkCached(link: ILink): boolean {
    for (const cached of this.linkCache.values()) {
      if (cached === link) return true;
    }
    return false;
  }

  private disposeLinks(links: Iterable<ILink>): void {
    for (const link of new Set(links)) this.disposeLink(link);
  }

  private disposeLink(link: ILink): void {
    try {
      try {
        this.onDispose?.(link);
      } finally {
        link.dispose?.();
      }
    } catch {
      // Link cleanup is isolated so that one throwing dispose cannot stop the other links
      // from being disposed.
    }
  }

  private isPositionInLink(col: number, row: number, link: ILink): boolean {
    const { start, end } = link.range;

    if (row < start.y || row > end.y) {
      return false;
    }

    if (start.y === end.y) {
      return col >= start.x && col <= end.x;
    }

    if (row === start.y) {
      return col >= start.x;
    } else if (row === end.y) {
      return col <= end.x;
    } else {
      return true;
    }
  }

  /** Forgets every cached scan and every link found so far. */
  invalidateCache(): void {
    this.cacheGeneration++;
    for (const pending of this.pendingScans.values()) pending.controller.abort();
    this.pendingScans.clear();
    this.disposeLinks(this.linkCache.values());
    this.linkCache.clear();
    this.scannedRows.clear();
    this.rowGenerations.clear();
  }

  /** Forgets the scans of the rows from `startRow` to `endRow`, inclusive. */
  invalidateRows(startRow: number, endRow: number): void {
    if (this.disposed) return;
    if (!Number.isSafeInteger(startRow) || !Number.isSafeInteger(endRow) || startRow > endRow)
      return;

    const rowsToInvalidate = new Set<number>();
    for (let row = Math.max(0, startRow); row <= endRow; row++) rowsToInvalidate.add(row);

    // Conservative: drop any link that touches the range, including one that
    // spans across it.
    const toDelete: string[] = [];
    for (const [key, link] of this.linkCache.entries()) {
      const { start, end } = link.range;
      if (
        (start.y >= startRow && start.y <= endRow) ||
        (end.y >= startRow && end.y <= endRow) ||
        (start.y < startRow && end.y > endRow)
      ) {
        toDelete.push(key);
        // The link's other rows stay marked scanned otherwise, and with the
        // cache entry gone the link would be dead there until those rows
        // happen to dirty themselves.
        for (let y = start.y; y <= end.y; y++) {
          rowsToInvalidate.add(y);
        }
      }
    }

    const removedLinks = new Set(
      toDelete.map((key) => this.linkCache.get(key)).filter((link): link is ILink => !!link),
    );
    for (const key of toDelete) {
      this.linkCache.delete(key);
    }
    for (const link of removedLinks) {
      if (!this.isLinkCached(link)) this.disposeLink(link);
    }
    for (const row of rowsToInvalidate) this.invalidateRowScan(row);
  }

  private invalidateRowScan(row: number): void {
    this.scannedRows.delete(row);
    this.rowGenerations.set(row, (this.rowGenerations.get(row) ?? 0) + 1);
    const pending = this.pendingScans.get(row);
    if (pending) {
      pending.controller.abort();
      this.pendingScans.delete(row);
    }
  }

  /** Releases the providers and ignores later calls. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.invalidateCache();

    for (const provider of this.providers) {
      try {
        provider.dispose?.();
      } catch {
        // One provider must not prevent teardown of the remaining providers.
      }
    }
    this.providers = [];
  }
}

/** Minimal terminal surface the detector needs — kept narrow to ease testing. */
interface ITerminalForLinkDetector {
  buffer: {
    active: {
      getLine(y: number):
        | {
            length: number;
            getCell(x: number):
              | {
                  getHyperlinkId(): number;
                }
              | undefined;
          }
        | undefined;
    };
  };
  /** Optional renderer-facing state; scopes cache keys by history vs live. The
   *  alternate screen has no history, so it is always treated as 'live'. */
  state?: {
    getScrollbackLength(): number;
    isAlternateScreen(): boolean;
  };
}
