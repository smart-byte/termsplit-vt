<div align="center">

# TermSplit VT

**A small, fast terminal engine for C, the web and Blood.**

[Website](https://termsplit.com) · [Quick start](#quick-start) · [What it supports](docs/support.md) · [Play Doom on it](https://termsplit.com/vt/doom/)

![A level of Freedoom next to one of its pixels, enlarged: the pixel is a terminal with a shell in it](docs/64000-terminals.png)

</div>

> [!WARNING]
> **TermSplit VT is an early alpha and will change a lot, with no backward compatibility before 1.0.**
> It has had little use outside its authors. Expect bugs, pin the exact version, and please
> [report what you find](CONTRIBUTING.md#reporting-a-wrong-behavior).

TermSplit VT is the part of a terminal that understands programs. You give it the bytes that a program writes. It
keeps the screen and the scrollback, tells you what changed, and turns keys and mouse events into bytes for the
program. The window and the pseudo-terminal stay yours.

- **Fast.** Recorded sessions of fish, htop, tmux, vim and zsh run through it at 966 MB/s.
  [Benchmarks](#benchmarks)
- **Small.** The browser module is 430 KB with gzip. A new 80 × 24 terminal in it takes
  2.8 KiB.
- **Modern.** Kitty keyboard, Kitty and Sixel images, hyperlinks, Unicode 18, reflow, search and
  snapshots. [Full list and limits](docs/support.md)
- **Tested.** 1,325 tests of its own, 42 CPU hours of fuzzing, and Ghostty's unit tests,
  translated to Blood. [Results](blood/conformance/README.md)

In the picture, every pixel of the game is a terminal of its own: 64,000 of them in one browser tab.
[How it works](examples/doom-web/README.md)

## Quick start

In a web project with `npm install --save-exact @termsplit/terminal@0.2.0` and
`<div id="terminal" style="height: 400px"></div>` on the page:

```ts
import { createWasmTerminal } from "@termsplit/terminal/wasm";

const term = await createWasmTerminal({
  cols: 80,
  rows: 24,
  renderer: "webgpu", // falls back to Canvas 2D when WebGPU is unavailable
  cursorBlink: true,
  theme: { background: "#111317", foreground: "#e6e3dc" },
});
term.open(document.getElementById("terminal")!);
term.write("Hello, \x1b[1mTermSplit\x1b[0m!\r\n");
```

Pass the output of your program to `term.write`, and send what `term.onData` gives you to the program.

| Use it from | Start here |
| --- | --- |
| The web | [packages/terminal](packages/terminal/README.md), the npm package |
| C, or any language that calls C | [blood/capi](blood/capi/README.md), with libraries for macOS and Linux on the [release page](https://github.com/smart-byte/termsplit-vt/releases) |
| Blood | [blood](blood/README.md), the guide to the engine |

You need [Blood](https://github.com/anomalyco/blood) only to build the engine from source. [CONTRIBUTING.md](CONTRIBUTING.md)
shows how.

## Benchmarks

| Inputs | | TermSplit VT | libghostty-vt |
| --- | ---: | ---: | ---: |
| Alacritty's recordings of fish, htop, tmux, vim and zsh | 7 | 966 MB/s | 217 MB/s |
| vtebench | 12 | 2,389 MB/s | 334 MB/s |
| Lines from `ghostty-gen styled` | 4 | 763 MB/s | 298 MB/s |
| `kitten __benchmark__` of Kitty | 3 | 979 MB/s | 494 MB/s |

We measured version 0.1.0 ourselves on a MacBook Pro with an Apple M3 Max. Each row is the geometric mean of its inputs, written in pieces of
1 KiB. TermSplit VT is called from Blood, and libghostty-vt through its C library. Through C, TermSplit VT averages
1,291 MB/s over all inputs instead of 1,356 MB/s, and libghostty-vt 291 MB/s. A program that also reads every
changed cell through C gets 253 MB/s from TermSplit VT and 191 MB/s from libghostty-vt, which is the faster one on
inputs of mostly plain text. [termsplit-vt-bench](https://github.com/smart-byte/termsplit-vt-bench) has every input and
result, says what is not measured, and repeats the run on your machine.

## Where it comes from

TermSplit VT is the Blood port of our Rust engine, and that one began as a port of the terminal core of
[Ghostty](https://github.com/ghostty-org/ghostty), known as libghostty. We made it much faster in Rust, and changed
how it stores text again when we moved it to Blood. Much of it still is Ghostty's work:

- **Follows Ghostty's code:** the protocols, key encoding, selection, images, and the rules for editing and
  reflowing the screen.
- **Its own:** how cells, styles and scrollback are stored, the paths for plain text, and snapshots. A cell carries
  its common styles itself, and a line of plain text takes one byte per character.
- **Behaves differently on purpose** in some places. [DIFFERENCES.md](blood/DIFFERENCES.md) lists them with the
  reasons, and `blood/provenance.json` names the Ghostty files that each file follows.

The npm package is derived from [coder/ghostty-web](https://github.com/coder/ghostty-web). Several protocols come
from [Kitty](https://sw.kovidgoyal.net/kitty/protocol-extensions/), and those for the status and the resuming of
programs from [Rex](https://www.superlogical.com/rex/docs/build/program-status).

## License

MIT, see [LICENSE](LICENSE). Some files of the Doom examples have other licenses, such as the GPL-2.0.
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) lists them and everything that the engine builds on. Please report
vulnerabilities as [SECURITY.md](SECURITY.md) describes.
