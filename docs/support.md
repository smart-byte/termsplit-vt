# What TermSplit VT supports

The table is about the engine and the C library. The npm package draws text and images and handles the keyboard, the
mouse, links, search and snapshots. It passes on notifications, progress, the working directory and clipboard requests
(OSC 52), but no drops and no requests of the Kitty clipboard protocol; [its
README](../packages/terminal/README.md#what-programs-can-use) has the details.

| Area | Support |
| --- | --- |
| Parser | ECMA-48 control sequences, DEC private modes, sequences and UTF-8 characters split across writes |
| Colors | 16, 256 and 24-bit colors, underline styles and colors, OSC 4, 10 to 19, 104 and 110 to 119 |
| Characters | Unicode 18 widths and grapheme clusters (mode 2027), DEC special graphics, the British set |
| Keyboard | Legacy encoding, modifyOtherKeys, the Kitty keyboard protocol with all its flags, and the key records of Windows consoles (mode 9001) |
| Mouse | X10, normal, button and any-event tracking; UTF-8, SGR, URXVT and SGR-pixel formats; pointer shapes |
| Images | Kitty graphics: direct and chunked transfer, PNG, placements, animation, Unicode placeholders; Sixel |
| Clipboard | OSC 52 and the Kitty clipboard protocol (OSC 5522), as events that you allow or refuse |
| Drag and drop | Drops into the terminal with the Kitty protocol (OSC 72), not drags out of it |
| Hyperlinks | OSC 8 |
| Shell marks | OSC 133: prompt, input and output, with selection of a command's output, jumps from prompt to prompt, and clicks that move the cursor of the shell |
| Reports | DA1, DA2, DA3, DSR, DECRQSS, XTVERSION, in-band size reports (mode 2048), and XTGETTCAP, which stays silent for names that it does not know, as in Ghostty |
| Rectangles | DECFRA, DECERA, DECSERA, DECCRA, DECCARA, DECRARA |
| Notifications | OSC 9, OSC 777 and, as events that you switch on, the Kitty protocol (OSC 99) with buttons, names of icons and answers |
| Your own protocols | OSC and APC sequences that the engine does not handle, as events that you switch on |
| Programs | Status reports (OSC 7501) and, in Blood only, resume reports (OSC 7577), as events that you switch on |
| Extensions | Kitty multiple cursors and, in Blood only, glyphs that a program registers |
| Resize | Reflow of wrapped lines when the width changes, in the scrollback too; for ConPTY without taking rows back from the scrollback |
| Selection and search | Words, lines, command output and rectangles; search through the whole scrollback |
| Snapshots | Save and restore of a terminal, even in the middle of a sequence |
| Export | Plain text, escape sequences and HTML |

## Limits

- No iTerm2 images. The engine opens no files: it asks the application for images in files and shared memory. The
  npm package refuses them.
- The checksum report of a rectangle (DECRQCRA) is not answered, because it would let a program read the
  screen.
- Scrollback is bounded by rows (`scrollback_rows`, 10,000 by default) and, when you set it, by bytes
  (`scrollback_bytes`).
- Every queue and every allocation that a program can cause has a bound:
  [the table](../blood/README.md#limits-against-hostile-programs).
- A `write` stops after about 10 ms of slow sequences. All of the input still takes its time, so a caller that has to
  stay responsive does its other work between two calls.
- We ran the checks on macOS arm64 and Linux arm64, and on Linux x86-64 in an emulator. There is no Windows
  build yet.

