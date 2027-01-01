# tsvt: the C interface of the terminal engine

tsvt is a terminal engine: it keeps the screen, the scrollback, the modes, the images, the selection
and the search of one terminal. The program feeds it output, takes the events and the replies it
produces, and draws the rows that changed. The library performs no I/O and calls no callbacks. Every
terminal is a handle that `tsvt_new` returns and `tsvt_free` frees; the handles of a process are kept
in one table, which holds at most 65535 of them.

The engine is written in Blood. The library is one static archive (`libtsvt.a`, with the Blood
runtime inside) and one shared library. The interface is in `tsvt.h`, which compiles as C99 and C++11
and needs a 64-bit platform.

## Get it

The release archives are on the release page of the repository, one per target:

- `tsvt-VERSION-aarch64-macos.tar.gz`: macOS 14.4 or newer on arm64.
- `tsvt-VERSION-x86_64-linux-gnu.tar.gz` and `tsvt-VERSION-aarch64-linux-gnu.tar.gz`: Linux with glibc.
  They are built on Debian 11 (glibc 2.31) and use glibc symbols up to GLIBC_2.17.
- `tsvt-VERSION-x86_64-linux-musl.tar.gz` and `tsvt-VERSION-aarch64-linux-musl.tar.gz`: Linux with musl.

Each archive unpacks into a folder of its own name: `include/tsvt.h`, `lib/libtsvt.a`, the shared
library with its links, `lib/pkgconfig/tsvt.pc`, `examples/first_steps.c`, a short README, the license
and the notices. macOS x86_64 and Windows are not in this release. `SHA256SUMS` lists the checksums; put it beside
the archive and check, on Linux with `sha256sum` in place of `shasum -a 256`:

```sh
shasum -a 256 --ignore-missing -c SHA256SUMS
```

On macOS a browser marks the archive as downloaded, and macOS then holds back a program that loads the shared
library. `xattr -dr com.apple.quarantine FOLDER` removes the mark from the unpacked folder.

## Build

In `blood/capi`, for this machine:

```sh
blood pkg fetch
c/build.sh OUT
```

Targets: macOS arm64, and Linux x86_64 and aarch64 with glibc or musl. The Blood compiler emits
static libraries only for macOS arm64 and for Linux ELF targets, so macOS x86_64 and Windows are not
part of this release. The script builds for the machine it runs on. `c/release.sh OUT_DIR` builds the
release archives for the other targets in containers; it runs on macOS with Docker and python3.

The script needs `blood` on the PATH and a C compiler (`clang`, or `CC`), unless `TSVT_PREBUILT_BLOOD`
names a static library that was built elsewhere. When `blood` cannot find the LLVM archiver, set
`BLOOD_LLVM_BIN` to the folder that holds `llvm-ar`. It writes into `OUT`:

- `libtsvt.a`: static library, use it with `-lpthread` on Linux. It holds machine code, so any linker
  can use it, and no global names besides the functions of the header, so nothing in a program clashes
  with it. A program links the whole engine even when it calls few functions. On macOS arm64 with
  Apple clang 21, `clang -O2 -I OUT c/examples/first_steps.c OUT/libtsvt.a -lpthread -ldl -lm` gives a
  program of about 2.1 MB, and with `-Wl,-dead_strip` added about 1.2 MB. On Linux x86_64 with glibc, GCC
  14.2 (Debian 13) gives about 2.4 MB for the same command, and 2.0 MB with `-Wl,--gc-sections`.
- `libtsvt.<major>.dylib` on macOS, `libtsvt.so.<major>` on Linux, with the full version in the
  file name, the install name or the soname, and the short links `libtsvt.dylib` or `libtsvt.so`.
- `tsvt.h` and `tsvt.pc`.
- `tsvt_test`, `tsvt_fuzz` and one `example_*` program per file in `c/examples`. The script runs
  them, and it fails when the global names of a library differ from the functions of the header.
  The test, fuzz and example programs run with AddressSanitizer and UndefinedBehaviorSanitizer, and
  the shim is built with them, unless `TSVT_SANITIZE=none` is set.
- With `cmake` on the PATH, the script also builds and runs the CMake project of the next section.

Link with the compiler. The shared library is found at run time through the rpath, which must be an
absolute path, so the examples give `$PWD/OUT`. The first line takes the shared library, the second the static
one. The third needs `pkg-config`; in an unpacked archive the path is `lib/pkgconfig`:

```sh
cc app.c -I OUT -L OUT -Wl,-rpath,"$PWD/OUT" -ltsvt -lpthread -o app
cc app.c -I OUT OUT/libtsvt.a -lpthread -ldl -lm -o app
cc app.c $(PKG_CONFIG_PATH=OUT pkg-config --cflags --libs tsvt) -Wl,-rpath,"$PWD/OUT" -o app
```

With CMake, look for the header and the library in `TSVT_DIR`. This `CMakeLists.txt` finds them in the folder
`OUT` and in an unpacked archive of a release. It is `c/cmake/CMakeLists.txt` of the repository, and `build.sh`
builds it with `c/examples/first_steps.c` as `app.c`:

```cmake
cmake_minimum_required(VERSION 3.18)
project(app C)
find_path(TSVT_INCLUDE tsvt.h PATHS ${TSVT_DIR} PATH_SUFFIXES include REQUIRED NO_DEFAULT_PATH)
find_library(TSVT_LIBRARY tsvt PATHS ${TSVT_DIR} PATH_SUFFIXES lib REQUIRED NO_DEFAULT_PATH)
add_executable(app app.c)
target_include_directories(app PRIVATE ${TSVT_INCLUDE})
target_link_libraries(app PRIVATE ${TSVT_LIBRARY})
```

```sh
cmake -S app -B build -DTSVT_DIR="$PWD/OUT"
cmake --build build
```

## First program

`c/examples/first_steps.c` writes styled text into a terminal and reads the screen back:

```c
/* Feeds program output to a terminal, reads the screen back and prints it as plain text. */
#include "tsvt.h"

#include <stdio.h>
#include <string.h>

int main(void)
{
    tsvt_config config;
    tsvt_config_init(&config);
    config.cols = 24;
    config.rows = 3;

    tsvt_terminal terminal = tsvt_new(&config);
    if (!terminal) {
        fprintf(stderr, "tsvt_new failed\n");
        return 1;
    }

    const char *output = "\x1b[1mhello\x1b[0m, terminal\r\n\xe4\xb8\xad\xe6\x96\x87";
    tsvt_write(terminal, (const uint8_t *)output, strlen(output));

    /* The first update of a terminal reports every row. Later ones report what changed since
     * tsvt_mark_drawn. */
    if (tsvt_update(terminal) == TSVT_DAMAGE_ALL) {
        tsvt_mark_drawn(terminal);
    }

    /* A text that does not fit is not written; the length is then the size that it needs. */
    uint8_t text[256];
    size_t length = tsvt_format(terminal, NULL, text, sizeof text);
    if (length <= sizeof text) printf("%.*s\n", (int)length, (const char *)text);

    tsvt_cell cells[24];
    size_t columns = tsvt_read_row(terminal, 0, cells, 24);
    printf("row 0 has %zu columns, first is %s\n", columns, (cells[0].attributes & TSVT_ATTR_BOLD) ? "bold" : "plain");

    uint32_t column = 0, row = 0, flags = 0;
    tsvt_cursor(terminal, &column, &row, &flags);
    printf("cursor at column %u, row %u\n", column, row);

    tsvt_free(terminal);
    return 0;
}
```

## Rules

**Handles and threads.** `tsvt_new` returns a handle, a 64-bit number that is never zero. A process
holds up to 65535 handles at a time. Any thread may use a handle, one call at a time. A call that
finds its handle busy, freed or zero returns the failure value of its function and changes nothing.
Busy and invalid look the same, so threads that share a terminal need a lock of their own.
`tsvt_free` returns false while another thread is in a call on the handle, and the terminal stays
alive; call it again once that call has returned.

**Failure values.** The general rule is in the comment at the top of `tsvt.h`: functions that return a
size or a count return `SIZE_MAX` for an invalid handle, `false` for a bool, and `TSVT_DAMAGE_NONE` from
`tsvt_update`. A function with another failure value names it in its own comment.

**Buffers.** Output goes into a buffer that the caller gives with its capacity. The function returns
the length it needs. A buffer that is too small gets nothing written, so retry with the returned
length. The exception is `tsvt_take_replies`, which copies as many bytes as fit. A null pointer counts
as an empty buffer; a null input with a nonzero length is refused. `tsvt_write` and the other input
functions take the real length of their input and keep copies of what they need later. An output buffer
must not overlap an input; such a call gets the failure value of its function.

**Write size.** `tsvt_write` takes any length and returns how many bytes it used. Pass the input in the
pieces you read it in; an unused rest is passed again. After about 10 ms of sequences that are slow for their
length, `tsvt_write` uses fewer bytes than it was given, so that you can do other work before you pass the rest.
Nothing has to wait in the queues then.

**Events.** `tsvt_next_event` takes the oldest event: its kind goes to `*kind` and its payload to the
buffer. The payload layouts are in the comment of `enum tsvt_event_kind`. A payload that does not fit
stays queued and the next call with enough room gets the same event. An event without a payload, such as a
bell, always fits: the first call takes it, also with a null buffer. There is no call that discards an
event. When 1024 events or 1 MiB of replies wait, `tsvt_write` uses fewer bytes than it was given, so
drain both queues and pass the rest again. A terminal that was created with `events = false` queues no
events, but its replies still have to be taken.

**Size requests.** A program can ask for another size with `TSVT_EVENT_RESIZE_REQUEST`: an XTWINOPS
sequence (`CSI 8 ; rows ; cols t`), or DECCOLM (`CSI ? 3 h` and `CSI ? 3 l` with mode 40), which asks for
132 or 80 columns. The library never changes the size by itself. `tsvt_write` returns right after the
request, so call `tsvt_resize` and then pass the rest of the text, which is laid out for the new size.
A caller that does not resize ignores the event.

**Replies.** `tsvt_take_replies` returns the bytes that the program must receive, in order: device
attributes, cursor position reports, color answers, clipboard answers. Write them to the pseudo-terminal
of the program.

**Row numbers.** `tsvt_read_row` and `tsvt_row_flags` count rows from the oldest kept row: index zero
is the first row of the scrollback, and the screen starts at index `tsvt_scrollback_rows`. The
absolute number of index zero is `tsvt_first_row`. A row keeps its absolute number while text scrolls;
`tsvt_first_row` grows when the oldest rows leave a full scrollback. A resize rewraps the text, which
`tsvt_resizes` counts, and absolute numbers stored before that name other text. To keep a selection or the
place of a view, resize with `tsvt_resize_with_points`, which moves such points with their text.

**Windows.** In front of a pseudoconsole (ConPTY), call `tsvt_set_resize_pulls_scrollback(t, false)`, so that a resize
does what the console does. While the console asks for it, which `tsvt_mode(t, 9001, false)` tells, encode keys with
`tsvt_key_encode_win32`, so that programs hear of every key.

**Prompts.** With a shell that marks its prompts (OSC 133), `tsvt_prompt_above` and `tsvt_prompt_below` find
the row to scroll to, and `tsvt_prompt_click_encode` turns a click into what moves the cursor of the shell.

**Drawing with damage.** Call `tsvt_update` before drawing. `TSVT_DAMAGE_NONE` means nothing changed,
`TSVT_DAMAGE_ROWS` means draw the rows for which `tsvt_row_changed` is true, and `TSVT_DAMAGE_ALL`
means draw everything. Call `tsvt_mark_drawn` after drawing. A cursor that only moves can leave
`TSVT_DAMAGE_NONE`, so compare `tsvt_cursor` with the one that you drew. `tsvt_update` never waits. While DEC mode 2026
is set (see `tsvt_mode`), a program is in the middle of a picture: keep the previous picture on screen
for no longer than about a second, then draw the new one. The embedder does that wait;
`c/examples/render_loop.c` shows the loop without it.

**Images.** A terminal shows images only when `graphics_bytes` in the configuration is not zero. Give it
the size of a cell with `tsvt_set_cell_size`: the size of an image on the screen follows from it.
`tsvt_images` lists what to draw, each with its place, its size and the part of the image to show.
Programs can send Sixel images, too, once the size of a cell is set. Such an image belongs to the cells under it, so ask
for the list again whenever rows changed.
Images that a program shows through Unicode placeholder cells come from `tsvt_placeholder_images`, row by
row, in the same form. Animations move on when the embedder calls `tsvt_images_tick` at the time it asks
for in `next_ms`. A program on the same machine can also leave an image in a file or in shared memory. With
`TSVT_CAN_READ_IMAGE_FILES` that comes as `TSVT_EVENT_IMAGE_FILE`, and `tsvt_answer_image_file` takes the
bytes; the library opens no files, and the header says what to check before you do.

**Notifications.** OSC 9 and OSC 777 come as `TSVT_EVENT_NOTIFICATION`. The protocol of Kitty (OSC 99) with
buttons, icons, urgency and answers is off until `tsvt_set_notifications` says what the embedder can do with
it. Then `TSVT_EVENT_KITTY_NOTIFICATION` has a whole notification, also one that came in pieces, and
`tsvt_notification_activated` and `tsvt_notification_closed` tell the program what became of it.

**Your own sequences.** With `tsvt_set_unknown_sequences`, every OSC and APC that the library does not
handle comes as `TSVT_EVENT_UNKNOWN_SEQUENCE`.

**Clipboard and drag and drop.** A text that a program puts on the clipboard with OSC 52 always comes as
`TSVT_EVENT_CLIPBOARD_TEXT`, and the embedder decides whether it gets there. Programs can read the
clipboard only with `TSVT_CAN_READ_CLIPBOARD`, and write to it with OSC 5522 only with
`TSVT_CAN_WRITE_CLIPBOARD`; `tsvt_set_capabilities` sets both. Such a write gets its own number; at most
16 requests are open, and the oldest is answered `TSVT_CLIPBOARD_BUSY` when a new one comes. Each kind of
request has its own answer, and the program waits until it gets it: an OSC 5522 write is answered with
`tsvt_finish_clipboard_write`, an OSC 5522 read with `tsvt_add_clipboard_data` and
`tsvt_finish_clipboard_read`, and an OSC 52 query with `tsvt_answer_clipboard`. Programs can take
drops only with `TSVT_CAN_DRAG_AND_DROP`: `tsvt_drag_move` offers a drag to the program, and
`tsvt_drag_add` and `tsvt_drag_drop` give it the data.

**Limits.** `tsvt_new` and `tsvt_resize` accept at most 10000 columns and rows. The scrollback takes at
most 1000000 rows. A title is cut to at most 1024 bytes, between two characters. A title or directory
body (the bytes after `OSC 0 ;`, `OSC 2 ;` or `OSC 7 ;`) longer than 2047 bytes is ignored whole; a
directory keeps at most 2047 bytes. `tsvt_set_text` takes at most 4096 bytes. A palette has 256 entries.
`tsvt_set_device` returns false for more than 32 features. A drag keeps at most `TSVT_MAX_DRAG_ITEMS`
items for its drop.

**Memory.** The scrollback stores text as it comes, so that output never waits. Once there was none for a few
seconds, call `tsvt_compact_scrollback` until it returns false: rows with characters beyond Latin-1, or with
many colors, then take a third to a half of the memory.

**Snapshots.** `tsvt_snapshot` writes the whole terminal as bytes and `tsvt_restore` reads them back.
A snapshot has no checksum: a changed snapshot with the right structure restores as it is.
`tsvt_restore` returns false for data that is not a snapshot, or whose screen has more than 4,194,304
cells, and leaves the terminal unchanged. A snapshot has no images, unless `tsvt_snapshot_with_images` writes
it, and lacks a few other things; [the guide to the engine](../README.md#snapshots) lists them.

**Showing a terminal in another one.** Only this library reads snapshots. For any other terminal, such as the
one of a user who attaches to a session, write the screen with `tsvt_format`, set to `TSVT_FORMAT_VT`,
`TSVT_FORMAT_EVERYTHING` and `unwrap`, and send the bytes to a new terminal of the same size. The copy has the
rows, the scrollback, the colors, the modes and the cursor. It does not have images, the screen that is not
shown, the saved cursor, the prompt marks of the shell and the protection of characters.
