declare module "virtual:doom-assets" {
  /** The Linux kernel that runs the machines of the wall, gzip-packed beside the page. */
  export const KERNEL: import("./data").PackedFile;
  /** Freedoom 0.13.0 (BSD-3-Clause), gzip-packed beside the page. */
  export const GAME: import("./data").PackedFile;
  /** Freedoom's doom.wasm: the Doom engine of the demo, served as it is. */
  export const DOOM_WASM: import("./data").PackedFile;
  /** Bytes of both packed files as the server sends them. */
  export const DOWNLOAD_BYTES: number;
  /** Bytes the wall loads: both packed files and the terminal engine, gzip-packed as the server sends it. */
  export const WALL_BYTES: number;
  /** Bytes the demo loads: the game data, doom.wasm and the terminal engine, as the server sends them. */
  export const DEMO_BYTES: number;
}
declare module "virtual:licenses" {
  /** LICENSES.md of the page as HTML, made by the build. */
  export const LICENSES_HTML: string;
}
