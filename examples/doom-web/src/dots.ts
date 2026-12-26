/** Rows of a digit, seven dots wide with the highest bit on the left. */
const DIGITS: Record<string, number[]> = {
  "6": [31, 63, 112, 96, 126, 127, 99, 99, 127, 62],
  "4": [7, 15, 31, 59, 115, 99, 127, 127, 3, 3],
  "0": [62, 127, 99, 99, 99, 99, 99, 99, 127, 62],
  ",": [0, 0, 0, 0, 0, 0, 0, 0, 96, 96, 32, 64],
  ".": [0, 0, 0, 0, 0, 0, 0, 0, 96, 96],
};
/** Pixels of the canvas to a dot of a digit. */
const SCALE = 6;
/** From the top of a digit to its foot. */
const LIT = [
  "#fff0ee",
  "#ffd6d3",
  "#ffb3b0",
  "#ff8d90",
  "#ff6a74",
  "#f44a5a",
  "#dc1f3a",
  "#a8152c",
];
const UNLIT = "#1a0b0e";
const GLOW = ["#000000", "#0b0406", "#17070b", "#250b11", "#3a1019"];

const channels = (color: string) => [1, 3, 5].map((at) => parseInt(color.slice(at, at + 2), 16));

/**
 * Draws a number as lit pixels. The returned function draws it again with only a share of them on,
 * each at its own moment between 0 and 1. A new `beat` makes the lit pixels flicker.
 */
export function dots(
  canvas: HTMLCanvasElement,
  number: string,
): (share: number, beat?: number) => void {
  const { width, height } = canvas;
  const paper = canvas.getContext("2d")!;
  const image = paper.createImageData(width, height);
  const size = 10 * SCALE;
  const top = Math.floor((height - size) / 2) - 2;
  /** The row within its digit, plus one, of every pixel that belongs to one. */
  const digit = new Uint8Array(width * height);
  const advance = (sign: string) => (sign in DIGITS && DIGITS[sign][0] ? 8 : 3.5) * SCALE;
  let left = Math.floor(
    (width - [...number].reduce((sum, sign) => sum + advance(sign), -SCALE)) / 2,
  );
  for (const sign of number) {
    DIGITS[sign].forEach((bits, row) => {
      for (let y = row * SCALE; y < (row + 1) * SCALE; y++)
        for (let x = 0; x < 7 * SCALE; x++)
          if (bits & (64 >> Math.floor(x / SCALE))) digit[(top + y) * width + left + x] = y + 1;
    });
    left += advance(sign);
  }
  const noise = (at: number, seed: number) => {
    const value = Math.sin(at * 12.9898 + seed * 78.233) * 43758.5453;
    return value - Math.floor(value);
  };
  const [lit, glow, unlit] = [LIT.map(channels), GLOW.map(channels), channels(UNLIT)];
  return (share, beat = 0) => {
    for (let at = 0; at < digit.length; at++) {
      const on = noise(at, 1) < share;
      const random = noise(at, 2 + beat);
      let color = unlit;
      if (digit[at]) {
        const step = ((digit[at] - 1) / size) * (lit.length - 1) + (random - 0.5) * 1.6;
        if (on) color = lit[Math.min(lit.length - 1, Math.max(0, Math.round(step)))];
      } else {
        const x = (at % width) / width - 0.5;
        const y = Math.floor(at / width) / height - 0.5;
        const near = Math.max(0, 1 - 3.4 * x * x - 3.6 * y * y);
        color = glow[on ? Math.floor(random ** 3 * near * glow.length) : 0];
      }
      image.data.set(color, at * 4);
      image.data[at * 4 + 3] = 255;
    }
    paper.putImageData(image, 0, 0);
  };
}
