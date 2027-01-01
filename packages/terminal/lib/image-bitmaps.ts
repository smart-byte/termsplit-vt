import type { VtTerminal } from "./vt-engine";

interface ImageBitmapEntry {
  revision: number;
  bitmap: ImageBitmap;
  /** The pass that asked for it last. */
  pass: number;
}

/**
 * Bitmaps of the images of one terminal, made when they are drawn. A picture that changes gets a new
 * bitmap, so that a renderer sees the change by identity. Bitmaps that no pass asked for are closed.
 */
export class ImageBitmaps {
  private readonly entries = new Map<number, ImageBitmapEntry>();
  private pass = 0;

  constructor(private readonly term: VtTerminal) {}

  /** Starts a pass and closes what the one before it did not draw. */
  begin(): void {
    for (const [id, entry] of this.entries) {
      if (entry.pass !== this.pass) this.drop(id, entry);
    }
    this.pass++;
  }

  get(id: number): ImageBitmap | null {
    const old = this.entries.get(id);
    // Many placements can show one image, and it does not change within a pass.
    if (old?.pass === this.pass) return old.bitmap;
    const revision = this.term.getImageRevision(id);
    if (old && old.revision === revision) {
      old.pass = this.pass;
      return old.bitmap;
    }
    if (old) this.drop(id, old);
    if (revision === null || typeof OffscreenCanvas === "undefined") return null;
    const image = this.term.getImagePixels(id);
    if (!image) return null;
    const canvas = new OffscreenCanvas(image.width, image.height);
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.putImageData(new ImageData(image.data, image.width, image.height), 0, 0);
    const bitmap = canvas.transferToImageBitmap();
    this.entries.set(id, { revision, bitmap, pass: this.pass });
    return bitmap;
  }

  dispose(): void {
    for (const [id, entry] of this.entries) this.drop(id, entry);
  }

  private drop(id: number, entry: ImageBitmapEntry): void {
    entry.bitmap.close();
    this.entries.delete(id);
  }
}
