import { LinkDetector } from "../link-detector";
import { OSC8LinkProvider } from "../providers/osc8-link-provider";
import {
  DEFAULT_ALLOWED_URI_SCHEMES,
  isUriSchemeAllowed,
  UrlRegexProvider,
} from "../providers/url-regex-provider";
import type { ITerminalAddon, ITerminalApi, ITerminalCore } from "../interfaces";
import type {
  LinkActivationBlockedReason,
  UrlRegexProviderOptions,
} from "../providers/url-regex-provider";
import type { ILink, ILinkProvider } from "../types";

/**
 * Default addon: OSC 8 + URL-regex link detection, including the link hover/
 * click mouse handling. Owns a LinkDetector and its own element listeners.
 *
 * It registers its OWN mousemove/click/mouseleave listeners on the terminal
 * element. The Terminal keeps its own mousemove listener for mouse-report +
 * scrollbar drag, so the element ends up with two coexisting mousemove
 * listeners (one for reporting/scrollbar, one for links) — both fire.
 */
export class LinkAddon implements ITerminalAddon {
  private api?: ITerminalApi;
  private detector?: LinkDetector;
  private currentHovered?: ILink;
  private previousHyperlinkId = 0;
  private moveThrottle?: number;
  private pendingMove?: MouseEvent;
  private hoverGeneration = 0;
  private activationGeneration = 0;
  private pendingActivationRow?: number;
  private mouseDown?: {
    col: number;
    bufferRow: number;
    ctrlKey: boolean;
    metaKey: boolean;
    host: HTMLElement | undefined;
  };
  private disposers: Array<() => void> = [];
  /** Removes the current element's listeners; replaced on reattach(). */
  private detachElementListeners?: () => void;

  /** `urlOptions` configure the URL link provider that the addon creates. */
  constructor(private readonly urlOptions?: UrlRegexProviderOptions) {}

  /** Called by `loadAddon`: starts link detection on the terminal. */
  activate(terminal: ITerminalCore): void {
    const api = terminal as ITerminalApi;
    this.api = api;
    this.detector = new LinkDetector(api, {
      onDispose: (link) => {
        if (link === this.currentHovered) this.endHover();
      },
    });
    // OSC8 first (explicit hyperlinks take precedence over regex URLs).
    this.detector.registerProvider(new OSC8LinkProvider(api, this.urlOptions));
    this.detector.registerProvider(new UrlRegexProvider(api, this.urlOptions));

    // Producer scrollback pages in lazily: a row scanned before its page arrived
    // is cached as "no links" — re-open those rows once the page is resident.
    const scrollbackPages = api.state?.onScrollbackPageLoaded?.((start, end) => {
      this.invalidateActivationRows(start, end);
      this.detector?.invalidateRows(start, end);
    });
    if (scrollbackPages) this.disposers.push(() => scrollbackPages.dispose());
    // Frame-aware sources can invalidate only the changed viewport rows. A
    // custom source that implements only the required general invalidation
    // event still stays correct; it pays the intentionally broader cache clear.
    const frames = api.state?.onFrameApplied?.(({ full, dirtyRows }) =>
      this.invalidateFromDirty(full, dirtyRows),
    );
    if (frames) {
      this.disposers.push(() => frames.dispose());
    } else {
      const state = api.state;
      const invalidations =
        state && typeof state.onRenderInvalidated === "function"
          ? state.onRenderInvalidated(() => {
              this.cancelActivation();
              this.detector?.invalidateCache();
            })
          : undefined;
      if (invalidations) this.disposers.push(() => invalidations.dispose());
    }
    // Content reflow on resize invalidates every cached scan.
    const resize = api.onResize(() => {
      this.cancelActivation();
      this.detector?.invalidateCache();
    });
    this.disposers.push(() => resize.dispose());
    // The hovered-link underline is stored in VIEWPORT coordinates (the renderer
    // draws it at fixed viewport rows). Scrolling moves content but not the mouse,
    // so re-derive that range from the link's absolute range on every scroll —
    // otherwise the underline stays glued to the screen while content scrolls
    // behind it (the OSC 8 underline doesn't, since it's matched per-cell by id).
    const scroll = api.onScroll(() => {
      this.cancelActivation();
      this.updateHoveredLinkRange(this.currentHovered);
    });
    this.disposers.push(() => scroll.dispose());

    if (api.element) this.attachElementListeners(api.element);
  }

  /** (Re)bind the hover/click listeners to `el`, removing any prior binding. */
  private attachElementListeners(el: HTMLElement): void {
    this.detachElementListeners?.();
    this.onMouseLeave();
    const doc = el.ownerDocument;
    const win = doc.defaultView;
    const onDown = (e: MouseEvent) => this.onMouseDown(e);
    const onMove = (e: MouseEvent) => this.onMouseMove(e);
    const onLeave = () => this.onMouseLeave();
    const onClick = (e: MouseEvent) => void this.onClick(e);
    const onInteraction = () => this.cancelActivation();
    const onFocusOut = (e: FocusEvent) => {
      if (win && e.relatedTarget instanceof win.Node && el.contains(e.relatedTarget)) return;
      this.onMouseLeave();
    };
    // Observe the press on the root even when Terminal stops propagation to
    // suppress selection/TUI reporting on the canvas.
    el.addEventListener("mousedown", onDown, true);
    el.addEventListener("mousemove", onMove);
    el.addEventListener("mouseleave", onLeave);
    el.addEventListener("click", onClick);
    el.addEventListener("focusout", onFocusOut);
    // A delayed provider must not open a link after the user has moved on,
    // including an ordinary click elsewhere in the application.
    doc.addEventListener("mousedown", onInteraction, true);
    win?.addEventListener("blur", onLeave);
    this.detachElementListeners = () => {
      el.removeEventListener("mousedown", onDown, true);
      el.removeEventListener("mousemove", onMove);
      el.removeEventListener("mouseleave", onLeave);
      el.removeEventListener("click", onClick);
      el.removeEventListener("focusout", onFocusOut);
      doc.removeEventListener("mousedown", onInteraction, true);
      win?.removeEventListener("blur", onLeave);
    };
  }

  /**
   * Move the hover/click listeners to a new container. Terminal calls this from
   * reattach() so link hover keeps working after the canvas moves.
   */
  reattach(element: HTMLElement): void {
    if (!this.api) return;
    this.attachElementListeners(element);
  }

  /** Register an additional link provider (e.g. an embedder's file-path provider). */
  registerProvider(provider: ILinkProvider): void {
    if (!this.detector) throw new Error("LinkAddon not activated");
    this.detector.registerProvider(provider);
  }

  /**
   * Refresh the link cache for the rows a producer frame changed. A full redraw
   * clears everything; dirty rows are translated from viewport-relative y to the
   * absolute buffer rows the detector keys on. Scrollback exists only on the
   * normal screen, so on the alternate screen the absolute row IS the viewport
   * row (matching the alt-screen-aware mapping in hover + cache keys).
   */
  invalidateFromDirty(full: boolean, dirtyRows: number[]): void {
    if (!this.detector) return;
    if (full) {
      this.cancelActivation();
      this.detector.invalidateCache();
      return;
    }
    const state = this.api?.state;
    const sb = state?.isAlternateScreen() ? 0 : (state?.getScrollbackLength() ?? 0);
    for (const y of dirtyRows) {
      const abs = sb + y;
      this.invalidateActivationRows(abs, abs);
      this.detector.invalidateRows(abs, abs);
    }
  }

  /** Stops link detection and releases what the addon holds. */
  dispose(): void {
    this.cancelActivation();
    if (this.moveThrottle !== undefined) {
      clearTimeout(this.moveThrottle);
      this.moveThrottle = undefined;
    }
    this.pendingMove = undefined;
    this.detachElementListeners?.();
    this.detachElementListeners = undefined;
    for (const d of this.disposers) d();
    this.disposers = [];
    this.detector?.dispose();
    this.detector = undefined;
    this.hoverGeneration++;
    this.currentHovered = undefined;
    this.previousHyperlinkId = 0;
    this.api?.setCursorOverride?.(null);
    this.api = undefined;
  }

  /**
   * Throttled (~60fps) link-hover handler. Reads the hovered cell's hyperlink_id
   * to drive OSC 8 underline, then resolves any link at the position for the
   * cursor + regex-URL underline range.
   */
  private onMouseMove(e: MouseEvent): void {
    if (!this.detector) return;

    // Skip hover only for local interactions that would fight the terminal UI
    // itself. App-managed TUI screens may consume/report the same mouse move,
    // but their visible cells are still link-detectable from the frame stream.
    if (!this.shouldProcessMouseMove(e)) return;

    // Throttle to ~60fps (16ms) to avoid blocking scroll/other events.
    if (this.moveThrottle !== undefined) {
      this.pendingMove = e;
      return;
    }

    this.processMouseMove(e);

    this.moveThrottle = window.setTimeout(() => {
      this.moveThrottle = undefined;
      if (this.pendingMove) {
        const pending = this.pendingMove;
        this.pendingMove = undefined;
        this.processMouseMove(pending);
      }
    }, 16);
  }

  private processMouseMove(e: MouseEvent): void {
    const api = this.api;
    const detector = this.detector;
    if (!api || !detector) return;
    const hoverGeneration = ++this.hoverGeneration;

    // Buffer API expects absolute buffer coordinates (including scrollback).
    // pixelToBufferCell mirrors the renderer's floored-viewportY mapping, so the
    // col + bufferRow it returns match exactly what is painted.
    const cellForLink = api.pixelToBufferCell(e);
    if (!cellForLink) {
      this.onMouseLeave();
      return;
    }
    const { col: x, bufferRow } = cellForLink;

    // Read the hovered cell's hyperlink_id to drive OSC 8 underline. The line is
    // fetched from scrollback vs the live screen by whether the absolute
    // bufferRow falls below the scrollback length. (The alternate screen is
    // 0-based with no history, so sb=0 there and every row is "live".)
    const state = api.state;
    const sb = state?.isAlternateScreen() ? 0 : (state?.getScrollbackLength() ?? 0);
    const line =
      bufferRow < sb ? state?.getScrollbackLine(bufferRow) : state?.getLine(bufferRow - sb);

    let hyperlinkId = 0;
    if (line && x >= 0 && x < line.length) {
      hyperlinkId = line[x].hyperlink_id;
    }

    if (hyperlinkId !== this.previousHyperlinkId) {
      this.previousHyperlinkId = hyperlinkId;
      api.decorations?.setHoveredHyperlinkId(hyperlinkId);
      // The decoration setter schedules one coalesced paint.
    }

    // Resolve a link at this position (for cursor + regex-URL underline range).
    // Async, non-blocking — don't await.
    detector
      .getLinkAt(x, bufferRow)
      .then((link) => {
        // A slower provider lookup for an earlier pointer position must not
        // replace the result of a newer move or resurrect hover after dispose.
        if (
          hoverGeneration !== this.hoverGeneration ||
          this.api !== api ||
          this.detector !== detector
        ) {
          return;
        }
        // Output can remove the link between its lookup and this callback.
        if (link && !detector.isLinkCached(link)) {
          this.endHover();
          return;
        }
        if (link !== this.currentHovered) {
          this.currentHovered?.hover?.(false);
          this.currentHovered = link;
          link?.hover?.(true);

          api.setCursorOverride?.(link ? "pointer" : null);

          this.updateHoveredLinkRange(link);
        }
      })
      .catch(() => {
        console.warn("[LinkAddon] link detection failed");
      });
  }

  private shouldProcessMouseMove(e: MouseEvent): boolean {
    const api = this.api;
    if (!api?.consumesMouseMove(e)) return true;
    if (api.isScrollbarDragging?.()) return false;

    // Claude/vim/less-style UIs keep their own virtual scroll state in the
    // alternate screen. The terminal viewport remains at bottom, but the rows
    // currently painted on screen are still real buffer rows we can scan.
    if (api.state?.isAlternateScreen()) return true;

    // Let an explicit link-intent modifier opt into detection even when a
    // normal-screen app has mouse tracking active.
    return e.metaKey || e.ctrlKey;
  }

  /**
   * Push the hovered regex/file-path link's underline to the renderer in VIEWPORT
   * coordinates, clipped to the visible grid. Recomputed from the link's ABSOLUTE
   * buffer range against the CURRENT viewportY, so it must re-run on scroll (see
   * the onScroll subscription in activate()) — otherwise the underline stays at a
   * fixed screen position while content scrolls behind it.
   */
  private updateHoveredLinkRange(link: ILink | undefined): void {
    const api = this.api;
    if (!api) return;
    if (!link) {
      api.decorations?.setHoveredLinkRange(null);
      return;
    }

    const state = api.state;
    // Convert buffer coordinates to viewport coordinates. The alt screen is
    // 0-based with no history, but getScrollbackLength() still returns the
    // normal-screen total, so gate on isAlternateScreen.
    const linkScrollbackLength = state?.isAlternateScreen()
      ? 0
      : (state?.getScrollbackLength() ?? 0);
    // Floored viewportY so overlay rows match renderer & selection.
    const viewportYForLinks = Math.max(0, Math.floor(api.getViewportY()));
    const startViewportY = link.range.start.y - linkScrollbackLength + viewportYForLinks;
    const endViewportY = link.range.end.y - linkScrollbackLength + viewportYForLinks;

    // Only underline when the link is visible. A multi-row link clipped by the
    // viewport edge has a continuation boundary row: it starts at col 0 (top clip)
    // or runs to the last col (bottom clip), not at the logical start/end x of the
    // off-screen rows.
    const { cols, rows } = state?.getDimensions() ?? api;
    if (startViewportY < rows && endViewportY >= 0) {
      api.decorations?.setHoveredLinkRange({
        startX: startViewportY < 0 ? 0 : link.range.start.x,
        startY: Math.max(0, startViewportY),
        endX: endViewportY > rows - 1 ? cols - 1 : link.range.end.x,
        endY: Math.min(rows - 1, endViewportY),
      });
    } else {
      api.decorations?.setHoveredLinkRange(null);
    }
  }

  private onMouseLeave(): void {
    this.cancelActivation();
    if (this.moveThrottle !== undefined) {
      clearTimeout(this.moveThrottle);
      this.moveThrottle = undefined;
    }
    this.pendingMove = undefined;
    if (!this.api) return;
    this.hoverGeneration++;
    this.endHover();
  }

  private endHover(): void {
    const api = this.api;
    if (this.previousHyperlinkId > 0) {
      this.previousHyperlinkId = 0;
      api?.decorations?.setHoveredHyperlinkId(0);
      // The decoration setter schedules one coalesced paint.
    }
    api?.decorations?.setHoveredLinkRange(null);
    api?.setCursorOverride?.(null);

    const link = this.currentHovered;
    this.currentHovered = undefined;
    link?.hover?.(false);
  }

  private contextMenuGeneration = 0;

  private cancelActivation(): void {
    this.activationGeneration++;
    this.mouseDown = undefined;
    this.pendingActivationRow = undefined;
  }

  private invalidateActivationRows(start: number, end: number): void {
    const row = this.pendingActivationRow ?? this.mouseDown?.bufferRow;
    if (row !== undefined && row >= start && row <= end) this.cancelActivation();
  }

  private onMouseDown(event: MouseEvent): void {
    this.cancelActivation();
    if (event.button !== 0) return;
    const cell = this.api?.pixelToBufferCell(event);
    if (!cell) return;
    this.mouseDown = {
      ...cell,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      host: this.api?.hostElement,
    };
  }

  /** Fresh hit-test, with the same URI policy used by click activation. */
  async openContextMenu(event: MouseEvent): Promise<boolean> {
    this.cancelActivation();
    const generation = ++this.contextMenuGeneration;
    const api = this.api;
    const detector = this.detector;
    if (!api || !detector) return false;
    const cell = api.pixelToBufferCell(event);
    if (!cell) return false;
    try {
      const link = await detector.getLinkAt(cell.col, cell.bufferRow, { refresh: true });
      // A later request owns the menu; suppress the old request's fallback too.
      if (
        generation !== this.contextMenuGeneration ||
        api !== this.api ||
        detector !== this.detector
      )
        return true;
      if (!link?.contextMenu || !detector.isLinkCached(link)) return false;
      const uri = this.resolveActivationUri(link, event, true);
      if (uri === null) return false;
      return await link.contextMenu(event, uri);
    } catch {
      console.warn("[LinkAddon] link context menu failed");
      return false;
    }
  }

  private async onClick(e: MouseEvent): Promise<void> {
    const press = this.mouseDown;
    this.cancelActivation();
    const generation = this.activationGeneration;
    const api = this.api;
    const detector = this.detector;
    if (!api || !detector || e.button !== 0 || !press) return;

    // Detect the link at click time rather than from cached hover (avoids races).
    const cell = api.pixelToBufferCell(e);
    if (
      !cell ||
      cell.col !== press.col ||
      cell.bufferRow !== press.bufferRow ||
      e.ctrlKey !== press.ctrlKey ||
      e.metaKey !== press.metaKey ||
      api.hostElement !== press.host
    )
      return;
    const { col: x, bufferRow } = cell;
    this.pendingActivationRow = bufferRow;
    const element = api.element;
    const wasConnected = element?.isConnected;

    // Consume the modifier gesture synchronously, while DOM dispatch is active.
    if (e.ctrlKey || e.metaKey) e.preventDefault();

    try {
      // Refresh detection, but never transfer an old gesture to newly painted
      // content or finish it after another interaction, blur, scroll or reattach.
      const link = await detector.getLinkAt(x, bufferRow, { refresh: true });
      if (
        !link ||
        !detector.isLinkCached(link) ||
        generation !== this.activationGeneration ||
        api !== this.api ||
        detector !== this.detector ||
        api.hostElement !== press.host ||
        api.element !== element ||
        (wasConnected && !element?.isConnected)
      )
        return;
      const currentCell = api.pixelToBufferCell(e);
      if (currentCell?.col !== x || currentCell.bufferRow !== bufferRow) return;

      const resolvedUri = this.resolveActivationUri(link, e);
      if (resolvedUri === null) return;
      if (resolvedUri === undefined) link.activate(e);
      else link.activate(e, resolvedUri);
    } catch {
      console.warn("[LinkAddon] link activation failed");
    } finally {
      if (generation === this.activationGeneration) this.pendingActivationRow = undefined;
    }
  }

  /**
   * Resolve and validate URI-bearing links at activation time. `undefined`
   * means an explicit host action; `null` means blocked.
   */
  private resolveActivationUri(
    link: ILink,
    event: MouseEvent,
    contextMenu = false,
  ): string | null | undefined {
    const target = link.activationTarget;
    if (!target) {
      console.warn("[LinkAddon] blocked link without an activation target");
      this.reportActivationBlocked(link, "missing-activation-target");
      return null;
    }
    if (target.kind === "host") return undefined;
    if (target.kind !== "uri") {
      console.warn("[LinkAddon] blocked invalid activation target");
      this.reportActivationBlocked(link, "invalid-activation-target");
      return null;
    }
    if (!contextMenu && !(event.ctrlKey || event.metaKey)) return null;

    let uri: string | null;
    try {
      uri = target.resolve();
    } catch {
      console.warn("[LinkAddon] URI resolution failed");
      this.reportActivationBlocked(link, "uri-resolution-failed");
      return null;
    }
    const allowedSchemes = this.urlOptions?.allowedSchemes ?? DEFAULT_ALLOWED_URI_SCHEMES;
    if (!uri || !isUriSchemeAllowed(uri, allowedSchemes)) {
      console.warn("[LinkAddon] blocked non-allowlisted URI scheme");
      this.reportActivationBlocked(link, "scheme-not-allowed");
      return null;
    }
    return uri;
  }

  private reportActivationBlocked(link: ILink, reason: LinkActivationBlockedReason): void {
    try {
      this.urlOptions?.onActivationBlocked?.({ provider: link.provider ?? "custom", reason });
    } catch (error) {
      console.error("[LinkAddon] activation-blocked callback failed", error);
    }
  }
}
