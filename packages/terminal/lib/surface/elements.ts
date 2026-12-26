import type { Views } from "./views";

type Box = readonly [left: number, top: number, right: number, bottom: number];

const overlap = (a: Box, b: Box): Box => [
  Math.max(a[0], b[0]),
  Math.max(a[1], b[1]),
  Math.min(a[2], b[2]),
  Math.min(a[3], b[3]),
];

/** Without borders and scrollbars. */
function innerBox(element: Element): Box {
  const { left, top } = element.getBoundingClientRect();
  const [x, y] = [left + element.clientLeft, top + element.clientTop];
  return [x, y, x + element.clientWidth, y + element.clientHeight];
}

/** Gives views the places of elements of the page. */
export class ElementPlaces {
  private readonly elements = new Map<number, { element: Element; last?: number[] }>();

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly views: Views,
  ) {}

  set(spot: number, element: Element | undefined): void {
    if (element) this.elements.set(spot, { element });
    else if (this.elements.delete(spot)) {
      this.views.move(spot, { clip: undefined });
      this.views.show(spot, true);
    }
  }

  /** The view got another place in between. `update` gives it the one of its element again. */
  moved(spot: number): void {
    const item = this.elements.get(spot);
    if (item) item.last = undefined;
  }

  update(): void {
    if (!this.elements.size) return;
    const { left, top, right, bottom } = this.canvas.getBoundingClientRect();
    const boxes = new Map<Element, Box>();
    // What scrolls or clips the canvas, too, does so without help.
    const clipOf = (element: Element | null): Box => {
      if (!element || element.contains(this.canvas)) return [left, top, right, bottom];
      let box = boxes.get(element);
      if (!box) {
        box = clipOf(element.parentElement);
        if (getComputedStyle(element).overflow !== "visible") box = overlap(box, innerBox(element));
        boxes.set(element, box);
      }
      return box;
    };
    for (const [spot, item] of this.elements) {
      const box = innerBox(item.element);
      const clip = overlap(box, clipOf(item.element.parentElement));
      const now = [box[0] - left, box[1] - top, ...clip.map((at, i) => at - (i % 2 ? top : left))];
      if (item.last?.every((value, i) => value === now[i])) continue;
      item.last = now;
      const [x, y, clipLeft, clipTop, clipRight, clipBottom] = now;
      this.views.show(spot, clipLeft < clipRight && clipTop < clipBottom);
      this.views.move(spot, {
        left: x,
        top: y,
        clip: { left: clipLeft, top: clipTop, right: clipRight, bottom: clipBottom },
      });
    }
  }
}
