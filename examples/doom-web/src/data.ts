/** A file that is checked against its size and SHA-256, packed with gzip or not. */
export interface PackedFile {
  /** The address of the file, as the caller's `fetch` takes it. */
  url: string;
  /** Size of the unpacked file in bytes. */
  size: number;
  /** SHA-256 of the unpacked file, in lower-case hexadecimal. */
  sha256: string;
}

/**
 * A file that did not load. `reason` tells the visitor what to do: "server" when the server
 * refuses the file or sends a page instead, "interrupted" when the transfer ends before the length
 * the server named or fails, and "damaged" when a whole transfer does not unpack or has another
 * size or hash.
 */
export class DownloadError extends Error {
  constructor(
    readonly reason: "server" | "interrupted" | "damaged",
    message: string,
  ) {
    super(message);
    this.name = "DownloadError";
  }
}

/** Reports bytes received of the file; `total` is 0 when the server sends no length. */
export type Progress = (received: number, total: number) => void;

/** First byte of a gzip file. */
const GZIP = 0x1f;

/** Without any byte for this long, a download counts as stalled and fails as interrupted. */
export const STALL_MS = 20_000;

/** Checks the bytes of a file against its pinned size and SHA-256; a mismatch is damaged. */
export async function checkFile(bytes: Uint8Array<ArrayBuffer>, file: PackedFile): Promise<void> {
  if (bytes.byteLength !== file.size) {
    throw new DownloadError(
      "damaged",
      `${file.url}: ${bytes.byteLength} bytes, expected ${file.size}`,
    );
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (hex !== file.sha256)
    throw new DownloadError("damaged", `${file.url}: SHA-256 ${hex}, expected ${file.sha256}`);
}

/**
 * Downloads a file and returns its bytes, unpacked when it arrives as gzip. A server that sends a
 * packed file with a `Content-Encoding` has the browser unpack it, which is as good.
 */
export async function loadFile(
  file: PackedFile,
  onProgress?: Progress,
  fetchFile: typeof fetch = fetch,
  stallMs = STALL_MS,
): Promise<Uint8Array<ArrayBuffer>> {
  const controller = new AbortController();
  const aborted = new Promise<never>((_, reject) =>
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason), {
      once: true,
    }),
  );
  aborted.catch(() => {});
  // Stops the transfer when the file has been silent for `stallMs`; a stalled
  // fetch does not answer at all, so the race below ends it as well.
  let watch = 0;
  const restart = () => {
    clearTimeout(watch);
    watch = setTimeout(() => {
      controller.abort(
        new DownloadError("interrupted", `${file.url}: no data for ${stallMs / 1000} s`),
      );
    }, stallMs);
  };
  restart();
  try {
    let response: Response;
    try {
      response = await Promise.race([fetchFile(file.url, { signal: controller.signal }), aborted]);
    } catch (error) {
      if (error instanceof DownloadError) throw error;
      throw new DownloadError("interrupted", `${file.url}: ${error}`);
    }
    if (!response.ok || !response.body)
      throw new DownloadError("server", `${file.url}: HTTP ${response.status}`);
    // With a content encoding the length counts the encoded bytes, and the browser checks it.
    const encoded = response.headers.has("content-encoding");
    const total = encoded ? 0 : Number(response.headers.get("content-length")) || 0;
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let received = 0;
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await Promise.race([reader.read(), aborted]);
        if (done) break;
        restart();
        received += value.byteLength;
        chunks.push(value);
        onProgress?.(received, total);
      }
    } catch (error) {
      if (error instanceof DownloadError) throw error;
      throw new DownloadError("interrupted", `${file.url}: ${error}`);
    }
    // A transfer that ends before the length the server named was cut short.
    if (total && received !== total)
      throw new DownloadError("interrupted", `${file.url}: ${received} of ${total} bytes`);
    // A page answered instead of the file (a fallback page of the server, say).
    if (chunks[0]?.[0] === 0x3c)
      throw new DownloadError("server", `${file.url}: the server sent a page, not the file`);
    // The transfer is whole, so a file that does not unpack or has other bytes is damaged.
    const bytes = await (chunks[0]?.[0] === GZIP ? unpack(chunks, file.size) : concat(chunks));
    await checkFile(bytes, file);
    return bytes;
  } finally {
    clearTimeout(watch);
  }
}

function concat(chunks: Uint8Array<ArrayBuffer>[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

/**
 * Unpacks the whole gzip stream. Stops as soon as the unpacked data is longer than `size`, so that a
 * file of another size costs no more memory than the right one.
 */
async function unpack(
  chunks: Uint8Array<ArrayBuffer>[],
  size: number,
): Promise<Uint8Array<ArrayBuffer>> {
  let unpacked = 0;
  const capped = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
    transform(chunk, controller) {
      unpacked += chunk.byteLength;
      if (unpacked > size)
        throw new DownloadError("damaged", `more than ${size} bytes unpacked, expected ${size}`);
      controller.enqueue(chunk);
    },
  });
  try {
    const stream = new Blob(chunks)
      .stream()
      .pipeThrough(new DecompressionStream("gzip"))
      .pipeThrough(capped);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch (error) {
    if (error instanceof DownloadError) throw error;
    throw new DownloadError("damaged", `the gzip stream does not unpack: ${error}`);
  }
}
