/**
 * Detects plain-text URLs via regex over the soft-wrapped logical line, so a
 * URL split across rows by the terminal (e.g. a git-push PR link in a narrow
 * pane) is matched whole. Runs after OSC8LinkProvider, so explicit hyperlinks
 * take precedence. No file paths.
 *
 * Schemes: https, http, mailto, ftp, ssh, git, tel, magnet, gemini, gopher,
 * news.
 */

import type { ILink, ILinkProvider } from "../types";
import type { IBufferLine } from "../interfaces";
import type { LogicalRowSegment, TerminalRowText } from "../text-extraction";
import { rangeHasHyperlink } from "../link-range";
import {
  bufferLineToRowText,
  collectSoftWrappedBufferLine,
  rangeForLogicalTextSpan,
} from "../text-extraction";

function singleRowSegment(y: number, row: TerminalRowText): LogicalRowSegment {
  return { y, text: row.text, startIndex: 0, endIndex: row.text.length, columns: row.columns };
}

// Collection budget for one logical line. Past this the provider falls back to scanning
// the hovered physical row alone.
const MAX_LOGICAL_URL_TEXT = 4096;
export const MAX_LOGICAL_URL_ROWS = 64;

/** URI schemes that a link may open unless `allowedSchemes` says otherwise. */
export const DEFAULT_ALLOWED_URI_SCHEMES = ["http", "https"] as const;

/**
 * Why a link was not activated: no handler is set, the scheme is not allowed, the link has no
 * target, the target is invalid, or its URI could not be resolved.
 */
export type LinkActivationBlockedReason =
  | "missing-handler"
  | "scheme-not-allowed"
  | "missing-activation-target"
  | "invalid-activation-target"
  | "uri-resolution-failed";

/**
 * Payload of `urlLinks.onActivationBlocked`: which link provider blocked the activation, and why.
 */
export interface LinkActivationBlockedEvent {
  /** The provider whose link was not activated. */
  provider: "url" | "osc8" | "custom";
  /** Why the activation was blocked. */
  reason: LinkActivationBlockedReason;
}

/** Options of `createBrowserLinkHandler()`. Every field is optional. */
export interface BrowserLinkHandlerOptions {
  /** Browser window used to open the link. Defaults to globalThis.window. */
  window?: Pick<Window, "open">;
  /** Browsing-context target. Default: _blank. */
  target?: string;
  /** window.open feature string. Default prevents opener access. */
  features?: string;
  /** Defense-in-depth allowlist. Defaults to http + https. */
  allowedSchemes?: readonly string[];
}

/**
 * Explicit, browser-safe opener for embedders that want stock link behavior.
 * Navigation remains opt-in: pass the returned function as activateHandler.
 */
export function createBrowserLinkHandler(
  options: BrowserLinkHandlerOptions = {},
): (uri: string, event: MouseEvent) => void {
  const allowedSchemes = options.allowedSchemes ?? DEFAULT_ALLOWED_URI_SCHEMES;
  return (uri) => {
    if (!isUriSchemeAllowed(uri, allowedSchemes)) {
      console.warn("[UrlRegexProvider] browser handler blocked non-allowlisted URI scheme");
      return;
    }
    const browserWindow = options.window ?? globalThis.window;
    if (!browserWindow) {
      throw new Error("Browser link activation requires a Window; provide options.window");
    }
    browserWindow.open(uri, options.target ?? "_blank", options.features ?? "noopener,noreferrer");
  };
}

/** One URI policy shared by all link activation. */
export function isUriSchemeAllowed(uri: string, allowedSchemes: readonly string[]): boolean {
  const match = /^([a-z][a-z0-9+.-]*):/i.exec(uri);
  if (!match) return false;
  const scheme = match[1].toLowerCase();
  return allowedSchemes.some((allowed) => allowed.toLowerCase() === scheme);
}

/**
 * Link provider that finds URLs in the text of the rows. Only URIs whose scheme is in
 * `allowedSchemes` are activated.
 */
export class UrlRegexProvider implements ILinkProvider {
  /** Common protocols followed by valid URL chars; excludes file paths (no
   *  ./ or ../ or bare /). */
  private static readonly URL_REGEX =
    /(?:https?:\/\/|mailto:|ftp:\/\/|ssh:\/\/|git:\/\/|tel:|magnet:|gemini:\/\/|gopher:\/\/|news:)[\w\-.~:/?#@!$&*+,;=%]+/gi;

  /** Trailing punctuation unlikely to be part of the URL. */
  private static readonly TRAILING_PUNCTUATION = /[.,;!?)\]]+$/;

  private readonly activateHandler?: (uri: string, ev: MouseEvent) => void;
  private readonly allowedSchemes: readonly string[];
  private readonly onActivationBlocked?: (event: LinkActivationBlockedEvent) => void;
  private warnedMissingHandler = false;

  /** Reads the rows of `terminal` and activates links through `options`. */
  constructor(
    private terminal: ITerminalForUrlProvider,
    options: UrlRegexProviderOptions = {},
  ) {
    this.allowedSchemes = options.allowedSchemes ?? DEFAULT_ALLOWED_URI_SCHEMES;
    // Navigation is always an embedder decision. Merely enabling the link
    // addon must never create an implicit window.open side effect.
    this.activateHandler = options.activateHandler;
    this.onActivationBlocked = options.onActivationBlocked;
  }

  private reportActivationBlocked(reason: LinkActivationBlockedReason): void {
    try {
      this.onActivationBlocked?.({ provider: "url", reason });
    } catch (error) {
      console.error("[UrlRegexProvider] activation-blocked callback failed", error);
    }
  }

  /**
   * Reports the links that touch row `y` to `callback`. It reports `undefined` when the row is
   * missing or the signal is aborted.
   */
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

    const line = this.terminal.buffer.active.getLine(y);
    if (!line) {
      callback(undefined);
      return;
    }

    // Scan the whole soft-wrapped logical line so a URL split across rows is
    // matched whole; over budget (null) fall back to the hovered row alone.
    const logical = collectSoftWrappedBufferLine(this.terminal.buffer.active, y, {
      maxRows: MAX_LOGICAL_URL_ROWS,
      maxTextLength: MAX_LOGICAL_URL_TEXT,
    });
    const segments: LogicalRowSegment[] = logical?.segments ?? [
      singleRowSegment(y, bufferLineToRowText(line, { trimRight: false })),
    ];
    const lineText = logical?.text ?? segments[0].text;

    // Reset the global regex's match cursor before reuse.
    UrlRegexProvider.URL_REGEX.lastIndex = 0;

    let match: RegExpExecArray | null = UrlRegexProvider.URL_REGEX.exec(lineText);
    while (match !== null) {
      let url = match[0];

      const stripped = url.replace(UrlRegexProvider.TRAILING_PUNCTUATION, "");
      if (stripped.length < url.length) {
        url = stripped;
      }

      // Skip addresses without anything after the scheme, like a bare "http://".
      if (!/^[a-z]+:(?:\/\/(?:[/?#:]|$)|$)/i.test(url)) {
        const range = rangeForLogicalTextSpan(segments, match.index, match.index + url.length);
        // Only report links touching the scanned row — the detector scans each
        // hovered row and would otherwise cache duplicates under foreign rows.
        if (
          range &&
          y >= range.start.y &&
          y <= range.end.y &&
          !rangeHasHyperlink(this.terminal.buffer.active, range)
        ) {
          links.push({
            text: url,
            range,
            provider: "url",
            activationTarget: { kind: "uri", resolve: () => url },
            activate: (event, resolvedUri) => {
              if (!(event.ctrlKey || event.metaKey)) return;
              const currentUri = resolvedUri ?? url;
              if (!isUriSchemeAllowed(currentUri, this.allowedSchemes)) {
                console.warn("[UrlRegexProvider] blocked non-allowlisted URI scheme");
                this.reportActivationBlocked("scheme-not-allowed");
                return;
              }
              if (!this.activateHandler) {
                if (!this.warnedMissingHandler) {
                  this.warnedMissingHandler = true;
                  console.warn(
                    "[UrlRegexProvider] link activation is disabled; provide urlLinks.activateHandler",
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

      match = UrlRegexProvider.URL_REGEX.exec(lineText);
    }

    callback(signal?.aborted || links.length === 0 ? undefined : links);
  }

  /** Nothing to release; present for the `ILinkProvider` contract. */
  dispose(): void {}
}

interface ITerminalForUrlProvider {
  buffer: {
    active: {
      getLine(y: number): IBufferLineForUrlProvider | undefined;
    };
  };
}

/**
 * Options of the URL link provider (`urlLinks`). Every field is optional; without `activateHandler`
 * no link opens.
 */
export interface UrlRegexProviderOptions {
  /** Called when a detected URL is activated (Ctrl/Cmd-click). No implicit opener is installed. */
  activateHandler?: (uri: string, ev: MouseEvent) => void;
  /** URI schemes allowed to open (without ':'). Defaults to http + https. */
  allowedSchemes?: readonly string[];
  /** Structured notification when central link policy blocks activation. */
  onActivationBlocked?: (event: LinkActivationBlockedEvent) => void;
}

type IBufferLineForUrlProvider = IBufferLine;
