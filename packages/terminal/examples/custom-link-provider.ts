/**
 * Example: a custom link provider with accurate wide-character & grapheme
 * column mapping.
 *
 * Uses `bufferLineToRowText` and `rangeForLogicalTextSpan` so match ranges map
 * to exact terminal cell columns even when CJK wide characters or multi-codepoint
 * emoji precede the match on the same row.
 */

import {
  bufferLineToRowText,
  rangeForLogicalTextSpan,
  type ILink,
  type ILinkProvider,
  type Terminal,
} from "@termsplit/terminal";

const ISSUE_REF = /#(\d+)/g;

export class IssueLinkProvider implements ILinkProvider {
  constructor(
    private readonly terminal: Terminal,
    private readonly issueUrl: (n: string) => string,
  ) {}

  provideLinks(y: number, callback: (links: ILink[] | undefined) => void): void {
    const line = this.terminal.buffer.active.getLine(y);
    if (!line) {
      callback(undefined);
      return;
    }

    const rowText = bufferLineToRowText(line);
    const links: ILink[] = [];

    const segments = [
      {
        y,
        text: rowText.text,
        startIndex: 0,
        endIndex: rowText.text.length,
        columns: rowText.columns,
      },
    ];
    ISSUE_REF.lastIndex = 0;
    for (let m = ISSUE_REF.exec(rowText.text); m !== null; m = ISSUE_REF.exec(rowText.text)) {
      const range = rangeForLogicalTextSpan(segments, m.index, m.index + m[0].length);
      if (!range) continue;

      const url = this.issueUrl(m[1]);
      links.push({
        text: m[0],
        range,
        activationTarget: { kind: "uri", resolve: () => url },
        activate: (event, resolvedUri) => {
          if (!(event.ctrlKey || event.metaKey)) return;
          window.open(resolvedUri ?? url, "_blank", "noopener,noreferrer");
        },
      });
    }

    callback(links.length > 0 ? links : undefined);
  }
}
