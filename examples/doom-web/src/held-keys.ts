import { KEYS } from "./keys";

/**
 * The Doom key that a keydown event presses, or nothing when the key is for the page or the browser:
 * in a field, on a button or a link when it would press it or move on, with Cmd, and for the zoom.
 */
export function doomKey(event: KeyboardEvent): number | undefined {
  const target = event.target as HTMLElement;
  if (event.metaKey || target.closest("input, select")) return undefined;
  if (target.closest("button, a") && ["Enter", "Space", "Tab"].includes(event.code))
    return undefined;
  if (event.ctrlKey && (event.code === "Equal" || event.code === "Minus")) return undefined;
  return KEYS[event.code];
}

/**
 * The Doom keys that the page has pressed and not yet released. A release is sent for each of
 * them, also when the window loses focus or the page is hidden: a browser sends no keyup then.
 */
export class HeldKeys {
  private readonly keys = new Set<number>();

  /** Whether the key was not held before. */
  press(code: number): boolean {
    if (this.keys.has(code)) return false;
    this.keys.add(code);
    return true;
  }

  /** Whether the key was held. */
  release(code: number): boolean {
    return this.keys.delete(code);
  }

  /** Every key that was held, now released. */
  releaseAll(): number[] {
    const all = [...this.keys];
    this.keys.clear();
    return all;
  }
}
