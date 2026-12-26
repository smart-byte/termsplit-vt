# Licenses and source

The Doom page downloads `linux.wasm.gzip` (a Linux kernel with its programs in an
initial RAM disk) and `freedoom1.wad.gzip` (the game data). Both are gzip-packed; the
packed bytes are the ones the page downloads. `build.sh` builds them and writes, into
the same folder, a copy of this file, `files.json` (sizes and SHA-256 of the unpacked files),
`_headers`, `sources.tar.xz` and the source archives listed at the end.

Two more files of the page come from `examples/doom-web/doom/build.sh` (zig 0.17.1),
not from the container: `doom.wasm` (the Doom of the `widgets.html` demo, GPL-2.0,
SHA-256 `25fd735ecad28abc8b3b5f1507e4cb977684d19e94ba9663a338a252776359d0`) and
`FREEDOOM-COPYING.txt` (the Freedoom license). Their sources are in the archives: the
doomgeneric archive, and `doom-web/` in `sources.tar.xz` (`build.sh`, `doomgeneric_web.c`).
The page also ships the terminal engine (`termsplit_vt_wasm_bg-*.wasm` and the renderer
in its JavaScript) and the Geist font. `build.sh` appends the
license texts and the sizes of the archives to the copy, as sections of their own; the page
shows that copy. In this folder the texts are in `licenses/`,
except for the two files with the Freedoom credits: the build takes them from the Freedoom archive
and puts them into `licenses/` of `sources.tar.xz`.

DOOM is a registered trademark of id Software LLC. This project has no connection with
id Software.

The table lists every part with its license, its exact source and what this build
changes. The archives hold the complete corresponding source of the kernel, musl,
BusyBox, doomgeneric and of the programs of this project that run inside the machines
or are linked with doomgeneric. The page and the terminal engine are MIT; their source
is in the repository [smart-byte/termsplit-vt](https://github.com/smart-byte/termsplit-vt).
The Freedoom data is not in the archives either, see its row.

| Part | Version and exact source | License | What this build changes |
|---|---|---|---|
| Linux kernel, WebAssembly port | Linux 7.3.4 at commit `0fec4ed1daef4711ad0acddb773d5b1a9717d89b` of [linux-wasm/linux](https://github.com/linux-wasm/linux); archive `linux-source.tar.xz` | GPL-2.0 (`GPL-2.0.txt`) for the kernel and most of its files. The files compiled into the image keep the license that their own header names: LGPL-2.0+ (`kernel/time/timeconv.c`); LGPL-2.1-or-later (`lib/math/int_log.c`, `lib/decompress_unlzma.c`); "LGPLv2" (`lib/decompress_bunzip2.c`); GPL-1.0+ (`drivers/tty/n_tty.c`); 0BSD (`lib/decompress_unxz.c`, `lib/xz/`); GPL-2.0+ OR BSD-3-Clause (`lib/zstd/`); GPL-2.0 OR BSD-3-Clause (`drivers/char/random.c`); GPL-2.0-only OR BSD-3-Clause (`lib/siphash.c`); GPL-2.0 OR MIT (`lib/crypto/blake2s.c`); BSD-2-Clause (`lib/xxhash.c`, `lib/lz4/`); the zlib notice (`lib/zlib_inflate/`). The license texts are in the `LICENSES/` folder of `linux-source.tar.xz` (`preferred/`, `deprecated/`). | `patches/0001-wasm-host-interface-and-arch-fixes.patch` (host interface, arch files); `patches/0002-wasm-fork-comment-names-nommu-regions.patch` (one comment in `arch/wasm/mm/fork.c`). Each changed file says in its header who changed it and when. |
| musl libc | 1.2.6 at commit `60abd69731b24a5b7e72bbdfb9d6a2553ef6eff8` of [linux-wasm/musl](https://github.com/linux-wasm/musl) (upstream: [musl.libc.org](https://musl.libc.org)); archive `musl-source.tar.xz` | MIT, with the other notices in `musl-COPYRIGHT.txt` | Not changed here. Its `libc.a` is linked into the programs. |
| BusyBox 1.38.0 | `busybox-1.38.0.tar.bz2` from [busybox.net](https://busybox.net), SHA-256 `34f9ea6ff8636f2c9241153b9114eefa9e65674a45318ae1ef95bb5f31c53bb2` (in `sources.tar.xz`); recipe and configuration at commit `58bb5a3a984a59b9e13990dcd52e319bb07b9997` of [linux-wasm/ports](https://github.com/linux-wasm/ports) (archive `ports-source.tar.xz`) | GPL-2.0 (`GPL-2.0.txt`) | Built by the recipe for the WebAssembly target. Not patched. |
| doomgeneric (the Doom engine) | commit `dcb7a8dbc7a16ce3dda29382ac9aae9d77d21284` of [ozkl/doomgeneric](https://github.com/ozkl/doomgeneric); archive `doomgeneric-source.tar.xz` | GPL-2.0 (`doomgeneric-LICENSE.txt`) | Not patched. The platform adapters for other systems are not compiled. |
| `/bin/doom` (the program of the machine that plays Doom) | Built by `container-build.sh` from doomgeneric (`doomgeneric-source.tar.xz`) and `doom-pty/doom.c` (`sources.tar.xz`) | GPL-2.0, as it contains doomgeneric. `doom.c` itself is GPL-2.0-or-later. | Built with `wasm-cc` from the sources named here; not patched. |
| `doom.wasm` (the Doom of the `widgets.html` demo) | Built by `examples/doom-web/doom/build.sh` from doomgeneric and `doomgeneric_web.c` (SPDX GPL-2.0-or-later) with zig 0.17.1 (`zig cc -target wasm32-wasi`); sources in `doomgeneric-source.tar.xz` and `sources.tar.xz` (`doom-web/`) | GPL-2.0 (`GPL-2.0.txt`, `doomgeneric-LICENSE.txt`), as it contains doomgeneric. The binary also contains parts of zig's C library and runtime: wasi-libc (Apache-2.0 WITH LLVM-exception, Apache-2.0 and MIT: `wasi-libc-LICENSE.txt` and the three texts that it names, `wasi-libc-LICENSE-APACHE-LLVM.txt`, `wasi-libc-LICENSE-APACHE.txt`, `wasi-libc-LICENSE-MIT.txt`) with its parts of musl (MIT, `musl-COPYRIGHT.txt`) and cloudlibc (BSD-2-Clause, `cloudlibc-LICENSE.txt`), and compiler-rt (MIT for the Zig project's code, `zig-LICENSE.txt`; LLVM-derived parts under Apache-2.0 WITH LLVM-exception). | Not made by the container: rebuild with the commands in the README of `examples/doom-web`. |
| Freedoom, phase 1, version 0.13.0 (`freedoom1.wad`) | [freedoom-0.13.0.zip](https://github.com/freedoom/freedoom/releases/download/v0.13.0/freedoom-0.13.0.zip), SHA-256 `3f9b264f3e3ce503b4fb7f6bdcb1f419d93c7b546f4df3e874dd878db9688f59`; the WAD inside has SHA-256 `7323bcc168c5a45ff10749b339960e98314740a734c30d4b9f3337001f9e703d` | BSD-3-Clause (`Freedoom-COPYING.txt`), under which the Freedoom project publishes the whole WAD. `Freedoom-CREDITS.txt` names its authors and `Freedoom-CREDITS-MUSIC.txt` those of the music; the second gives no terms of its own. The Freedoom README asks for contributions that are freely licensed and add no restrictions to this license. We did not check single pieces against their original sources. | Only gzip-packed for the page. The unpacked bytes are the WAD of the zip. Its source is not in these archives: the Freedoom project keeps it in its own repository at [freedoom/freedoom](https://github.com/freedoom/freedoom). |
| TermSplit VT, the terminal engine of the page (`termsplit_vt_wasm_bg-*.wasm` and the renderer in the page's JavaScript) | TermSplit VT, `blood/` and `packages/terminal` of [smart-byte/termsplit-vt](https://github.com/smart-byte/termsplit-vt); the notices of its parts are in `packages/terminal/LICENSE` and `packages/terminal/NOTICE`, on the page in the section "Notices of the terminal engine" | MIT for the TermSplit code. The WebAssembly module contains parts of Blood's standard library (MIT), adaptations of Ghostty (MIT) with key tables from foot (MIT), tables derived from the Unicode Character Database with rules from uucode (MIT; Unicode License v3 for the data), and X11 color names (X11 license). The renderer is derived from coder/ghostty-web (MIT). | Built for the browser with the Blood compiler 0.0.25. |
| Geist (the font `Geist-latin-variable-*.woff2`) | [Geist](https://github.com/vercel/geist-font) 1.800: `files/geist-latin-wght-normal.woff2` of the npm package [`@fontsource-variable/geist`](https://www.npmjs.com/package/@fontsource-variable/geist/v/5.2.9) 5.2.9 | SIL Open Font License 1.1 (`examples/doom-web/fonts/LICENSE-Geist.txt`, on the page in the section "Font license") | Not changed. |
| LLVM 19.1.7 compiler runtime (`libclang_rt.builtins`) | Debian package `libclang-rt-19-dev-wasm32` of LLVM 19.1.7, see `packages.txt` in `sources.tar.xz`; source at [llvm/llvm-project](https://github.com/llvm/llvm-project/releases/tag/llvmorg-19.1.7) | Apache-2.0 with LLVM exception (the text of `wasi-libc-LICENSE-APACHE-LLVM.txt`) | Linked into the programs. Not changed. |
| Build recipes of linux-wasm (`toolchain/wasm-cc`, `ports/lib`) | `scripts/wasm-cc` of [linux-wasm/distro](https://github.com/linux-wasm/distro) at commit `6adff72f69379a042272e50ccc5bd592cfbb6302`, and [linux-wasm/ports](https://github.com/linux-wasm/ports) | MIT (`linux-wasm-MIT.txt`) | `wasm-cc` is copied unchanged. |
| The programs, the page's code and the build files of this project (`user/ptys.c`, `doom-pty/tab.c`, `relay.c`, `wall.c`, `pixels.h`, `frames.h`, `test/` except `doom-test.c`, the shell scripts, `Dockerfile`, `kernel.config`, `_headers`, and `examples/doom-web` except `doom/doomgeneric_web.c` and the font) | TermSplit | MIT (`TermSplit-MIT.txt`) | Not applicable. |
| `examples/doom-web/doom/doomgeneric_web.c` (the browser platform layer of doomgeneric) and `doom-pty/test/doom-test.c` (a test that includes `doom.c`); SPDX GPL-2.0-or-later in their headers | TermSplit | GPL-2.0-or-later (`GPL-2.0.txt`), as the Doom engine they are built with | Not applicable. |

The toolchain container (Debian trixie packages: clang, lld, binutils, GCC, make,
Python, binaryen 133) is not part of the output, and its license does not apply to
the output beyond the compiler runtime above. Its package list is in `packages.txt`.
The build downloads from the official addresses above and checks each download by
SHA-256; the Debian packages of the container are not pinned by version, only by the
base image digest (see `Dockerfile`).

## Source of the kernel

`linux-source.tar.xz` holds the files of the kernel tree at the commit above that
the build reads (every file that kbuild records as read), every Kconfig, Kbuild and
Makefile file, the scripts, and the whole directories `arch/wasm`, `include`, `init`,
`kernel`, `lib`, `mm`, `usr`, `ipc`, `block`, `certs`, `io_uring` and `LICENSES`. It is a
superset of what the build reads, so it is complete for the build. The files that the
patches change are in it at the commit's state; the patches in `patches/` (in
`sources.tar.xz`) are applied to it, in order, by the build. To rebuild from the
archives, put them in one folder and run this in a checkout of
[smart-byte/termsplit-vt](https://github.com/smart-byte/termsplit-vt), because the script also
reads the folders next to this one:

```sh
examples/doom-linux/build.sh --fresh --from-archives DIR
```

It checks the archives of the four trees against their SHA-256 in `sources.env`.

The same tree from git:

```sh
git clone https://github.com/linux-wasm/linux.git && cd linux
git checkout 0fec4ed1daef4711ad0acddb773d5b1a9717d89b
git apply /path/to/patches/0001-wasm-host-interface-and-arch-fixes.patch
git apply /path/to/patches/0002-wasm-fork-comment-names-nommu-regions.patch
```

The commands in `build.sh` do this and every other step, in a container.
