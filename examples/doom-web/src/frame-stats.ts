/**
 * Main-thread time per display frame, whoever's rAF callback spends it: the
 * terminals paint from their render coordinator's callback. widgets.ts imports
 * this first, so the wrapper is in place before any terminal module loads.
 */
let frameTs = -1;
let frames = 0;
let callbackMs = 0;
let frameMs = 0;
let worstMs = 0;
const native = window.requestAnimationFrame.bind(window);
window.requestAnimationFrame = (callback) =>
  native((ts) => {
    const start = performance.now();
    if (ts !== frameTs) {
      frameTs = ts;
      frames++;
      worstMs = Math.max(worstMs, frameMs);
      frameMs = 0;
    }
    try {
      callback(ts);
    } finally {
      const spent = performance.now() - start;
      callbackMs += spent;
      frameMs += spent;
    }
  });

export const frameStats = {
  /** Totals since the previous call. */
  take() {
    const taken = { frames, callbackMs, worstMs: Math.max(worstMs, frameMs) };
    frames = 0;
    callbackMs = 0;
    worstMs = 0;
    return taken;
  },
};
