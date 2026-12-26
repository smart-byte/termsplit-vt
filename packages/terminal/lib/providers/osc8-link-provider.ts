/**
 * OSC 8 hyperlink provider.
 *
 * OSC 8 format: \x1b]8;;URL\x07TEXT\x1b]8;;\x07. VtEngine assigns a hyperlink_id
 * to each cell, so detection scans for contiguous regions sharing an id —
 * including across wrapped lines.
 */

import type { IBufferRange, ILink, ILinkProvider } from "../types";
import {
  DEFAULT_ALLOWED_URI_SCHEMES,
  isUriSchemeAllowed,
  MAX_LOGICAL_URL_ROWS,
  type UrlRegexProviderOptions,
  type LinkActivationBlockedEvent,
} from "./url-regex-provider";

/**
 * Link provider for the OSC 8 hyperlinks that a program sets. Only URIs whose scheme is in
 * `allowedSchemes` are activated.
 */
export class OSC8LinkProvider implements ILinkProvider {
  private readonly activateHandler?: (uri: string, ev: MouseEvent) => void;
  private readonly allowedSchemes: readonly string[];
  private readonly onActivationBlocked?: (event: LinkActivationBlockedEvent) => void;
  private warnedMissingHandler = false;

  /** Resolves OSC 8 links of `terminal`; `options` are the same as for the URL provider. */
  constructor(
    private terminal: ITerminalForOSC8Provider,
    options: UrlRegexProviderOptions = {},
  ) {
    this.allowedSchemes = options.allowedSchemes ?? DEFAULT_ALLOWED_URI_SCHEMES;
    this.activateHandler = options.activateHandler;
    this.onActivationBlocked = options.onActivationBlocked;
  }

  private reportActivationBlocked(reason: LinkActivationBlockedEvent["reason"]): void {
    try {
      this.onActivationBlocked?.({ provider: "osc8", reason });
    } catch (error) {
      console.error("[OSC8LinkProvider] activation-blocked callback failed", error);
    }
  }

  /** Note: a returned link may span multiple rows. */
  provideLinks(
    y: number,
    callback: (links: ILink[] | undefined) => void,
    signal?: AbortSignal,
  ): void {
    if (signal?.aborted) {
      callback(undefined);
      return;
    }
    const links: ILink[] = [];
    let previousId = 0;

    const line = this.terminal.buffer.active.getLine(y);
    if (!line) {
      callback(undefined);
      return;
    }

    for (let x = 0; x < line.length; x++) {
      const cell = line.getCell(x);
      if (!cell) continue;

      const hyperlinkId = cell.getHyperlinkId();
      const goesOn = hyperlinkId === previousId;
      previousId = hyperlinkId;
      if (hyperlinkId === 0 || goesOn) continue;

      const range = this.findLinkRange(hyperlinkId, y, x);

      // Resolve the URI by absolute (row,col). The state source dispatches to
      // the scrollback page table for normal-screen history rows (window-local
      // ids) and the live frame's table for live/alt-screen rows. Resolving by
      // raw id alone would mis-resolve a scrollback link to a colliding live id.
      const uri = this.terminal.state?.getHyperlinkUri(y, x) ?? null;

      if (uri) {
        const resolveCurrentUri = () => this.terminal.state?.getHyperlinkUri(y, x) ?? null;
        links.push({
          text: uri,
          range,
          provider: "osc8",
          activationTarget: { kind: "uri", resolve: resolveCurrentUri },
          activate: (event, resolvedUri) => {
            if (!(event.ctrlKey || event.metaKey)) return;

            // The row may have been replaced, reflowed, or paged again since
            // hover detection. Resolve at activation time and apply the same
            // deny-by-default policy as regex links.
            const currentUri = resolvedUri ?? resolveCurrentUri();
            if (!currentUri || !isUriSchemeAllowed(currentUri, this.allowedSchemes)) {
              console.warn("[OSC8LinkProvider] blocked non-allowlisted URI scheme");
              this.reportActivationBlocked("scheme-not-allowed");
              return;
            }
            if (!this.activateHandler) {
              if (!this.warnedMissingHandler) {
                this.warnedMissingHandler = true;
                console.warn(
                  "[OSC8LinkProvider] link activation is disabled; provide urlLinks.activateHandler",
                );
              }
              this.reportActivationBlocked("missing-handler");
              return;
            }
            this.activateHandler(currentUri, event);
          },
        });
      }
    }

    callback(signal?.aborted || links.length === 0 ? undefined : links);
  }

  /**
   * Extend a link by scanning contiguous cells sharing the hyperlink_id, across
   * wrapped lines in both directions. A program can leave a link open over the
   * whole scrollback, so only `MAX_LOGICAL_URL_ROWS` rows are read each way.
   */
  private findLinkRange(hyperlinkId: number, startY: number, startX: number): IBufferRange {
    const buffer = this.terminal.buffer.active;

    let minY = startY;
    let minX = startX;

    while (minX > 0) {
      const line = buffer.getLine(minY);
      if (!line) break;

      const cell = line.getCell(minX - 1);
      if (!cell || cell.getHyperlinkId() !== hyperlinkId) break;
      minX--;
    }

    if (minX === 0 && minY > 0) {
      let prevY = minY - 1;

      while (prevY >= Math.max(0, startY - MAX_LOGICAL_URL_ROWS)) {
        const prevLine = buffer.getLine(prevY);
        if (!prevLine || prevLine.length === 0) break;

        const lastCell = prevLine.getCell(prevLine.length - 1);
        if (!lastCell || lastCell.getHyperlinkId() !== hyperlinkId) break;

        minY = prevY;
        minX = 0;

        for (let x = prevLine.length - 1; x >= 0; x--) {
          const cell = prevLine.getCell(x);
          if (!cell || cell.getHyperlinkId() !== hyperlinkId) {
            minX = x + 1;
            break;
          }
        }

        if (minX === 0) {
          prevY--;
        } else {
          break;
        }
      }
    }

    let maxY = startY;
    let maxX = startX;

    const currentLine = buffer.getLine(maxY);
    if (currentLine) {
      while (maxX < currentLine.length - 1) {
        const cell = currentLine.getCell(maxX + 1);
        if (!cell || cell.getHyperlinkId() !== hyperlinkId) break;
        maxX++;
      }

      if (maxX === currentLine.length - 1) {
        let nextY = maxY + 1;
        const maxBuffer = Math.min(buffer.length, startY + MAX_LOGICAL_URL_ROWS + 1);

        while (nextY < maxBuffer) {
          const nextLine = buffer.getLine(nextY);
          if (!nextLine || nextLine.length === 0) break;

          const firstCell = nextLine.getCell(0);
          if (!firstCell || firstCell.getHyperlinkId() !== hyperlinkId) break;

          maxY = nextY;
          maxX = 0;

          for (let x = 0; x < nextLine.length; x++) {
            const cell = nextLine.getCell(x);
            if (!cell) break;
            if (cell.getHyperlinkId() !== hyperlinkId) {
              maxX = x - 1;
              break;
            }
            maxX = x;
          }

          if (maxX === nextLine.length - 1) {
            nextY++;
          } else {
            break;
          }
        }
      }
    }

    return {
      start: { x: minX, y: minY },
      end: { x: maxX, y: maxY },
    };
  }

  /** Releases nothing: the provider holds no resources. */
  dispose(): void {
    // No resources to clean up.
  }
}

interface ITerminalForOSC8Provider {
  buffer: {
    active: {
      length: number;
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
  /** Renderer-facing state source; resolves hyperlink URIs by absolute coords. */
  state?: {
    getHyperlinkUri(row: number, col: number): string | null;
    getHyperlinkUriById(id: number): string | null;
  };
}
