/**
 * Ghostty-style sprite glyph drawing for terminal-art codepoints.
 *
 * Ghostty routes box/block/braille/powerline/legacy-computing characters
 * through a built-in sprite face before normal font fallback. This file ports
 * the high-impact pieces of that behavior to Canvas2D so bars and terminal art
 * are drawn from cell metrics instead of font side bearings.
 *
 * Adapted from https://github.com/ghostty-org/ghostty/tree/main/src/font/sprite/draw
 * (MIT, Copyright (c) 2024 Mitchell Hashimoto, Ghostty contributors; see NOTICE).
 */

const NONE = 0;
const LIGHT = 1;
const HEAVY = 2;
const DOUBLE = 3;

type LineStyle = typeof NONE | typeof LIGHT | typeof HEAVY | typeof DOUBLE;
type LineSpec = readonly [up: LineStyle, right: LineStyle, down: LineStyle, left: LineStyle];
type BranchCorner = "tl" | "tr" | "bl" | "br";

interface BranchNodeSpec {
  up?: boolean;
  right?: boolean;
  down?: boolean;
  left?: boolean;
  filled?: boolean;
}

interface SpriteMetrics {
  x: number;
  y: number;
  width: number;
  height: number;
  boxThickness: number;
  devicePixelRatio: number;
}

/**
 * Box-line and decoration thickness: about 1/16 of the cell height, rounded
 * to whole device pixels so a line keeps its weight wherever it lands at a
 * fractional device pixel ratio. Integer ratios get today's CSS-pixel value.
 */
export function lineThickness(height: number, devicePixelRatio: number): number {
  const scale = devicePixelRatio || 1;
  return Math.max(1, Math.round(Math.max(1, Math.floor(height / 16)) * scale)) / scale;
}

export function fillRectSnapped(
  ctx: CanvasRenderingContext2D,
  devicePixelRatio: number,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  if (width <= 0 || height <= 0) return;

  const scale = devicePixelRatio || 1;
  const x1 = Math.round(x * scale) / scale;
  const y1 = Math.round(y * scale) / scale;
  const x2 = Math.round((x + width) * scale) / scale;
  const y2 = Math.round((y + height) * scale) / scale;
  const snappedWidth = x2 - x1;
  const snappedHeight = y2 - y1;

  if (snappedWidth > 0 && snappedHeight > 0) {
    ctx.fillRect(x1, y1, snappedWidth, snappedHeight);
  }
}

/**
 * Device-pixel-snapped clearRect — the transparent analog of fillRectSnapped.
 * Used to erase a background region to fully transparent (alpha 0) so the
 * themed DOM behind an alpha:true canvas shows through, instead of painting an
 * opaque background fill.
 */
export function clearRectSnapped(
  ctx: CanvasRenderingContext2D,
  devicePixelRatio: number,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  if (width <= 0 || height <= 0) return;

  const scale = devicePixelRatio || 1;
  const x1 = Math.round(x * scale) / scale;
  const y1 = Math.round(y * scale) / scale;
  const x2 = Math.round((x + width) * scale) / scale;
  const y2 = Math.round((y + height) * scale) / scale;
  const snappedWidth = x2 - x1;
  const snappedHeight = y2 - y1;

  if (snappedWidth > 0 && snappedHeight > 0) {
    ctx.clearRect(x1, y1, snappedWidth, snappedHeight);
  }
}

export function drawSpriteGlyph(
  ctx: CanvasRenderingContext2D,
  codepoint: number,
  x: number,
  y: number,
  width: number,
  height: number,
  devicePixelRatio: number,
): boolean {
  const metrics: SpriteMetrics = {
    x,
    y,
    width,
    height,
    boxThickness: lineThickness(height, devicePixelRatio),
    devicePixelRatio,
  };

  if (codepoint >= 0x2580 && codepoint <= 0x259f) {
    return drawWithSpriteStrokeColor(ctx, () => {
      drawBlockElement(ctx, codepoint, metrics);
      return true;
    });
  }

  if (codepoint >= 0x2800 && codepoint <= 0x28ff) {
    return drawWithSpriteStrokeColor(ctx, () => {
      drawBraille(ctx, codepoint, metrics);
      return true;
    });
  }

  if (codepoint >= 0x2500 && codepoint <= 0x257f) {
    return drawWithSpriteStrokeColor(ctx, () => drawBoxDrawing(ctx, codepoint, metrics));
  }

  if (codepoint >= 0xe0b0 && codepoint <= 0xe0d4) {
    return drawWithSpriteStrokeColor(ctx, () => drawPowerline(ctx, codepoint, metrics));
  }

  if (codepoint >= 0xf5d0 && codepoint <= 0xf60d) {
    return drawWithSpriteStrokeColor(ctx, () => drawBranch(ctx, codepoint, metrics));
  }

  if (
    (codepoint >= 0x25e2 && codepoint <= 0x25e5) ||
    (codepoint >= 0x25f8 && codepoint <= 0x25fa) ||
    codepoint === 0x25ff
  ) {
    return drawWithSpriteStrokeColor(ctx, () => {
      drawGeometricShape(ctx, codepoint, metrics);
      return true;
    });
  }

  if (codepoint >= 0x1fb00 && codepoint <= 0x1fb9f) {
    return drawWithSpriteStrokeColor(ctx, () => drawLegacyComputing(ctx, codepoint, metrics));
  }

  const eighths = OCTANTS.get(codepoint);
  if (eighths === undefined) return false;
  drawEighths(ctx, eighths, metrics);
  return true;
}

function drawWithSpriteStrokeColor(ctx: CanvasRenderingContext2D, draw: () => boolean): boolean {
  const previousStrokeStyle = ctx.strokeStyle;
  ctx.strokeStyle = ctx.fillStyle;
  try {
    return draw();
  } finally {
    ctx.strokeStyle = previousStrokeStyle;
  }
}

function rect(
  ctx: CanvasRenderingContext2D,
  m: SpriteMetrics,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  fillRectSnapped(ctx, m.devicePixelRatio, m.x + x, m.y + y, width, height);
}

function withAlpha(ctx: CanvasRenderingContext2D, alpha: number, draw: () => void): void {
  if (alpha >= 1) {
    draw();
    return;
  }
  const previous = ctx.globalAlpha;
  ctx.globalAlpha = previous * alpha;
  draw();
  ctx.globalAlpha = previous;
}

function satSub(a: number, b: number): number {
  return Math.max(0, a - b);
}

function fractionMin(fraction: number, size: number): number {
  return size - Math.round((1 - fraction) * size);
}

function fractionMax(fraction: number, size: number): number {
  return Math.round(fraction * size);
}

function fillFraction(
  ctx: CanvasRenderingContext2D,
  m: SpriteMetrics,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
): void {
  const scale = m.devicePixelRatio || 1;
  const left = fractionMin(x0, m.width * scale) / scale;
  const top = fractionMin(y0, m.height * scale) / scale;
  const right = fractionMax(x1, m.width * scale) / scale;
  const bottom = fractionMax(y1, m.height * scale) / scale;
  rect(ctx, m, left, top, right - left, bottom - top);
}

function drawAlignedBlock(
  ctx: CanvasRenderingContext2D,
  m: SpriteMetrics,
  horizontal: "left" | "right" | "center",
  vertical: "top" | "bottom" | "middle",
  widthFraction: number,
  heightFraction: number,
  alpha = 1,
): void {
  const scale = m.devicePixelRatio || 1;
  const blockWidth = Math.round(m.width * widthFraction * scale) / scale;
  const blockHeight = Math.round(m.height * heightFraction * scale) / scale;
  const blockX =
    horizontal === "left"
      ? 0
      : horizontal === "right"
        ? m.width - blockWidth
        : (m.width - blockWidth) / 2;
  const blockY =
    vertical === "top"
      ? 0
      : vertical === "bottom"
        ? m.height - blockHeight
        : (m.height - blockHeight) / 2;

  withAlpha(ctx, alpha, () => rect(ctx, m, blockX, blockY, blockWidth, blockHeight));
}

function drawBlockElement(ctx: CanvasRenderingContext2D, cp: number, m: SpriteMetrics): void {
  const eighth = 0.125;
  const quarter = 0.25;
  const threeEighths = 0.375;
  const half = 0.5;
  const fiveEighths = 0.625;
  const threeQuarters = 0.75;
  const sevenEighths = 0.875;

  switch (cp) {
    case 0x2580:
      return drawAlignedBlock(ctx, m, "center", "top", 1, half);
    case 0x2581:
      return drawAlignedBlock(ctx, m, "center", "bottom", 1, eighth);
    case 0x2582:
      return drawAlignedBlock(ctx, m, "center", "bottom", 1, quarter);
    case 0x2583:
      return drawAlignedBlock(ctx, m, "center", "bottom", 1, threeEighths);
    case 0x2584:
      return drawAlignedBlock(ctx, m, "center", "bottom", 1, half);
    case 0x2585:
      return drawAlignedBlock(ctx, m, "center", "bottom", 1, fiveEighths);
    case 0x2586:
      return drawAlignedBlock(ctx, m, "center", "bottom", 1, threeQuarters);
    case 0x2587:
      return drawAlignedBlock(ctx, m, "center", "bottom", 1, sevenEighths);
    case 0x2588:
      return rect(ctx, m, 0, 0, m.width, m.height);
    case 0x2589:
      return drawAlignedBlock(ctx, m, "left", "middle", sevenEighths, 1);
    case 0x258a:
      return drawAlignedBlock(ctx, m, "left", "middle", threeQuarters, 1);
    case 0x258b:
      return drawAlignedBlock(ctx, m, "left", "middle", fiveEighths, 1);
    case 0x258c:
      return drawAlignedBlock(ctx, m, "left", "middle", half, 1);
    case 0x258d:
      return drawAlignedBlock(ctx, m, "left", "middle", threeEighths, 1);
    case 0x258e:
      return drawAlignedBlock(ctx, m, "left", "middle", quarter, 1);
    case 0x258f:
      return drawAlignedBlock(ctx, m, "left", "middle", eighth, 1);
    case 0x2590:
      return drawAlignedBlock(ctx, m, "right", "middle", half, 1);
    case 0x2591:
      return withAlpha(ctx, 0x40 / 0xff, () => rect(ctx, m, 0, 0, m.width, m.height));
    case 0x2592:
      return withAlpha(ctx, 0x80 / 0xff, () => rect(ctx, m, 0, 0, m.width, m.height));
    case 0x2593:
      return withAlpha(ctx, 0xc0 / 0xff, () => rect(ctx, m, 0, 0, m.width, m.height));
    case 0x2594:
      return drawAlignedBlock(ctx, m, "center", "top", 1, eighth);
    case 0x2595:
      return drawAlignedBlock(ctx, m, "right", "middle", eighth, 1);
    case 0x2596:
      return fillFraction(ctx, m, 0, half, half, 1);
    case 0x2597:
      return fillFraction(ctx, m, half, 1, half, 1);
    case 0x2598:
      return fillFraction(ctx, m, 0, half, 0, half);
    case 0x2599:
      fillFraction(ctx, m, 0, half, 0, half);
      fillFraction(ctx, m, 0, half, half, 1);
      return fillFraction(ctx, m, half, 1, half, 1);
    case 0x259a:
      fillFraction(ctx, m, 0, half, 0, half);
      return fillFraction(ctx, m, half, 1, half, 1);
    case 0x259b:
      fillFraction(ctx, m, 0, half, 0, half);
      fillFraction(ctx, m, half, 1, 0, half);
      return fillFraction(ctx, m, 0, half, half, 1);
    case 0x259c:
      fillFraction(ctx, m, 0, half, 0, half);
      fillFraction(ctx, m, half, 1, 0, half);
      return fillFraction(ctx, m, half, 1, half, 1);
    case 0x259d:
      return fillFraction(ctx, m, half, 1, 0, half);
    case 0x259e:
      fillFraction(ctx, m, half, 1, 0, half);
      return fillFraction(ctx, m, 0, half, half, 1);
    case 0x259f:
      fillFraction(ctx, m, half, 1, 0, half);
      fillFraction(ctx, m, 0, half, half, 1);
      return fillFraction(ctx, m, half, 1, half, 1);
  }
}

function drawBraille(ctx: CanvasRenderingContext2D, cp: number, m: SpriteMetrics): void {
  const width = Math.round(m.width);
  const height = Math.round(m.height);
  let dot = Math.min(Math.floor(width / 4), Math.floor(height / 8));
  let xSpacing = Math.floor(width / 4);
  let ySpacing = Math.floor(height / 8);
  let xMargin = Math.floor(xSpacing / 2);
  let yMargin = Math.floor(ySpacing / 2);

  let xPxLeft = width - 2 * xMargin - xSpacing - 2 * dot;
  let yPxLeft = height - 2 * yMargin - 3 * ySpacing - 4 * dot;

  if (xPxLeft >= 2 && yPxLeft >= 4 && dot === 0) {
    dot += 1;
    xPxLeft -= 2;
    yPxLeft -= 4;
  }
  if (xPxLeft >= 2 && xMargin === 0) {
    xMargin += 1;
    xPxLeft -= 2;
  }
  if (yPxLeft >= 2 && yMargin === 0) {
    yMargin += 1;
    yPxLeft -= 2;
  }
  if (xPxLeft >= 1) {
    xSpacing += 1;
    xPxLeft -= 1;
  }
  if (yPxLeft >= 3) {
    ySpacing += 1;
    yPxLeft -= 3;
  }
  if (xPxLeft >= 2) {
    xMargin += 1;
    xPxLeft -= 2;
  }
  if (yPxLeft >= 2) {
    yMargin += 1;
    yPxLeft -= 2;
  }
  if (xPxLeft >= 2 && yPxLeft >= 4) {
    dot += 1;
  }

  if (dot <= 0) return;

  const xs = [xMargin, xMargin + dot + xSpacing];
  const ys = [
    yMargin,
    yMargin + dot + ySpacing,
    yMargin + 2 * (dot + ySpacing),
    yMargin + 3 * (dot + ySpacing),
  ];
  const pattern = cp & 0xff;
  const drawDot = (col: 0 | 1, row: 0 | 1 | 2 | 3) => rect(ctx, m, xs[col], ys[row], dot, dot);

  if (pattern & 0x01) drawDot(0, 0);
  if (pattern & 0x02) drawDot(0, 1);
  if (pattern & 0x04) drawDot(0, 2);
  if (pattern & 0x40) drawDot(0, 3);
  if (pattern & 0x08) drawDot(1, 0);
  if (pattern & 0x10) drawDot(1, 1);
  if (pattern & 0x20) drawDot(1, 2);
  if (pattern & 0x80) drawDot(1, 3);
}

// Eighths of a cell count along the rows from the upper left: bit n is eighth n + 1. The octants from
// U+1CD00 have every pattern in ascending order, except these, which other block characters draw.
const OTHER_BLOCKS = [
  0, 1, 2, 3, 5, 10, 15, 20, 40, 63, 64, 80, 85, 90, 95, 128, 160, 165, 170, 175, 192, 240, 245,
  250, 252, 255,
];
const OCTANTS = new Map<number, number>([
  [0x1cea0, 128],
  [0x1cea3, 64],
  [0x1cea8, 1],
  [0x1ceab, 2],
  [0x1fbe6, 20],
  [0x1fbe7, 40],
  ...Array.from({ length: 256 }, (_, bits) => bits)
    .filter((bits) => !OTHER_BLOCKS.includes(bits))
    .map((bits, i): [number, number] => [0x1cd00 + i, bits]),
]);

function drawEighths(ctx: CanvasRenderingContext2D, bits: number, m: SpriteMetrics): void {
  for (let row = 0; row < 4; row++) {
    const pair = (bits >> (2 * row)) & 3;
    if (pair) fillFraction(ctx, m, pair & 1 ? 0 : 0.5, pair & 2 ? 1 : 0.5, row / 4, (row + 1) / 4);
  }
}

function drawSextant(ctx: CanvasRenderingContext2D, cp: number, m: SpriteMetrics): void {
  const idx = cp - 0x1fb00;
  const bits = idx + Math.floor(idx / 0x14) + 1;
  const half = 0.5;
  const third = 1 / 3;
  const twoThirds = 2 / 3;

  if (bits & 0x01) fillFraction(ctx, m, 0, half, 0, third);
  if (bits & 0x02) fillFraction(ctx, m, half, 1, 0, third);
  if (bits & 0x04) fillFraction(ctx, m, 0, half, third, twoThirds);
  if (bits & 0x08) fillFraction(ctx, m, half, 1, third, twoThirds);
  if (bits & 0x10) fillFraction(ctx, m, 0, half, twoThirds, 1);
  if (bits & 0x20) fillFraction(ctx, m, half, 1, twoThirds, 1);
}

function drawSmoothMosaic(ctx: CanvasRenderingContext2D, cp: number, m: SpriteMetrics): boolean {
  const pattern = SMOOTH_MOSAICS[cp];
  if (!pattern) return false;

  const filled = (row: number, col: number) => pattern[row][col] === "#";
  const points: [number, number][] = [];
  const upper = m.height / 3;
  const lower = (2 * m.height) / 3;
  const center = m.width / 2;

  const tl = filled(0, 0);
  const ul = filled(1, 0) && (!filled(0, 0) || !filled(2, 0));
  const ll = filled(2, 0) && (!filled(1, 0) || !filled(3, 0));
  const bl = filled(3, 0);
  const bc = filled(3, 1) && (!filled(3, 0) || !filled(3, 2));
  const br = filled(3, 2);
  const lr = filled(2, 2) && (!filled(3, 2) || !filled(1, 2));
  const ur = filled(1, 2) && (!filled(2, 2) || !filled(0, 2));
  const tr = filled(0, 2);
  const tc = filled(0, 1) && (!filled(0, 2) || !filled(0, 0));

  if (tl) points.push([0, 0]);
  if (ul) points.push([0, upper]);
  if (ll) points.push([0, lower]);
  if (bl) points.push([0, m.height]);
  if (bc) points.push([center, m.height]);
  if (br) points.push([m.width, m.height]);
  if (lr) points.push([m.width, lower]);
  if (ur) points.push([m.width, upper]);
  if (tr) points.push([m.width, 0]);
  if (tc) points.push([center, 0]);

  fillPolygon(ctx, m, points);
  return true;
}

const SMOOTH_MOSAICS: Record<number, readonly string[]> = {
  0x1fb3c: ["...", "...", "#..", "##."],
  0x1fb3d: ["...", "...", "#..", "###"],
  0x1fb3e: ["...", "#..", "#..", "##."],
  0x1fb3f: ["...", "#..", "##.", "###"],
  0x1fb40: ["#..", "#..", "##.", "##."],
  0x1fb41: [".##", "###", "###", "###"],
  0x1fb42: ["..#", "###", "###", "###"],
  0x1fb43: [".##", ".##", "###", "###"],
  0x1fb44: ["..#", ".##", "###", "###"],
  0x1fb45: [".##", ".##", ".##", "###"],
  0x1fb46: ["...", "..#", "###", "###"],
  0x1fb47: ["...", "...", "..#", ".##"],
  0x1fb48: ["...", "...", "..#", "###"],
  0x1fb49: ["...", "..#", "..#", ".##"],
  0x1fb4a: ["...", "..#", ".##", "###"],
  0x1fb4b: ["..#", "..#", ".##", ".##"],
  0x1fb4c: ["##.", "###", "###", "###"],
  0x1fb4d: ["#..", "###", "###", "###"],
  0x1fb4e: ["##.", "##.", "###", "###"],
  0x1fb4f: ["#..", "##.", "###", "###"],
  0x1fb50: ["##.", "##.", "##.", "###"],
  0x1fb51: ["...", "#..", "###", "###"],
  0x1fb52: ["###", "###", "###", ".##"],
  0x1fb53: ["###", "###", "###", "..#"],
  0x1fb54: ["###", "###", ".##", ".##"],
  0x1fb55: ["###", "###", ".##", "..#"],
  0x1fb56: ["###", ".##", ".##", ".##"],
  0x1fb57: ["##.", "#..", "...", "..."],
  0x1fb58: ["###", "#..", "...", "..."],
  0x1fb59: ["##.", "#..", "#..", "..."],
  0x1fb5a: ["###", "##.", "#..", "..."],
  0x1fb5b: ["##.", "##.", "#..", "#.."],
  0x1fb5c: ["###", "###", "#..", "..."],
  0x1fb5d: ["###", "###", "###", "##."],
  0x1fb5e: ["###", "###", "###", "#.."],
  0x1fb5f: ["###", "###", "##.", "##."],
  0x1fb60: ["###", "###", "##.", "#.."],
  0x1fb61: ["###", "##.", "##.", "##."],
  0x1fb62: [".##", "..#", "...", "..."],
  0x1fb63: ["###", "..#", "...", "..."],
  0x1fb64: [".##", "..#", "..#", "..."],
  0x1fb65: ["###", ".##", "..#", "..."],
  0x1fb66: [".##", ".##", "..#", "..#"],
  0x1fb67: ["###", "###", "..#", "..."],
};

function drawLegacyComputing(ctx: CanvasRenderingContext2D, cp: number, m: SpriteMetrics): boolean {
  if (cp >= 0x1fb00 && cp <= 0x1fb3b) {
    drawSextant(ctx, cp, m);
    return true;
  }

  if (cp >= 0x1fb3c && cp <= 0x1fb67) {
    return drawSmoothMosaic(ctx, cp, m);
  }

  if (cp >= 0x1fb70 && cp <= 0x1fb75) {
    const n = cp + 1 - 0x1fb70;
    fillFraction(ctx, m, n / 8, (n + 1) / 8, 0, 1);
    return true;
  }

  if (cp >= 0x1fb76 && cp <= 0x1fb7b) {
    const n = cp + 1 - 0x1fb76;
    fillFraction(ctx, m, 0, 1, n / 8, (n + 1) / 8);
    return true;
  }

  switch (cp) {
    case 0x1fb7c:
      drawAlignedBlock(ctx, m, "left", "middle", 0.125, 1);
      drawAlignedBlock(ctx, m, "center", "bottom", 1, 0.125);
      return true;
    case 0x1fb7d:
      drawAlignedBlock(ctx, m, "left", "middle", 0.125, 1);
      drawAlignedBlock(ctx, m, "center", "top", 1, 0.125);
      return true;
    case 0x1fb7e:
      drawAlignedBlock(ctx, m, "right", "middle", 0.125, 1);
      drawAlignedBlock(ctx, m, "center", "top", 1, 0.125);
      return true;
    case 0x1fb7f:
      drawAlignedBlock(ctx, m, "right", "middle", 0.125, 1);
      drawAlignedBlock(ctx, m, "center", "bottom", 1, 0.125);
      return true;
    case 0x1fb80:
      drawAlignedBlock(ctx, m, "center", "top", 1, 0.125);
      drawAlignedBlock(ctx, m, "center", "bottom", 1, 0.125);
      return true;
    case 0x1fb81:
      fillFraction(ctx, m, 0, 1, 0, 0.125);
      fillFraction(ctx, m, 0, 1, 0.25, 0.375);
      fillFraction(ctx, m, 0, 1, 0.5, 0.625);
      fillFraction(ctx, m, 0, 1, 0.875, 1);
      return true;
    case 0x1fb82:
      drawAlignedBlock(ctx, m, "center", "top", 1, 0.25);
      return true;
    case 0x1fb83:
      drawAlignedBlock(ctx, m, "center", "top", 1, 0.375);
      return true;
    case 0x1fb84:
      drawAlignedBlock(ctx, m, "center", "top", 1, 0.625);
      return true;
    case 0x1fb85:
      drawAlignedBlock(ctx, m, "center", "top", 1, 0.75);
      return true;
    case 0x1fb86:
      drawAlignedBlock(ctx, m, "center", "top", 1, 0.875);
      return true;
    case 0x1fb87:
      drawAlignedBlock(ctx, m, "right", "middle", 0.25, 1);
      return true;
    case 0x1fb88:
      drawAlignedBlock(ctx, m, "right", "middle", 0.375, 1);
      return true;
    case 0x1fb89:
      drawAlignedBlock(ctx, m, "right", "middle", 0.625, 1);
      return true;
    case 0x1fb8a:
      drawAlignedBlock(ctx, m, "right", "middle", 0.75, 1);
      return true;
    case 0x1fb8b:
      drawAlignedBlock(ctx, m, "right", "middle", 0.875, 1);
      return true;
    case 0x1fb8c:
      drawAlignedBlock(ctx, m, "left", "middle", 0.5, 1, 0x80 / 0xff);
      return true;
    case 0x1fb8d:
      drawAlignedBlock(ctx, m, "right", "middle", 0.5, 1, 0x80 / 0xff);
      return true;
    case 0x1fb8e:
      drawAlignedBlock(ctx, m, "center", "top", 1, 0.5, 0x80 / 0xff);
      return true;
    case 0x1fb8f:
      drawAlignedBlock(ctx, m, "center", "bottom", 1, 0.5, 0x80 / 0xff);
      return true;
    case 0x1fb90:
      withAlpha(ctx, 0x80 / 0xff, () => rect(ctx, m, 0, 0, m.width, m.height));
      return true;
    case 0x1fb91:
      withAlpha(ctx, 0x80 / 0xff, () => rect(ctx, m, 0, 0, m.width, m.height));
      drawAlignedBlock(ctx, m, "center", "top", 1, 0.5);
      return true;
    case 0x1fb92:
      withAlpha(ctx, 0x80 / 0xff, () => rect(ctx, m, 0, 0, m.width, m.height));
      drawAlignedBlock(ctx, m, "center", "bottom", 1, 0.5);
      return true;
    case 0x1fb94:
      withAlpha(ctx, 0x80 / 0xff, () => rect(ctx, m, 0, 0, m.width, m.height));
      drawAlignedBlock(ctx, m, "right", "middle", 0.5, 1);
      return true;
    case 0x1fb95:
      drawCheckerboard(ctx, m, 0);
      return true;
    case 0x1fb96:
      drawCheckerboard(ctx, m, 1);
      return true;
    case 0x1fb97:
      rect(ctx, m, 0, m.height / 4, m.width, m.height / 2);
      return true;
    case 0x1fb98:
      diagonalHatch(ctx, m, false);
      return true;
    case 0x1fb99:
      diagonalHatch(ctx, m, true);
      return true;
    case 0x1fb9a:
      edgeTriangle(ctx, m, "top");
      edgeTriangle(ctx, m, "bottom");
      return true;
    case 0x1fb9b:
      edgeTriangle(ctx, m, "left");
      edgeTriangle(ctx, m, "right");
      return true;
    case 0x1fb9c:
      withAlpha(ctx, 0x80 / 0xff, () => fillTriangle(ctx, m, [0, 0], [m.width, 0], [0, m.height]));
      return true;
    case 0x1fb9d:
      withAlpha(ctx, 0x80 / 0xff, () =>
        fillTriangle(ctx, m, [0, 0], [m.width, 0], [m.width, m.height]),
      );
      return true;
    case 0x1fb9e:
      withAlpha(ctx, 0x80 / 0xff, () =>
        fillTriangle(ctx, m, [m.width, 0], [m.width, m.height], [0, m.height]),
      );
      return true;
    case 0x1fb9f:
      withAlpha(ctx, 0x80 / 0xff, () =>
        fillTriangle(ctx, m, [0, 0], [0, m.height], [m.width, m.height]),
      );
      return true;
    default:
      return false;
  }
}

function diagonalHatch(ctx: CanvasRenderingContext2D, m: SpriteMetrics, flipped: boolean): void {
  const thickness = m.boxThickness;
  const lineCount = Math.max(1, Math.floor(m.width / (2 * thickness)));
  const stride = Math.max(thickness, Math.round(m.width / lineCount));

  for (let i = -lineCount; i <= lineCount; i++) {
    const offset = i * stride;
    const segment = clippedPositiveDiagonal(m.width, m.height, offset);
    if (!segment) continue;
    if (flipped) {
      strokeLine(
        ctx,
        m,
        m.width - segment[0][0],
        segment[0][1],
        m.width - segment[1][0],
        segment[1][1],
        thickness,
      );
    } else {
      strokeLine(ctx, m, segment[0][0], segment[0][1], segment[1][0], segment[1][1], thickness);
    }
  }
}

function clippedPositiveDiagonal(
  width: number,
  height: number,
  topOffset: number,
): readonly [readonly [number, number], readonly [number, number]] | null {
  if (topOffset < -width || topOffset > width) return null;

  if (topOffset < 0) {
    return [
      [0, (-topOffset * height) / width],
      [width + topOffset, height],
    ];
  }

  return [
    [topOffset, 0],
    [width, ((width - topOffset) * height) / width],
  ];
}

function edgeTriangle(
  ctx: CanvasRenderingContext2D,
  m: SpriteMetrics,
  edge: "top" | "right" | "bottom" | "left",
): void {
  switch (edge) {
    case "top":
      fillTriangle(ctx, m, [0, 0], [m.width, 0], [m.width / 2, m.height / 2]);
      return;
    case "right":
      fillTriangle(ctx, m, [m.width, 0], [m.width, m.height], [m.width / 2, m.height / 2]);
      return;
    case "bottom":
      fillTriangle(ctx, m, [0, m.height], [m.width, m.height], [m.width / 2, m.height / 2]);
      return;
    case "left":
      fillTriangle(ctx, m, [0, 0], [0, m.height], [m.width / 2, m.height / 2]);
      return;
  }
}

function drawCheckerboard(ctx: CanvasRenderingContext2D, m: SpriteMetrics, offset: 0 | 1): void {
  const tile = Math.max(1, m.boxThickness);
  for (let y = 0; y < m.height; y += tile) {
    for (let x = 0; x < m.width; x += tile) {
      if (((x / tile + y / tile + offset) & 1) === 0) {
        rect(ctx, m, x, y, Math.min(tile, m.width - x), Math.min(tile, m.height - y));
      }
    }
  }
}

function drawGeometricShape(ctx: CanvasRenderingContext2D, cp: number, m: SpriteMetrics): void {
  switch (cp) {
    case 0x25e2:
      return fillTriangle(ctx, m, [0, m.height], [m.width, m.height], [m.width, 0]);
    case 0x25e3:
      return fillTriangle(ctx, m, [0, 0], [0, m.height], [m.width, m.height]);
    case 0x25e4:
      return fillTriangle(ctx, m, [0, 0], [0, m.height], [m.width, 0]);
    case 0x25e5:
      return fillTriangle(ctx, m, [0, 0], [m.width, m.height], [m.width, 0]);
    case 0x25f8:
      return strokeTriangle(ctx, m, [0, 0], [0, m.height], [m.width, 0]);
    case 0x25f9:
      return strokeTriangle(ctx, m, [0, 0], [m.width, m.height], [m.width, 0]);
    case 0x25fa:
      return strokeTriangle(ctx, m, [0, 0], [0, m.height], [m.width, m.height]);
    case 0x25ff:
      return strokeTriangle(ctx, m, [0, m.height], [m.width, m.height], [m.width, 0]);
  }
}

function hline(
  ctx: CanvasRenderingContext2D,
  m: SpriteMetrics,
  x1: number,
  x2: number,
  y: number,
  thickness: number,
): void {
  rect(ctx, m, x1, y, x2 - x1, thickness);
}

function vline(
  ctx: CanvasRenderingContext2D,
  m: SpriteMetrics,
  y1: number,
  y2: number,
  x: number,
  thickness: number,
): void {
  rect(ctx, m, x, y1, thickness, y2 - y1);
}

function drawBoxDrawing(ctx: CanvasRenderingContext2D, cp: number, m: SpriteMetrics): boolean {
  const light = m.boxThickness;
  const heavy = light * 2;

  switch (cp) {
    case 0x2504:
      dashHorizontal(ctx, m, 3, light, Math.max(4, light));
      return true;
    case 0x2505:
      dashHorizontal(ctx, m, 3, heavy, Math.max(4, light));
      return true;
    case 0x2506:
      dashVertical(ctx, m, 3, light, Math.max(4, light));
      return true;
    case 0x2507:
      dashVertical(ctx, m, 3, heavy, Math.max(4, light));
      return true;
    case 0x2508:
      dashHorizontal(ctx, m, 4, light, Math.max(4, light));
      return true;
    case 0x2509:
      dashHorizontal(ctx, m, 4, heavy, Math.max(4, light));
      return true;
    case 0x250a:
      dashVertical(ctx, m, 4, light, Math.max(4, light));
      return true;
    case 0x250b:
      dashVertical(ctx, m, 4, heavy, Math.max(4, light));
      return true;
    case 0x254c:
      dashHorizontal(ctx, m, 2, light, light);
      return true;
    case 0x254d:
      dashHorizontal(ctx, m, 2, heavy, light);
      return true;
    case 0x254e:
      dashVertical(ctx, m, 2, light, heavy);
      return true;
    case 0x254f:
      dashVertical(ctx, m, 2, heavy, heavy);
      return true;
    case 0x256d:
      roundedCorner(ctx, m, "br", light);
      return true;
    case 0x256e:
      roundedCorner(ctx, m, "bl", light);
      return true;
    case 0x256f:
      roundedCorner(ctx, m, "tl", light);
      return true;
    case 0x2570:
      roundedCorner(ctx, m, "tr", light);
      return true;
    case 0x2571:
      diagonalUpperRightToLowerLeft(ctx, m, light);
      return true;
    case 0x2572:
      diagonalUpperLeftToLowerRight(ctx, m, light);
      return true;
    case 0x2573:
      diagonalUpperRightToLowerLeft(ctx, m, light);
      diagonalUpperLeftToLowerRight(ctx, m, light);
      return true;
  }

  const spec = boxLineSpec(cp);
  if (!spec) return false;
  drawLinesChar(ctx, m, spec);
  return true;
}

function boxLineSpec(cp: number): LineSpec | null {
  switch (cp) {
    case 0x2500:
      return [NONE, LIGHT, NONE, LIGHT];
    case 0x2501:
      return [NONE, HEAVY, NONE, HEAVY];
    case 0x2502:
      return [LIGHT, NONE, LIGHT, NONE];
    case 0x2503:
      return [HEAVY, NONE, HEAVY, NONE];
    case 0x250c:
      return [NONE, LIGHT, LIGHT, NONE];
    case 0x250d:
      return [NONE, HEAVY, LIGHT, NONE];
    case 0x250e:
      return [NONE, LIGHT, HEAVY, NONE];
    case 0x250f:
      return [NONE, HEAVY, HEAVY, NONE];
    case 0x2510:
      return [NONE, NONE, LIGHT, LIGHT];
    case 0x2511:
      return [NONE, NONE, LIGHT, HEAVY];
    case 0x2512:
      return [NONE, NONE, HEAVY, LIGHT];
    case 0x2513:
      return [NONE, NONE, HEAVY, HEAVY];
    case 0x2514:
      return [LIGHT, LIGHT, NONE, NONE];
    case 0x2515:
      return [LIGHT, HEAVY, NONE, NONE];
    case 0x2516:
      return [HEAVY, LIGHT, NONE, NONE];
    case 0x2517:
      return [HEAVY, HEAVY, NONE, NONE];
    case 0x2518:
      return [LIGHT, NONE, NONE, LIGHT];
    case 0x2519:
      return [LIGHT, NONE, NONE, HEAVY];
    case 0x251a:
      return [HEAVY, NONE, NONE, LIGHT];
    case 0x251b:
      return [HEAVY, NONE, NONE, HEAVY];
    case 0x251c:
      return [LIGHT, LIGHT, LIGHT, NONE];
    case 0x251d:
      return [LIGHT, HEAVY, LIGHT, NONE];
    case 0x251e:
      return [HEAVY, LIGHT, LIGHT, NONE];
    case 0x251f:
      return [LIGHT, LIGHT, HEAVY, NONE];
    case 0x2520:
      return [HEAVY, LIGHT, HEAVY, NONE];
    case 0x2521:
      return [HEAVY, HEAVY, LIGHT, NONE];
    case 0x2522:
      return [LIGHT, HEAVY, HEAVY, NONE];
    case 0x2523:
      return [HEAVY, HEAVY, HEAVY, NONE];
    case 0x2524:
      return [LIGHT, NONE, LIGHT, LIGHT];
    case 0x2525:
      return [LIGHT, NONE, LIGHT, HEAVY];
    case 0x2526:
      return [HEAVY, NONE, LIGHT, LIGHT];
    case 0x2527:
      return [LIGHT, NONE, HEAVY, LIGHT];
    case 0x2528:
      return [HEAVY, NONE, HEAVY, LIGHT];
    case 0x2529:
      return [HEAVY, NONE, LIGHT, HEAVY];
    case 0x252a:
      return [LIGHT, NONE, HEAVY, HEAVY];
    case 0x252b:
      return [HEAVY, NONE, HEAVY, HEAVY];
    case 0x252c:
      return [NONE, LIGHT, LIGHT, LIGHT];
    case 0x252d:
      return [NONE, LIGHT, LIGHT, HEAVY];
    case 0x252e:
      return [NONE, HEAVY, LIGHT, LIGHT];
    case 0x252f:
      return [NONE, HEAVY, LIGHT, HEAVY];
    case 0x2530:
      return [NONE, LIGHT, HEAVY, LIGHT];
    case 0x2531:
      return [NONE, LIGHT, HEAVY, HEAVY];
    case 0x2532:
      return [NONE, HEAVY, HEAVY, LIGHT];
    case 0x2533:
      return [NONE, HEAVY, HEAVY, HEAVY];
    case 0x2534:
      return [LIGHT, LIGHT, NONE, LIGHT];
    case 0x2535:
      return [LIGHT, LIGHT, NONE, HEAVY];
    case 0x2536:
      return [LIGHT, HEAVY, NONE, LIGHT];
    case 0x2537:
      return [LIGHT, HEAVY, NONE, HEAVY];
    case 0x2538:
      return [HEAVY, LIGHT, NONE, LIGHT];
    case 0x2539:
      return [HEAVY, LIGHT, NONE, HEAVY];
    case 0x253a:
      return [HEAVY, HEAVY, NONE, LIGHT];
    case 0x253b:
      return [HEAVY, HEAVY, NONE, HEAVY];
    case 0x253c:
      return [LIGHT, LIGHT, LIGHT, LIGHT];
    case 0x253d:
      return [LIGHT, LIGHT, LIGHT, HEAVY];
    case 0x253e:
      return [LIGHT, HEAVY, LIGHT, LIGHT];
    case 0x253f:
      return [LIGHT, HEAVY, LIGHT, HEAVY];
    case 0x2540:
      return [HEAVY, LIGHT, LIGHT, LIGHT];
    case 0x2541:
      return [LIGHT, LIGHT, HEAVY, LIGHT];
    case 0x2542:
      return [HEAVY, LIGHT, HEAVY, LIGHT];
    case 0x2543:
      return [HEAVY, LIGHT, LIGHT, HEAVY];
    case 0x2544:
      return [HEAVY, HEAVY, LIGHT, LIGHT];
    case 0x2545:
      return [LIGHT, LIGHT, HEAVY, HEAVY];
    case 0x2546:
      return [LIGHT, HEAVY, HEAVY, LIGHT];
    case 0x2547:
      return [HEAVY, HEAVY, LIGHT, HEAVY];
    case 0x2548:
      return [LIGHT, HEAVY, HEAVY, HEAVY];
    case 0x2549:
      return [HEAVY, LIGHT, HEAVY, HEAVY];
    case 0x254a:
      return [HEAVY, HEAVY, HEAVY, LIGHT];
    case 0x254b:
      return [HEAVY, HEAVY, HEAVY, HEAVY];
    case 0x2550:
      return [NONE, DOUBLE, NONE, DOUBLE];
    case 0x2551:
      return [DOUBLE, NONE, DOUBLE, NONE];
    case 0x2552:
      return [NONE, DOUBLE, LIGHT, NONE];
    case 0x2553:
      return [NONE, LIGHT, DOUBLE, NONE];
    case 0x2554:
      return [NONE, DOUBLE, DOUBLE, NONE];
    case 0x2555:
      return [NONE, NONE, LIGHT, DOUBLE];
    case 0x2556:
      return [NONE, NONE, DOUBLE, LIGHT];
    case 0x2557:
      return [NONE, NONE, DOUBLE, DOUBLE];
    case 0x2558:
      return [LIGHT, DOUBLE, NONE, NONE];
    case 0x2559:
      return [DOUBLE, LIGHT, NONE, NONE];
    case 0x255a:
      return [DOUBLE, DOUBLE, NONE, NONE];
    case 0x255b:
      return [LIGHT, NONE, NONE, DOUBLE];
    case 0x255c:
      return [DOUBLE, NONE, NONE, LIGHT];
    case 0x255d:
      return [DOUBLE, NONE, NONE, DOUBLE];
    case 0x255e:
      return [LIGHT, DOUBLE, LIGHT, NONE];
    case 0x255f:
      return [DOUBLE, LIGHT, DOUBLE, NONE];
    case 0x2560:
      return [DOUBLE, DOUBLE, DOUBLE, NONE];
    case 0x2561:
      return [LIGHT, NONE, LIGHT, DOUBLE];
    case 0x2562:
      return [DOUBLE, NONE, DOUBLE, LIGHT];
    case 0x2563:
      return [DOUBLE, NONE, DOUBLE, DOUBLE];
    case 0x2564:
      return [NONE, DOUBLE, LIGHT, DOUBLE];
    case 0x2565:
      return [NONE, LIGHT, DOUBLE, LIGHT];
    case 0x2566:
      return [NONE, DOUBLE, DOUBLE, DOUBLE];
    case 0x2567:
      return [LIGHT, DOUBLE, NONE, DOUBLE];
    case 0x2568:
      return [DOUBLE, LIGHT, NONE, LIGHT];
    case 0x2569:
      return [DOUBLE, DOUBLE, NONE, DOUBLE];
    case 0x256a:
      return [LIGHT, DOUBLE, LIGHT, DOUBLE];
    case 0x256b:
      return [DOUBLE, LIGHT, DOUBLE, LIGHT];
    case 0x256c:
      return [DOUBLE, DOUBLE, DOUBLE, DOUBLE];
    case 0x2574:
      return [NONE, NONE, NONE, LIGHT];
    case 0x2575:
      return [LIGHT, NONE, NONE, NONE];
    case 0x2576:
      return [NONE, LIGHT, NONE, NONE];
    case 0x2577:
      return [NONE, NONE, LIGHT, NONE];
    case 0x2578:
      return [NONE, NONE, NONE, HEAVY];
    case 0x2579:
      return [HEAVY, NONE, NONE, NONE];
    case 0x257a:
      return [NONE, HEAVY, NONE, NONE];
    case 0x257b:
      return [NONE, NONE, HEAVY, NONE];
    case 0x257c:
      return [NONE, HEAVY, NONE, LIGHT];
    case 0x257d:
      return [LIGHT, NONE, HEAVY, NONE];
    case 0x257e:
      return [NONE, LIGHT, NONE, HEAVY];
    case 0x257f:
      return [HEAVY, NONE, LIGHT, NONE];
    default:
      return null;
  }
}

function drawLinesChar(ctx: CanvasRenderingContext2D, m: SpriteMetrics, lines: LineSpec): void {
  const [up, right, down, left] = lines;
  const lightPx = m.boxThickness;
  const heavyPx = lightPx * 2;

  const hLightTop = Math.floor(satSub(m.height, lightPx) / 2);
  const hLightBottom = hLightTop + lightPx;
  const hHeavyTop = Math.floor(satSub(m.height, heavyPx) / 2);
  const hHeavyBottom = hHeavyTop + heavyPx;
  const hDoubleTop = satSub(hLightTop, lightPx);
  const hDoubleBottom = hLightBottom + lightPx;

  const vLightLeft = Math.floor(satSub(m.width, lightPx) / 2);
  const vLightRight = vLightLeft + lightPx;
  const vHeavyLeft = Math.floor(satSub(m.width, heavyPx) / 2);
  const vHeavyRight = vHeavyLeft + heavyPx;
  const vDoubleLeft = satSub(vLightLeft, lightPx);
  const vDoubleRight = vLightRight + lightPx;

  if (up === NONE && down === NONE && left === right && left !== NONE) {
    drawStraightHorizontalLine(
      ctx,
      m,
      left,
      hLightTop,
      hLightBottom,
      hHeavyTop,
      hHeavyBottom,
      hDoubleTop,
      hDoubleBottom,
    );
    return;
  }

  if (left === NONE && right === NONE && up === down && up !== NONE) {
    drawStraightVerticalLine(
      ctx,
      m,
      up,
      vLightLeft,
      vLightRight,
      vHeavyLeft,
      vHeavyRight,
      vDoubleLeft,
      vDoubleRight,
    );
    return;
  }

  const upBottom =
    left === HEAVY || right === HEAVY
      ? hHeavyBottom
      : left !== right || down === up
        ? left === DOUBLE || right === DOUBLE
          ? hDoubleBottom
          : hLightBottom
        : left === NONE && right === NONE
          ? hLightBottom
          : hLightTop;

  const downTop =
    left === HEAVY || right === HEAVY
      ? hHeavyTop
      : left !== right || up === down
        ? left === DOUBLE || right === DOUBLE
          ? hDoubleTop
          : hLightTop
        : left === NONE && right === NONE
          ? hLightTop
          : hLightBottom;

  const leftRight =
    up === HEAVY || down === HEAVY
      ? vHeavyRight
      : up !== down || left === right
        ? up === DOUBLE || down === DOUBLE
          ? vDoubleRight
          : vLightRight
        : up === NONE && down === NONE
          ? vLightRight
          : vLightLeft;

  const rightLeft =
    up === HEAVY || down === HEAVY
      ? vHeavyLeft
      : up !== down || right === left
        ? up === DOUBLE || down === DOUBLE
          ? vDoubleLeft
          : vLightLeft
        : up === NONE && down === NONE
          ? vLightLeft
          : vLightRight;

  drawVerticalSegment(
    ctx,
    m,
    up,
    0,
    upBottom,
    vLightLeft,
    vLightRight,
    vHeavyLeft,
    vHeavyRight,
    vDoubleLeft,
    vDoubleRight,
    left,
    right,
    "up",
  );
  drawHorizontalSegment(
    ctx,
    m,
    right,
    rightLeft,
    m.width,
    hLightTop,
    hLightBottom,
    hHeavyTop,
    hHeavyBottom,
    hDoubleTop,
    hDoubleBottom,
    up,
    down,
    "right",
  );
  drawVerticalSegment(
    ctx,
    m,
    down,
    downTop,
    m.height,
    vLightLeft,
    vLightRight,
    vHeavyLeft,
    vHeavyRight,
    vDoubleLeft,
    vDoubleRight,
    left,
    right,
    "down",
  );
  drawHorizontalSegment(
    ctx,
    m,
    left,
    0,
    leftRight,
    hLightTop,
    hLightBottom,
    hHeavyTop,
    hHeavyBottom,
    hDoubleTop,
    hDoubleBottom,
    up,
    down,
    "left",
  );
}

function drawStraightHorizontalLine(
  ctx: CanvasRenderingContext2D,
  m: SpriteMetrics,
  style: LineStyle,
  lightTop: number,
  lightBottom: number,
  heavyTop: number,
  heavyBottom: number,
  doubleTop: number,
  doubleBottom: number,
): void {
  switch (style) {
    case LIGHT:
      hline(ctx, m, 0, m.width, lightTop, lightBottom - lightTop);
      return;
    case HEAVY:
      hline(ctx, m, 0, m.width, heavyTop, heavyBottom - heavyTop);
      return;
    case DOUBLE:
      hline(ctx, m, 0, m.width, doubleTop, lightTop - doubleTop);
      hline(ctx, m, 0, m.width, lightBottom, doubleBottom - lightBottom);
      return;
  }
}

function drawStraightVerticalLine(
  ctx: CanvasRenderingContext2D,
  m: SpriteMetrics,
  style: LineStyle,
  lightLeft: number,
  lightRight: number,
  heavyLeft: number,
  heavyRight: number,
  doubleLeft: number,
  doubleRight: number,
): void {
  switch (style) {
    case LIGHT:
      vline(ctx, m, 0, m.height, lightLeft, lightRight - lightLeft);
      return;
    case HEAVY:
      vline(ctx, m, 0, m.height, heavyLeft, heavyRight - heavyLeft);
      return;
    case DOUBLE:
      vline(ctx, m, 0, m.height, doubleLeft, lightLeft - doubleLeft);
      vline(ctx, m, 0, m.height, lightRight, doubleRight - lightRight);
      return;
  }
}

function drawVerticalSegment(
  ctx: CanvasRenderingContext2D,
  m: SpriteMetrics,
  style: LineStyle,
  y1: number,
  y2: number,
  lightLeft: number,
  lightRight: number,
  heavyLeft: number,
  heavyRight: number,
  doubleLeft: number,
  doubleRight: number,
  left: LineStyle,
  right: LineStyle,
  edge: "up" | "down",
): void {
  switch (style) {
    case LIGHT:
      return vline(ctx, m, y1, y2, lightLeft, lightRight - lightLeft);
    case HEAVY:
      return vline(ctx, m, y1, y2, heavyLeft, heavyRight - heavyLeft);
    case DOUBLE: {
      const lightTop = edge === "up" ? y2 : y1;
      const leftEdge = left === DOUBLE ? lightTop : y1;
      const rightEdge = right === DOUBLE ? lightTop : y1;
      if (edge === "up") {
        vline(ctx, m, 0, leftEdge, doubleLeft, lightLeft - doubleLeft);
        vline(ctx, m, 0, rightEdge, lightRight, doubleRight - lightRight);
      } else {
        vline(ctx, m, leftEdge, m.height, doubleLeft, lightLeft - doubleLeft);
        vline(ctx, m, rightEdge, m.height, lightRight, doubleRight - lightRight);
      }
    }
  }
}

function drawHorizontalSegment(
  ctx: CanvasRenderingContext2D,
  m: SpriteMetrics,
  style: LineStyle,
  x1: number,
  x2: number,
  lightTop: number,
  lightBottom: number,
  heavyTop: number,
  heavyBottom: number,
  doubleTop: number,
  doubleBottom: number,
  up: LineStyle,
  down: LineStyle,
  edge: "left" | "right",
): void {
  switch (style) {
    case LIGHT:
      return hline(ctx, m, x1, x2, lightTop, lightBottom - lightTop);
    case HEAVY:
      return hline(ctx, m, x1, x2, heavyTop, heavyBottom - heavyTop);
    case DOUBLE: {
      const upEdge = up === DOUBLE ? (edge === "left" ? x2 : x1) : x1;
      const downEdge = down === DOUBLE ? (edge === "left" ? x2 : x1) : x1;
      if (edge === "left") {
        hline(ctx, m, 0, upEdge, doubleTop, lightTop - doubleTop);
        hline(ctx, m, 0, downEdge, lightBottom, doubleBottom - lightBottom);
      } else {
        hline(ctx, m, upEdge, m.width, doubleTop, lightTop - doubleTop);
        hline(ctx, m, downEdge, m.width, lightBottom, doubleBottom - lightBottom);
      }
    }
  }
}

function roundedCorner(
  ctx: CanvasRenderingContext2D,
  m: SpriteMetrics,
  corner: "tl" | "tr" | "bl" | "br",
  thickness: number,
): void {
  const centerX = Math.floor(satSub(m.width, thickness) / 2) + thickness / 2;
  const centerY = Math.floor(satSub(m.height, thickness) / 2) + thickness / 2;
  const radius = Math.min(m.width, m.height) / 2;
  const control = radius * (((Math.SQRT2 - 1) * 4) / 3);

  ctx.save();
  ctx.lineWidth = thickness;
  ctx.lineCap = "butt";
  ctx.beginPath();

  switch (corner) {
    case "tl":
      ctx.moveTo(m.x + centerX, m.y);
      ctx.lineTo(m.x + centerX, m.y + centerY - radius);
      ctx.bezierCurveTo(
        m.x + centerX,
        m.y + centerY - radius + control,
        m.x + centerX - radius + control,
        m.y + centerY,
        m.x + centerX - radius,
        m.y + centerY,
      );
      ctx.lineTo(m.x, m.y + centerY);
      break;
    case "tr":
      ctx.moveTo(m.x + centerX, m.y);
      ctx.lineTo(m.x + centerX, m.y + centerY - radius);
      ctx.bezierCurveTo(
        m.x + centerX,
        m.y + centerY - radius + control,
        m.x + centerX + radius - control,
        m.y + centerY,
        m.x + centerX + radius,
        m.y + centerY,
      );
      ctx.lineTo(m.x + m.width, m.y + centerY);
      break;
    case "bl":
      ctx.moveTo(m.x + centerX, m.y + m.height);
      ctx.lineTo(m.x + centerX, m.y + centerY + radius);
      ctx.bezierCurveTo(
        m.x + centerX,
        m.y + centerY + radius - control,
        m.x + centerX - radius + control,
        m.y + centerY,
        m.x + centerX - radius,
        m.y + centerY,
      );
      ctx.lineTo(m.x, m.y + centerY);
      break;
    case "br":
      ctx.moveTo(m.x + centerX, m.y + m.height);
      ctx.lineTo(m.x + centerX, m.y + centerY + radius);
      ctx.bezierCurveTo(
        m.x + centerX,
        m.y + centerY + radius - control,
        m.x + centerX + radius - control,
        m.y + centerY,
        m.x + centerX + radius,
        m.y + centerY,
      );
      ctx.lineTo(m.x + m.width, m.y + centerY);
      break;
  }

  ctx.stroke();
  ctx.restore();
}

function diagonalUpperRightToLowerLeft(
  ctx: CanvasRenderingContext2D,
  m: SpriteMetrics,
  thickness: number,
): void {
  const slopeX = Math.min(1, m.width / m.height);
  const slopeY = Math.min(1, m.height / m.width);
  strokeLine(
    ctx,
    m,
    m.width + 0.5 * slopeX,
    -0.5 * slopeY,
    -0.5 * slopeX,
    m.height + 0.5 * slopeY,
    thickness,
  );
}

function diagonalUpperLeftToLowerRight(
  ctx: CanvasRenderingContext2D,
  m: SpriteMetrics,
  thickness: number,
): void {
  const slopeX = Math.min(1, m.width / m.height);
  const slopeY = Math.min(1, m.height / m.width);
  strokeLine(
    ctx,
    m,
    -0.5 * slopeX,
    -0.5 * slopeY,
    m.width + 0.5 * slopeX,
    m.height + 0.5 * slopeY,
    thickness,
  );
}

function dashHorizontal(
  ctx: CanvasRenderingContext2D,
  m: SpriteMetrics,
  count: number,
  thickness: number,
  desiredGap: number,
): void {
  if (m.width < count * 2) {
    return hline(ctx, m, 0, m.width, Math.floor(satSub(m.height, thickness) / 2), thickness);
  }

  const gapWidth = Math.min(desiredGap, Math.floor(m.width / (2 * count)));
  const totalDashWidth = m.width - count * gapWidth;
  const dashWidth = Math.floor(totalDashWidth / count);
  let remaining = totalDashWidth % count;
  const y = Math.floor(satSub(m.height, thickness) / 2);
  let x = Math.floor(gapWidth / 2);

  for (let i = 0; i < count; i++) {
    let x1 = x + dashWidth;
    if (remaining > 0) {
      remaining -= 1;
      x1 += 1;
    }
    hline(ctx, m, x, x1, y, thickness);
    x = x1 + gapWidth;
  }
}

function dashVertical(
  ctx: CanvasRenderingContext2D,
  m: SpriteMetrics,
  count: number,
  thickness: number,
  desiredGap: number,
): void {
  if (m.height < count * 2) {
    return vline(ctx, m, 0, m.height, Math.floor(satSub(m.width, thickness) / 2), thickness);
  }

  const gapHeight = Math.min(desiredGap, Math.floor(m.height / (2 * count)));
  const totalDashHeight = m.height - count * gapHeight;
  const dashHeight = Math.floor(totalDashHeight / count);
  let remaining = totalDashHeight % count;
  const x = Math.floor(satSub(m.width, thickness) / 2);
  let y = 0;

  for (let i = 0; i < count; i++) {
    let y1 = y + dashHeight;
    if (remaining > 0) {
      remaining -= 1;
      y1 += 1;
    }
    vline(ctx, m, y, y1, x, thickness);
    y = y1 + gapHeight;
  }
}

function strokeLine(
  ctx: CanvasRenderingContext2D,
  m: SpriteMetrics,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  thickness: number,
): void {
  ctx.save();
  ctx.lineWidth = thickness;
  ctx.lineCap = "butt";
  ctx.beginPath();
  ctx.moveTo(m.x + x1, m.y + y1);
  ctx.lineTo(m.x + x2, m.y + y2);
  ctx.stroke();
  ctx.restore();
}

function fillTriangle(
  ctx: CanvasRenderingContext2D,
  m: SpriteMetrics,
  p0: readonly [number, number],
  p1: readonly [number, number],
  p2: readonly [number, number],
): void {
  fillPolygon(ctx, m, [p0, p1, p2]);
}

function strokeTriangle(
  ctx: CanvasRenderingContext2D,
  m: SpriteMetrics,
  p0: readonly [number, number],
  p1: readonly [number, number],
  p2: readonly [number, number],
): void {
  ctx.save();
  ctx.lineWidth = m.boxThickness;
  ctx.lineCap = "butt";
  ctx.beginPath();
  ctx.moveTo(m.x + p0[0], m.y + p0[1]);
  ctx.lineTo(m.x + p1[0], m.y + p1[1]);
  ctx.lineTo(m.x + p2[0], m.y + p2[1]);
  ctx.closePath();
  ctx.stroke();
  ctx.restore();
}

function fillPolygon(
  ctx: CanvasRenderingContext2D,
  m: SpriteMetrics,
  points: readonly (readonly [number, number])[],
): void {
  if (points.length === 0) return;

  ctx.beginPath();
  ctx.moveTo(m.x + points[0][0], m.y + points[0][1]);
  for (const point of points.slice(1)) {
    ctx.lineTo(m.x + point[0], m.y + point[1]);
  }
  ctx.closePath();
  ctx.fill();
}

function drawBranch(ctx: CanvasRenderingContext2D, cp: number, m: SpriteMetrics): boolean {
  const light = m.boxThickness;
  switch (cp) {
    case 0xf5d0:
      hline(ctx, m, 0, m.width, Math.floor(satSub(m.height, light) / 2), light);
      return true;
    case 0xf5d1:
      vline(ctx, m, 0, m.height, Math.floor(satSub(m.width, light) / 2), light);
      return true;
    case 0xf5d2:
      fadingLine(ctx, m, "right", light);
      return true;
    case 0xf5d3:
      fadingLine(ctx, m, "left", light);
      return true;
    case 0xf5d4:
      fadingLine(ctx, m, "bottom", light);
      return true;
    case 0xf5d5:
      fadingLine(ctx, m, "top", light);
      return true;
    case 0xf5d6:
      roundedCorner(ctx, m, "br", light);
      return true;
    case 0xf5d7:
      roundedCorner(ctx, m, "bl", light);
      return true;
    case 0xf5d8:
      roundedCorner(ctx, m, "tr", light);
      return true;
    case 0xf5d9:
      roundedCorner(ctx, m, "tl", light);
      return true;
    case 0xf5da:
      branchVLine(ctx, m, light);
      branchArcs(ctx, m, "tr");
      return true;
    case 0xf5db:
      branchVLine(ctx, m, light);
      branchArcs(ctx, m, "br");
      return true;
    case 0xf5dc:
      branchArcs(ctx, m, "tr", "br");
      return true;
    case 0xf5dd:
      branchVLine(ctx, m, light);
      branchArcs(ctx, m, "tl");
      return true;
    case 0xf5de:
      branchVLine(ctx, m, light);
      branchArcs(ctx, m, "bl");
      return true;
    case 0xf5df:
      branchArcs(ctx, m, "tl", "bl");
      return true;
    case 0xf5e0:
      branchArcs(ctx, m, "bl");
      branchHLine(ctx, m, light);
      return true;
    case 0xf5e1:
      branchArcs(ctx, m, "br");
      branchHLine(ctx, m, light);
      return true;
    case 0xf5e2:
      branchArcs(ctx, m, "br", "bl");
      return true;
    case 0xf5e3:
      branchArcs(ctx, m, "tl");
      branchHLine(ctx, m, light);
      return true;
    case 0xf5e4:
      branchArcs(ctx, m, "tr");
      branchHLine(ctx, m, light);
      return true;
    case 0xf5e5:
      branchArcs(ctx, m, "tr", "tl");
      return true;
    case 0xf5e6:
      branchVLine(ctx, m, light);
      branchArcs(ctx, m, "tl", "tr");
      return true;
    case 0xf5e7:
      branchVLine(ctx, m, light);
      branchArcs(ctx, m, "bl", "br");
      return true;
    case 0xf5e8:
      branchHLine(ctx, m, light);
      branchArcs(ctx, m, "bl", "tl");
      return true;
    case 0xf5e9:
      branchHLine(ctx, m, light);
      branchArcs(ctx, m, "tr", "br");
      return true;
    case 0xf5ea:
      branchVLine(ctx, m, light);
      branchArcs(ctx, m, "tl", "br");
      return true;
    case 0xf5eb:
      branchVLine(ctx, m, light);
      branchArcs(ctx, m, "tr", "bl");
      return true;
    case 0xf5ec:
      branchHLine(ctx, m, light);
      branchArcs(ctx, m, "tl", "br");
      return true;
    case 0xf5ed:
      branchHLine(ctx, m, light);
      branchArcs(ctx, m, "tr", "bl");
      return true;
    default: {
      const node = branchNodeSpec(cp);
      if (!node) return false;
      branchNode(ctx, m, node, light);
      return true;
    }
  }
}

function branchNodeSpec(cp: number): BranchNodeSpec | null {
  switch (cp) {
    case 0xf5ee:
      return { filled: true };
    case 0xf5ef:
      return {};
    case 0xf5f0:
      return { right: true, filled: true };
    case 0xf5f1:
      return { right: true };
    case 0xf5f2:
      return { left: true, filled: true };
    case 0xf5f3:
      return { left: true };
    case 0xf5f4:
      return { left: true, right: true, filled: true };
    case 0xf5f5:
      return { left: true, right: true };
    case 0xf5f6:
      return { down: true, filled: true };
    case 0xf5f7:
      return { down: true };
    case 0xf5f8:
      return { up: true, filled: true };
    case 0xf5f9:
      return { up: true };
    case 0xf5fa:
      return { up: true, down: true, filled: true };
    case 0xf5fb:
      return { up: true, down: true };
    case 0xf5fc:
      return { right: true, down: true, filled: true };
    case 0xf5fd:
      return { right: true, down: true };
    case 0xf5fe:
      return { left: true, down: true, filled: true };
    case 0xf5ff:
      return { left: true, down: true };
    case 0xf600:
      return { up: true, right: true, filled: true };
    case 0xf601:
      return { up: true, right: true };
    case 0xf602:
      return { up: true, left: true, filled: true };
    case 0xf603:
      return { up: true, left: true };
    case 0xf604:
      return { up: true, right: true, down: true, filled: true };
    case 0xf605:
      return { up: true, right: true, down: true };
    case 0xf606:
      return { up: true, left: true, down: true, filled: true };
    case 0xf607:
      return { up: true, left: true, down: true };
    case 0xf608:
      return { left: true, right: true, down: true, filled: true };
    case 0xf609:
      return { left: true, right: true, down: true };
    case 0xf60a:
      return { up: true, left: true, right: true, filled: true };
    case 0xf60b:
      return { up: true, left: true, right: true };
    case 0xf60c:
      return { up: true, right: true, down: true, left: true, filled: true };
    case 0xf60d:
      return { up: true, right: true, down: true, left: true };
    default:
      return null;
  }
}

function branchHLine(ctx: CanvasRenderingContext2D, m: SpriteMetrics, thickness: number): void {
  hline(ctx, m, 0, m.width, Math.floor(satSub(m.height, thickness) / 2), thickness);
}

function branchVLine(ctx: CanvasRenderingContext2D, m: SpriteMetrics, thickness: number): void {
  vline(ctx, m, 0, m.height, Math.floor(satSub(m.width, thickness) / 2), thickness);
}

function branchArcs(
  ctx: CanvasRenderingContext2D,
  m: SpriteMetrics,
  ...corners: readonly BranchCorner[]
): void {
  for (const corner of corners) {
    roundedCorner(ctx, m, corner, m.boxThickness);
  }
}

function fadingLine(
  ctx: CanvasRenderingContext2D,
  m: SpriteMetrics,
  edge: "top" | "right" | "bottom" | "left",
  thickness: number,
): void {
  if (edge === "top" || edge === "bottom") {
    const x = Math.floor(satSub(m.width, thickness) / 2);
    for (let y = 0; y < m.height; y++) {
      const alpha =
        edge === "top" ? y / Math.max(1, m.height - 1) : 1 - y / Math.max(1, m.height - 1);
      withAlpha(ctx, alpha, () => vline(ctx, m, y, y + 1, x, thickness));
    }
    return;
  }

  const y = Math.floor(satSub(m.height, thickness) / 2);
  for (let x = 0; x < m.width; x++) {
    const alpha = edge === "left" ? x / Math.max(1, m.width - 1) : 1 - x / Math.max(1, m.width - 1);
    withAlpha(ctx, alpha, () => hline(ctx, m, x, x + 1, y, thickness));
  }
}

function branchNode(
  ctx: CanvasRenderingContext2D,
  m: SpriteMetrics,
  node: BranchNodeSpec,
  thickness: number,
): void {
  const hTop = Math.floor(satSub(m.height, thickness) / 2);
  const vLeft = Math.floor(satSub(m.width, thickness) / 2);

  const centerX = vLeft + thickness / 2;
  const centerY = hTop + thickness / 2;
  const radius = Math.min(centerX, centerY, m.width - centerX, m.height - centerY);

  if (node.up) {
    vline(ctx, m, 0, Math.ceil(centerY - radius + thickness / 2), vLeft, thickness);
  }
  if (node.right) {
    hline(ctx, m, Math.floor(centerX + radius - thickness / 2), m.width, hTop, thickness);
  }
  if (node.down) {
    vline(ctx, m, Math.floor(centerY + radius - thickness / 2), m.height, vLeft, thickness);
  }
  if (node.left) {
    hline(ctx, m, 0, Math.ceil(centerX - radius + thickness / 2), hTop, thickness);
  }

  ctx.save();
  ctx.lineWidth = thickness;
  ctx.beginPath();
  ctx.arc(
    m.x + centerX,
    m.y + centerY,
    node.filled ? radius : Math.max(0, radius - thickness / 2),
    0,
    Math.PI * 2,
  );
  ctx.closePath();
  if (node.filled) {
    ctx.fill();
  } else {
    ctx.stroke();
  }
  ctx.restore();
}

function drawPowerline(ctx: CanvasRenderingContext2D, cp: number, m: SpriteMetrics): boolean {
  const light = m.boxThickness;
  switch (cp) {
    case 0xe0b0:
      fillTriangle(ctx, m, [0, 0], [m.width, m.height / 2], [0, m.height]);
      return true;
    case 0xe0b2:
      fillTriangle(ctx, m, [m.width, 0], [0, m.height / 2], [m.width, m.height]);
      return true;
    case 0xe0b8:
      fillTriangle(ctx, m, [0, 0], [m.width, m.height], [0, m.height]);
      return true;
    case 0xe0ba:
      fillTriangle(ctx, m, [m.width, 0], [m.width, m.height], [0, m.height]);
      return true;
    case 0xe0bc:
      fillTriangle(ctx, m, [0, 0], [m.width, 0], [0, m.height]);
      return true;
    case 0xe0be:
      fillTriangle(ctx, m, [0, 0], [m.width, 0], [m.width, m.height]);
      return true;
    case 0xe0b1:
      strokePowerline(ctx, m, false);
      return true;
    case 0xe0b3:
      strokePowerline(ctx, m, true);
      return true;
    case 0xe0b4:
      powerlineCurvedCap(ctx, m, false, false);
      return true;
    case 0xe0b5:
      powerlineCurvedCap(ctx, m, false, true);
      return true;
    case 0xe0b6:
      powerlineCurvedCap(ctx, m, true, false);
      return true;
    case 0xe0b7:
      powerlineCurvedCap(ctx, m, true, true);
      return true;
    case 0xe0b9:
    case 0xe0bf:
      strokeLine(ctx, m, 0, 0, m.width, m.height, light);
      return true;
    case 0xe0bb:
    case 0xe0bd:
      strokeLine(ctx, m, m.width, 0, 0, m.height, light);
      return true;
    case 0xe0d2:
      drawPowerlineSeparatedTriangles(ctx, m, false);
      return true;
    case 0xe0d4:
      drawPowerlineSeparatedTriangles(ctx, m, true);
      return true;
    default:
      return false;
  }
}

function powerlineCurvedCap(
  ctx: CanvasRenderingContext2D,
  m: SpriteMetrics,
  flipped: boolean,
  outlined: boolean,
): void {
  const radius = Math.min(m.width, m.height / 2);
  const c = ((Math.SQRT2 - 1) * 4) / 3;

  const x = (localX: number) => m.x + (flipped ? m.width - localX : localX);
  const y = (localY: number) => m.y + localY;

  ctx.save();
  if (outlined) {
    ctx.lineWidth = m.boxThickness;
    ctx.lineCap = "butt";
  }
  ctx.beginPath();
  ctx.moveTo(x(0), y(0));
  ctx.bezierCurveTo(x(radius * c), y(0), x(radius), y(radius - radius * c), x(radius), y(radius));
  ctx.lineTo(x(radius), y(m.height - radius));
  ctx.bezierCurveTo(
    x(radius),
    y(m.height - radius + radius * c),
    x(radius * c),
    y(m.height),
    x(0),
    y(m.height),
  );
  if (outlined) {
    ctx.stroke();
  } else {
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

function drawPowerlineSeparatedTriangles(
  ctx: CanvasRenderingContext2D,
  m: SpriteMetrics,
  flipped: boolean,
): void {
  const light = m.boxThickness;
  const left = flipped ? m.width : 0;
  const right = flipped ? 0 : m.width;
  const midX = m.width / 2;
  const upperMidY = m.height / 2 - light / 2;
  const lowerMidY = m.height / 2 + light / 2;

  fillPolygon(ctx, m, [
    [left, 0],
    [right, 0],
    [midX, upperMidY],
    [left, upperMidY],
  ]);
  fillPolygon(ctx, m, [
    [left, m.height],
    [right, m.height],
    [midX, lowerMidY],
    [left, lowerMidY],
  ]);
}

function strokePowerline(ctx: CanvasRenderingContext2D, m: SpriteMetrics, flipped: boolean): void {
  ctx.save();
  ctx.lineWidth = m.boxThickness;
  ctx.lineCap = "butt";
  ctx.beginPath();
  if (flipped) {
    ctx.moveTo(m.x + m.width, m.y);
    ctx.lineTo(m.x, m.y + m.height / 2);
    ctx.lineTo(m.x + m.width, m.y + m.height);
  } else {
    ctx.moveTo(m.x, m.y);
    ctx.lineTo(m.x + m.width, m.y + m.height / 2);
    ctx.lineTo(m.x, m.y + m.height);
  }
  ctx.stroke();
  ctx.restore();
}
