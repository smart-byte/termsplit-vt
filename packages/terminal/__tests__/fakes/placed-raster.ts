import type { AcceleratedFrame } from "../../lib/renderers/frame-accelerator";

/** A rasterize double that reserves a `width` × `height` tile like the real painter. */
export function placed(
  width: number,
  height: number,
  offset = 0,
  monochrome?: boolean,
): AcceleratedFrame["rasterize"] {
  return (_cell, _text, _x, layer, place) => {
    // Asking a mask or tint for a coloured tile draws nothing, so it takes no slot.
    if (monochrome === false && (layer === "mask" || layer === "tint"))
      return { offset, monochrome };
    place(width, height);
    return { offset, monochrome };
  };
}
