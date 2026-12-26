# Doom on Linux in WebAssembly

The Doom page runs a Linux kernel, compiled to WebAssembly, with BusyBox and
four small programs (`ptys`, `tab`, `relay`, `doom`) in its initial RAM disk,
and the Freedoom 0.13.0 game data. This folder builds both files, and everything
they are made from, in a container.

```sh
examples/doom-linux/build.sh
examples/doom-linux/build.sh --fresh
examples/doom-linux/build.sh --fresh --from-archives DIR
```

The first command reuses the build volume of the last run. The second fetches and builds everything again. The
third takes the sources from the `*-source` archives in `DIR`.

The output goes to `target/doom-web/assets` (or `DOOM_LINUX_OUT`). The raw
kernel image goes to `target/doom-linux` (or `DOOM_LINUX_RESULTS`). One build at a
time can use a volume: a second one on the same volume is refused with a message
until the first ends.

Requirements:

- Python 3 on the computer that starts the build.
- Docker. The build runs on `linux/arm64` (`platform=` in `build.sh` and
  `ubsan.sh`). It was tested on an arm64 Mac, and not on x86-64: Rosetta cannot
  run the build tools.
- Network access to the official sources named in `sources.env` (GitHub for the
  kernel, musl, ports and doomgeneric, the Freedoom release), to busybox.net for
  BusyBox, and to the Debian package mirrors of the base image.
- The base image is pinned by digest, but the Debian packages are not pinned by
  version, so a rebuild that gets newer packages can change the toolchain. The
  build writes the versions that it used to `packages.txt`. The same inputs give
  the same bytes with the same packages.

| file | unpacked | downloaded | what |
|---|---|---|---|
| `linux.wasm.gzip` | 3,352,049 B | 1,444,600 B | kernel with BusyBox, doom, relay, tab, ptys |
| `freedoom1.wad.gzip` | 28,795,076 B | 10,278,523 B | Freedoom 0.13.0, phase 1 |
| `_headers` | 476 B | not packed | headers for the page |
| `files.json` | 324 B | not packed | sizes and SHA-256 of the two packed files |
| `LICENSES.md` | | not packed | licenses, their texts, and the size and SHA-256 of each archive |
| `doom.wasm` | 442,842 B | not packed | Doom for the demo of `widgets.html`; built by `examples/doom-web/doom/build.sh` (zig 0.17.1), not by this build. Its sources are in `sources.tar.xz` and the doomgeneric archive. |
| `FREEDOOM-COPYING.txt` | 1,644 B | not packed | the Freedoom license, written by `doom/build.sh` |
| `sources.tar.xz` | | see `LICENSES.md` | the Dockerfile and scripts, patches, configuration, the programs' sources and tests, BusyBox 1.38.0 (`.tar.bz2`), licenses |
| `linux-source.tar.xz` | | see `LICENSES.md` | the kernel source the build reads (see `LICENSES.md`) |
| `musl-source.tar.xz` | | see `LICENSES.md` | musl 1.2.6 at the pinned commit |
| `ports-source.tar.xz` | | see `LICENSES.md` | linux-wasm ports at the pinned commit (BusyBox recipe, build library) |
| `doomgeneric-source.tar.xz` | | see `LICENSES.md` | doomgeneric at the pinned commit |

The page downloads 11,723,123 bytes in all (the two packed files); the source
archives are linked from the page and are not part of that. The packed files are
named `.gzip`, not `.gz`, so that no server takes the suffix for a content
encoding. The page unpacks them with `DecompressionStream("gzip")`, unless a server has
set `Content-Encoding` and the browser did it already, and checks size and SHA-256
(`src/data.ts`, `loadFile`). The unpacked pins are in `files.json`. The built pages use
relative addresses (`base: "./"` in `examples/doom-web/vite.config.ts`), and the
Doom worker gets the folder's address from the page; the folder was checked
under a sub-path in headless Chrome.

`_headers` gives the page cross-origin isolation (COOP and COEP, needed for
`SharedArrayBuffer`), a content security policy that allows the scripts and the
WebAssembly of the page itself (`'wasm-unsafe-eval'`), `Cache-Control: no-cache`
(the file names do not change with the content), and the referrer and sniffing
rules. The rules were checked against the built page in headless Chromium: no
content security policy violation was reported.

## How it is built

- The base image is `debian:trixie-slim` pinned by digest. The Debian packages
  used are listed in `packages.txt` (inside the image and in `sources.tar.xz`).
- Every source is fetched by commit into the build volume and checked:
  linux-wasm/linux, musl 1.2.6, linux-wasm/ports (BusyBox 1.38.0 by SHA-256),
  doomgeneric, and the Freedoom zip by SHA-256. The pins are in `sources.env`.
  The kernel is not built from the Mac checkout: its case-insensitive APFS copy
  would lose files.
- The kernel's changes are in `patches/`, applied in order: `0001` for the host
  interface and the arch files, `0002` for a comment in `arch/wasm/mm/fork.c`.
  The kernel config is `kernel.config`.
- The source archives are written by a build from git. `--from-archives DIR`
  builds from them instead, without git: the kernel and the other trees are
  unpacked from `DIR`, and the patches are applied to the kernel by the build.
  Before that, `build.sh` checks each archive against its SHA-256 in
  `sources.env`, so an archive that differs is refused.
- The build is reproducible for the same packages: the same inputs give the same bytes. The kernel
  banner (no git state: `LOCALVERSION` is set empty), build date and archive
  timestamps are fixed (`KBUILD_BUILD_VERSION`, `SOURCE_DATE_EPOCH=0`, `gzip -n`,
  `xz`, sorted tar). A full build from an empty volume, an incremental build and
  a build from the source archives in an empty volume give the same bytes for
  the kernel image and the packed files.
- `sources.tar.xz` holds the Dockerfile and scripts, the patches, the kernel
  config, the toolchain wrapper, the programs' sources and tests, the BusyBox
  archive, and the licenses. The trees of the other sources are in their own
  archives; `LICENSES.md` names each archive with its size and SHA-256.
  A build without `--from-archives` writes the same files from git.

## Tests

- `test/build-test.sh` and `test/download-test.sh` need no container: the first
  checks the arguments of `build.sh` and its lock, the second the download of
  `download.sh` (a wrong answer is never kept as the file). Run them with `sh`.
- The programs have tests in `examples/doom-pty/test/run.sh`, which run under
  AddressSanitizer and UBSan in the same image (see `examples/doom-pty/README.md`).

The engine of doomgeneric ran under UBSan in recover mode, with the same `doom.c`
platform layer: the four timedemos of Freedoom 1 (`demo1` to `demo4`, each to its
end, where the engine stops with `I_Error` by design, status 255) and every map
(`-warp E M` for E1M1 to E4M9, 15 seconds each, the player standing still). The 40
runs reported 1,239 reports at 50 places (file, line and column). All are in
doomgeneric's own files: `p_setup.c` (14 places), `p_mobj.c` (8), `r_plane.c` (6,
out-of-range indexes into a 320-byte row: 320 and -1), `p_enemy.c` (6), `p_pspr.c`
(3), `r_segs.c`, `r_main.c`, `r_draw.c`, `r_data.c`, `g_game.c` (2 each), `p_user.c`,
`p_map.c`, `m_fixed.c` (1 each). Most are left shifts of negative values (in the
engine's fixed-point and table code); the others are sums or shifts that
overflow `int`. This build does not change them.
The runs were on an arm64 container with GCC 14. `ubsan.sh` makes the same runs and prints
the number of distinct places; the counts are from that script.

## Limits

- The WAD is the whole data of Freedoom 1, with the sound effects and the music,
  although this build has no sound: the bytes that the page downloads are the
  ones that Freedoom released.
- The kernel's host interface for thread wait and wake is the one in
  `tools/wasm/host/thread.js`, changed by `patches/0001`.
- The native variant, which runs the same programs on real PTYs in a Linux
  container, is `examples/doom-pty/native.sh`.

## Licenses

See `LICENSES.md`: GPL-2.0 (kernel, BusyBox, doomgeneric, and the two programs that
contain it, `doom` and `doom.wasm`), MIT (musl, the linux-wasm build recipes,
TermSplit, the terminal engine of the page), BSD-3-Clause (Freedoom), SIL Open Font
License 1.1 (Geist), Apache-2.0 with the LLVM exception (compiler runtime and
wasi-libc). Some files compiled into the kernel have other licenses in their headers
(LGPL, 0BSD, BSD-3-Clause and MIT options, BSD-2-Clause); `LICENSES.md` names them.
