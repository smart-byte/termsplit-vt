import { expect, test } from "vitest";
import { VtEngine } from "../lib/vt-engine";

test("the packaged VT projects a wrapped wide-character SpacerHead as width 1", async () => {
  const engine = await VtEngine.load();
  const vt = engine.createTerminal(4, 3);
  try {
    vt.write("abc界");
    expect(vt.getLine(0)![3].width).toBe(1);
    expect(vt.getLine(1)![0].width).toBe(2);
    expect(vt.getLine(1)![1].width).toBe(0);
  } finally {
    vt.free();
  }
});

test("the packaged VT preserves a grapheme and its link on the same cell", async () => {
  const engine = await VtEngine.load();
  const vt = engine.createTerminal(8, 2);
  try {
    vt.write("\x1b]8;;https://example.test\x1b\\e\u0301x\x1b]8;;\x1b\\y");
    const [marked, linked, plain] = vt.getLine(0)!;
    expect(marked).toMatchObject({ width: 1, grapheme_len: 1 });
    expect(marked.hyperlink_id).toBeGreaterThan(0);
    expect(vt.getHyperlinkUri(marked.hyperlink_id)).toBe("https://example.test");
    expect(linked).toMatchObject({ grapheme_len: 0, hyperlink_id: marked.hyperlink_id });
    expect(plain).toMatchObject({ grapheme_len: 0, hyperlink_id: 0 });
  } finally {
    vt.free();
  }
});
