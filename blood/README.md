# Embedding TermSplit VT from Blood

This guide is for a program written in [Blood](https://github.com/anomalyco/blood) that embeds the
terminal engine `tsvt`. The code in it is copied from the files of `examples/`, which the test suite
runs. The packages are `tsvt` (the engine), `tsvt-c` (the C
library, see [capi/README.md](capi/README.md)), `tsvt-wasm` (the browser module) and `tsvt-examples`
(the programs of this guide). The toolchain is Blood 0.0.28, as `workspace.blood` names it; see
[CONTRIBUTING.md](../CONTRIBUTING.md) for how to install it.

The engine does no input and output itself. It reads no clock and calls no function of the embedder.
The program feeds it bytes, reads what changed, and sends the replies and the encoded input back to
its own pseudo-terminal, window or socket.

## Life of a terminal

A terminal is a value that owns its memory. Create it with a `Config`, feed it bytes with `write`,
drain what it reports, and read the rows that it changed. The first program of the examples
(`examples/hello.blood`) does that for a 20 by 3 terminal:

```blood
    let t = tsvt.Terminal.new(tsvt.Config { cols: 20, rows: 3 })
    let _ = t.write(std.bytes.of_str("\x1b[1mhello\x1b[0m\r\nworld"))
    let c = t.cursor()
```

`write` takes the bytes of one read and returns how many of them it used. It stops early when the event queue
or the reply buffer is full, after an event with more than 64 KiB of data, after a request for
another size (`ResizeRequest`) or an image in a file (`ImageFile`), and after about 10 ms of slow sequences.
The caller keeps the rest, drains the events and the replies, and writes again. Drain both even when you have
no use for one of them: while either is full, `write` uses no more input. After a size request, call
`Terminal.resize` before you write the rest, because the rest is often laid out for the new size. The loop of
`examples/streaming.blood` drains and writes again:

```blood
fn feed(mut t: tsvt.Terminal, bytes: [u8]) {
    let at: u64 = 0
    while at < bytes.len() {
        at += t.write(bytes[at..bytes.len()])
        if at < bytes.len() { drain(mut t) }
    }
}
```

`examples/resize.blood` answers each size request in the same loop:

```blood
fn feed(mut t: tsvt.Terminal, bytes: [u8], mut replies: std.bytes.Bytes) -> u64 {
    let at: u64 = 0
    let resizes: u64 = 0
    while at < bytes.len() {
        at += t.write(bytes[at..bytes.len()])
        t.take_replies(mut replies)
        while t.next_event() is .Some(e) {
            match e {
                .ResizeRequest { cols, rows } => {
                    // Zero keeps that side as it is.
                    t.resize(if cols == 0 { t.cols() } else { cols }, if rows == 0 { t.rows() } else { rows })
                    // The program may have asked for a report of every new size.
                    t.take_replies(mut replies)
                    resizes += 1
                }
                _ => {}
            }
        }
    }
    resizes
}
```

```blood
fn drain(mut t: tsvt.Terminal) {
    let replies = std.bytes.Bytes.new()
    t.take_replies(mut replies)
    while t.next_event() is .Some(_) {}
}
```

A sequence or a UTF-8 character that one read cuts in two is kept until the rest arrives. The
engine's own tests check a character that is split over two writes.

## Reading rows

Rows are numbered by absolute number. `t.first_row()` is the number of the oldest row that is still kept,
and `read_row(index, mut row)` takes `index` counted from that row. A row keeps its number while text
scrolls. The index of screen row `y` is `t.scrollback_rows() + y`. `Row` holds the cells of one row,
at most `row.used` of them, and the runs of cells that look the same. The scalars of a cell come from
`row_scalars`, and its style from `run_style`:

```blood
fn row_text(t: tsvt.Terminal, index: u64) -> str {
    let row = tsvt.Row.new()
    let out = std.bytes.Bytes.new()
    if !t.read_row(index, mut row) { return "" }
    for x in 0..row.used {
        if row.cells.get(x) & tsvt.CELL_WIDTH >= tsvt.WIDTH_TAIL { continue }
        let scalars = std.buf.new<u32>()
        t.row_scalars(row, x, mut scalars)
        if scalars.len() == 0 { out.push_byte(' ') }
        for i in 0..scalars.len() { out.push_scalar(scalars.get(i)) }
    }
    std.text.from_utf8_lossy(out.view_of())
}
```

A cell whose width is `WIDTH_TAIL` is the second column of a wide character and has no text of its own.
`row.flags` carries `ROW_WRAP` when the text goes on in the next row, `ROW_CONTINUED` when it came from
the row above, and the prompt flags of OSC 133.

`resize` rewraps the text and gives the rows new numbers. `resize_with_points` also moves points with their
text, such as the ends of a selection or the first row of a view that is scrolled back.

## Events and replies

Two kinds of output leave the engine. Events tell the embedder what changed. Replies are the answers that
a program asked for, such as the status report `ESC [ 5 n` (answered with `ESC [ 0 n`), and they must go
back to the program in the order they were made.

`Terminal.next_event` returns the oldest event:

| Event | Meaning |
| --- | --- |
| `Bell` | BEL, outside a string |
| `TitleChanged`, `DirectoryChanged` | The new title or working directory; `t.title()` and `t.working_directory()` return the current one |
| `Notification`, `Progress` | OSC 9 and OSC 777, and OSC 9;4 |
| `KittyNotification`, `CloseNotification` | The [notifications of Kitty](https://sw.kovidgoyal.net/kitty/desktop-notifications/) (OSC 99), put together from their parts. They come only after the embedder has set `t.host.notifications`, which says what it can do with them. `t.notification_activated(id, button)` and `t.notification_closed(id)` tell the program what became of one. Data of icons and the question which notifications are open are ignored. |
| `UnknownSequence` | An OSC or APC that the engine does not handle, for a protocol of your own. It comes only after the embedder has set `t.host.unknown_bytes`, the most bytes to keep of one. |
| `ClipboardText` | OSC 52: a text for the clipboard. It always comes; the embedder decides whether it gets there. |
| `ClipboardQuery`, `ClipboardWrite`, `ClipboardRead` | OSC 52 and OSC 5522. They come only after the embedder has set `t.host.clipboard_read` or `t.host.clipboard_write`; `t.host.clipboard_query` is enough for `ClipboardQuery`. The answers go through `answer_clipboard`, `finish_clipboard_write` and `finish_clipboard_read`. |
| `DragAndDrop` | The Kitty drag and drop protocol. A program gets an answer only after the embedder has set `t.host.drag_and_drop`. |
| `ImageFile` | The program left an image in a file or in shared memory. It comes only after the embedder has set `t.host.image_files`. Give the bytes to `answer_image_file` before you write the rest of the output; the engine opens no files. |
| `Program`, `Resume`, `ColorChanged`, `ResizeRequest` | The program status and resume protocols, color changes, and size requests |
| `Prompt` | OSC 133 shell marks, with the row of the mark, and for the end of a command its exit code. `t.cursor_at_prompt()` tells whether the shell waits for a command, `t.prompt_click()` how it wants to hear of a click there, and `t.prompt_click_encode(at, mut out)` writes what to send for one. `t.prompt_above(row)` and `t.prompt_below(row)` find the prompts to scroll to. |
| `Reset` | RIS. It also ends the progress and the program status that the program reported. |

`Config.events: false` switches the queue off. The queue holds 1024 events and the reply buffer 1 MiB; at
either limit `write` stops early, as described above, and also after an event with more than 64 KiB of
data. With the queue off, `write` does not stop for size requests, and the size requests are not
reported. Images in files are then refused.

The example `examples/pty_shell.blood` starts `/bin/sh` on a pseudo-terminal. The shell runs one short
script that prints escape sequences; the example is not an interactive shell session. The loop below
writes the output into the terminal, prints each event, and sends every reply back to the process:

```blood
fn feed(mut t: tsvt.Terminal, mut report: std.bytes.Bytes, mut reply: std.bytes.Bytes, bytes: [u8]) {
    let at: u64 = 0
    while at < bytes.len() {
        at += t.write(bytes[at..bytes.len()])
        t.take_replies(mut reply)
        while t.next_event() is .Some(e) {
            report.push_str(event_text(t, e))
            report.push_byte('\n')
        }
    }
}
```

```blood
fn event_text(t: tsvt.Terminal, e: tsvt.Event) -> str {
    match e {
        .Bell => "bell"
        .TitleChanged => "title ${std.text.from_utf8_lossy(t.title())}"
        .DirectoryChanged => "directory ${std.text.from_utf8_lossy(t.working_directory())}"
        .Prompt(p) => match p.mark {
            .PromptStart => "prompt start"
            .InputStart => "prompt input"
            .OutputStart => "prompt output"
            .CommandEnd => "prompt end"
        }
        _ => "other"
    }
}
```

## Drawing with damage

`Frame` remembers which rows were drawn last. `update` brings the frame up to date and says what changed
since the last call: `Damage.Nothing`, `Damage.Rows` or `Damage.All`. `All` is reported for the first
frame, after a resize, and after a change of the default colors. `row_changed` tells which rows to draw
again, and `drawn` clears the marks once the rows are on the screen. `examples/damage.blood` draws one
frame and then the next:

```blood
pub fn draw_frame(mut t: tsvt.Terminal, mut frame: tsvt.Frame) -> str {
    let damage = t.update(mut frame)
    let out = std.bytes.Bytes.new()
    out.push_str(match damage {
        .Nothing => "nothing"
        .Rows => "rows"
        .All => "all"
    })
    out.push_byte('\n')
    for y in 0..t.rows {
        if !frame.row_changed(y) { continue }
        out.push_str("${y}: ${row_text(t, t.scrollback_rows() + y)}\n")
    }
    frame.drawn()
    std.text.from_utf8_lossy(out.view_of())
}
```

A row whose wrap or prompt flags changed counts as changed even when its text did not. A viewer that keeps
drawn rows by `Frame.row_revision` can reuse them after a scroll: `Frame.rows_moved` says when that
happened.

## Colors and themes

The embedder sets the default colors and the palette, and programs may change them with OSC 4, OSC 10 to
19, OSC 104 and OSC 110 to 119. Set the foreground and the background before the first `write`: programs
ask for them to choose a light or a dark theme, and get no answer while they are not set. `set_default_color`
takes a `ColorSlot`: the foreground, the background, the cursor, one palette entry or the whole palette.
`clear_default_color` takes such a default back, for a new theme that leaves a color out. `Terminal.color` and
`Terminal.palette` read the current values, and `replaced_color` tells whether a program changed a slot.
`examples/colors.blood` shows the three states of the background:

```blood
pub fn color_report() -> str {
    let t = tsvt.Terminal.new(tsvt.Config { cols: 10, rows: 2 })
    t.set_default_color(tsvt.ColorSlot.Background, tsvt.Rgb { r: 9, g: 9, b: 9 })
    let set = rgb_text(t.color(tsvt.ColorSlot.Background))
    let _ = t.write(std.bytes.of_str("\x1b]11;rgb:01/02/03\x07"))
    let program = rgb_text(t.color(tsvt.ColorSlot.Background))
    let replaced = t.replaced_color(tsvt.ColorSlot.Background).is_some()
    let _ = t.write(std.bytes.of_str("\x1b]111\x07"))
    let reset = rgb_text(t.color(tsvt.ColorSlot.Background))
    "set ${set}; program ${program}; replaced ${replaced}; reset ${reset}\n"
}
```

## Input

The encoders turn a key, a mouse event, a paste or a focus change into the bytes that a program expects.
`key_encode` takes the key, the text of the key, the options from `Terminal.key_options` and the output. It
uses the legacy encoding unless one of the Kitty keyboard flags is set, and it appends nothing when it fails.
In front of a pseudoconsole of Windows (ConPTY), turn `Host.resize_pulls_scrollback` off, so that a resize does what the
console does. While the console asks for it (`Terminal.has_mode(MODE_WIN32_INPUT)`), set `KeyOptions.win32_input`, so
that programs hear of every key.
The text is what the key types without Ctrl or Alt. Leave out a control character, such as U+0003 for Ctrl+C:
the encoder finds the bytes from the key and the modifiers.
The first arrow key below is encoded in the legacy way; the second one comes after the program turned on
application cursor keys (DECCKM). `press` builds the key event:

```blood
fn press(key: tsvt.Key, mods: tsvt.KeyMods) -> tsvt.KeyEvent {
    tsvt.KeyEvent { action: .Press, key, modifiers: mods, consumed: tsvt.KeyMods {}, composing: false, unshifted_codepoint: 0 }
}
```

```blood
    let arrow = std.bytes.Bytes.new()
    let _ = tsvt.key_encode(press(tsvt.Key.ArrowUp, tsvt.KeyMods {}), b"", t.key_options(), mut arrow)
    report.push_str(show(arrow.view_of()))
    report.push_byte('|')

    let _ = t.write(std.bytes.of_str("\x1b[?1h"))
    let arrow_app = std.bytes.Bytes.new()
    let _ = tsvt.key_encode(press(tsvt.Key.ArrowUp, tsvt.KeyMods {}), b"", t.key_options(), mut arrow_app)
    report.push_str(show(arrow_app.view_of()))
```

`paste_encode` adds the bracketed-paste markers when its flag is set, and `focus_encode` writes `CSI I` or
`CSI O`. `mouse_encode` follows the mouse mode that the program set, in X10, normal, UTF-8, SGR, URXVT or
pixel format, and it needs the size of the cells. The mouse part of `examples/input.blood`:

```blood
    let size = tsvt.MouseSize { screen_width: 100, screen_height: 40, cell_width: 10, cell_height: 20, padding_top: 0, padding_bottom: 0, padding_right: 0, padding_left: 0 }
    let options = tsvt.MouseOptions { event_mode: t.mouse_events(), format: t.mouse_format(), size, any_button_pressed: false }
    let event = tsvt.MouseEvent { action: .Press, button: .Some(.Left), modifiers: tsvt.MouseModifiers {}, position: tsvt.MousePosition { x: 15.0, y: 25.0 } }
    let mouse = std.bytes.Bytes.new()
    let state = tsvt.MouseState { last_cell: .Untracked }
    let _ = tsvt.mouse_encode(event, options, mut state, mut mouse)
    report.push_str(show(mouse.view_of()))
```

The whole example prints one line of escapes for these encoders; its test checks that line.

## Selection and copying

A selection is two points, each a row number and a column, and a flag for rectangles. `select_word`,
`select_line`, `select_output` and `select_all` choose ranges from the terminal itself, and
`selection_adjust` moves one end. The rows are absolute numbers, so a selection keeps its place while text
scrolls into the scrollback. `format` writes the text under it, with `kind` as plain text, VT sequences or
HTML:

```blood
fn selected_text(t: tsvt.Terminal, sel: tsvt.Selection) -> str {
    let out = std.bytes.Bytes.new()
    t.format(tsvt.FormatOptions { selection: .Some(sel), unwrap: true }, mut out)
    std.text.from_utf8_lossy(out.view_of())
}
```

For drawing, `selection_columns` names the first and the last selected column of a row:

```blood
    let .Some(span) = t.selection_columns(line, first + 1) else { return "nothing to highlight" }
```

## Search

`Search.new` takes the needle as bytes, and matching ignores ASCII case. `update` follows the screen after
the terminal changed, `step` brings in older scrollback a few rows at a time, and `get` returns a match with
its first and last cell as absolute rows. `examples/selection.blood` finds two matches and selects the word
under the second one:

```blood
    let search = tsvt.Search.new(b"alpha")
    search.update(t)
    let out = std.bytes.Bytes.new()
    out.push_str("matches: ${search.count()}\n")
    let .Some(m) = search.get(1) else { return "no match" }
    let first = t.first_row()
    out.push_str("second match: ${m.start.row - first},${m.start.x} to ${m.end.row - first},${m.end.x}\n")
    let at = tsvt.Point { row: m.start.row, x: m.start.x + 1 }
    let .Some(word) = t.select_word(at, tsvt.DEFAULT_WORD_BOUNDARIES) else { return "no word" }
```

## Images

Images come from the Kitty graphics protocol and as Sixel. Their placements are read with `images` and
`image`, and their pixels with `image_pixels`, which gives the pixels in the format that `ImageInfo.format`
names, eight bits per channel. `tick_images(now_ms)` advances the animations: it returns
`ImageTick { changed, next_delay_ms }`, where `next_delay_ms` is the time until the next frame of an
animation, or `None` when nothing animates. `images_revision` changes when the images or their placements do.

An `ImagePlacement` names the cell where the image starts and the offset inside of that cell, the part of the
image to show, and the size to draw it at in pixels, which need not fill the cells. Set `Host.cell_width` and
`Host.cell_height` first: all of this depends on them, and without them a program is told that there is no
Sixel. A Sixel image belongs to the cells under it, so it has one placement for each rectangle of them that is
left, always with `z` -1, and its list changes with the cells and not only with `images_revision`. Images that
a program shows through Unicode placeholder cells come from `placeholder_images`, row by row, in the same
form. `images_above` also lists what is in the scrollback, for a renderer that scrolls back. Image data is
stored only up to `Config.graphics_bytes`; an image that does not fit gets `ENOSPC: image storage full` in the
reply to the program.

```blood
pub fn images_report() -> str {
    let t = tsvt.Terminal.new(tsvt.Config { cols: 10, rows: 3 })
    let before = t.images_revision()
    let _ = t.write(std.bytes.of_str("\x1b_Ga=t,i=1,f=24,s=1,v=1;/wAA\x1b\\"))
    let _ = t.write(std.bytes.of_str("\x1b_Ga=p,i=1,c=1,r=1;\x1b\\"))
    let shown: Vec<tsvt.ImagePlacement> = Vec.new<tsvt.ImagePlacement>()
    t.images(mut shown)
    let info = match t.image(1) {
        .Some(i) => "${i.width}x${i.height}"
        .None => "missing"
    }
    let pixels = match t.image_pixels(1) {
        .Some(px) => "${px[0]},${px[1]},${px[2]}"
        .None => "none"
    }
    let tick = t.tick_images(0u64)
    "placements ${shown.len()}; size ${info}; pixels ${pixels}; changed ${t.images_revision() != before}; animated ${tick.next_delay_ms.is_some()}\n"
}
```

## Snapshots

`snapshot` writes both screens, the scrollback, the modes, the styles and hyperlinks, and a sequence that is
still incomplete, and with `images` the images as plain pixels; `images_bytes` tells how much they
add. Left out are extra cursors, registered glyphs, a clipboard write and a notification that are still
arriving (OSC 5522 and OSC 99), the permissions that the user gave for such writes and reads, the registration
of a program for drops (OSC 72) and an image in a file that waits for its answer. `restore` takes the size and
the state from the bytes and keeps the `Config`, the `Host` and the default colors of the terminal that
restores; it returns an error for bytes it cannot read and for a screen of more than 4,194,304 cells. Apart
from what is left out, a restored terminal goes on exactly like the original:

```blood
pub fn snapshot_report() -> str {
    let original = tsvt.Terminal.new(tsvt.Config { cols: 8, rows: 2 })
    feed(mut original, b"\x1b[31mone\r\ntwo\x1b[1;3")
    let saved = std.bytes.Bytes.new()
    original.snapshot(mut saved)
    let copy = tsvt.Terminal.new(tsvt.Config { cols: 8, rows: 2 })
    let .Ok(_) = copy.restore(saved.view_of()) else { return "restore failed" }
    feed(mut original, b"1mX")
    feed(mut copy, b"1mX")
    let same = screen_text(original) == screen_text(copy)
    "${screen_text(copy)} same=$same"
}
```

Only this engine reads snapshots. Version 0.1 reads those of later versions as long as they have no images
and none of the modes 80, 8452 and 9001 is set.
For any other terminal, such as the one of a user who attaches to a session, write the screen as VT sequences
and send them to a new terminal of the same size:

```blood
    original.format(tsvt.FormatOptions { kind: .Vt, unwrap: true, extra: tsvt.FORMAT_ALL }, mut out)
```

The copy has the rows, the scrollback, the palette, the modes and the cursor. The default colors are written
only when you pass them, as `foreground` and `background`; `Terminal.color` gives those that the program set.
The copy lacks:

- images and what a snapshot leaves out,
- the screen that is not shown and the saved cursor,
- the colors of the cursor and of the selection,
- mode 3 (132 columns), which would ask for another size,
- the prompt marks of the shell and the protection of characters.

Where a program switched grapheme clusters (mode 2027) on or off, older text can also take another width.

Snapshots and VT sequences contain the text the terminal showed. Treat them as session data.

## Threads and ownership

A `Terminal` is one owned value, and Blood's ownership rules decide where it lives. The engine has no locks,
so one terminal is used by one task at a time. A program that drives a terminal from a worker moves it there,
or moves the bytes to the thread that owns it through a channel. Events, replies, rows, selections and
snapshots are copies that the caller owns. What comes back as a slice, such as `title`, `working_directory`,
`cluster` and `image_pixels`, is borrowed from the terminal: copy it before the next call that changes the
terminal.

## Limits against hostile programs

Every input is bounded. The limits are these:

| Limit | Value |
| --- | --- |
| Queued events | 1024, or one with more than 64 KiB of data; `write` stops after the sequence that reaches the limit, and one sequence adds at most about 1,000 |
| Waiting replies | 1 MiB; `write` stops after the sequence that reaches the limit |
| Scrollback | `Config.scrollback_rows`, default 10,000 rows; `scrollback_bytes`, by default without a limit, caps what the contents of all but the newest rows need, at most 1,024; their buffers can be larger by half |
| Kitty graphics memory per screen | `Config.graphics_bytes`, default 320,000,000 bytes (0 in the C library), and as much again for an image that is still arriving; zero turns images off |
| Kitty image placements per screen | 4096 |
| Kitty images per screen | 4096; a new image past that removes older ones |
| Kitty command payload | 65 MiB after encoding |
| Name of a file or of shared memory with an image | 4096 bytes; a longer one is refused |
| Kitty decoded image | 400 MiB; at most 10,000 pixels per side |
| Kitty animation frames per screen | 65,536, summed over all images of the screen |
| Glyph protocol request | 1 MiB; 65,536 bytes of decoded payload |
| Registered glyphs | 1024, and 16 MiB together; a new glyph removes the oldest ones |
| Sixel image | 32 MiB of data; 4,096 pixels per side, and no wider than the rest of the row; 67,108,864 pixels drawn, counted as often as the data sets them, or the image is dropped. Its memory counts as Kitty graphics memory |
| DCS query (XTGETTCAP) request | 8 KiB, the capture limit of a DCS string; a longer query gets no answer |
| Clipboard | 8 MiB per OSC 52 command; 64 MiB per OSC 5522 write, with the copies for its aliases |
| Arrow keys for a click in a prompt | 16,384; a click that needs more sends none |
| Kitty notifications (OSC 99) | 4,096 bytes of metadata, and 2,048 of payload, or 4,096 in base64, in a sequence; 4,096 bytes for the title, the body and the labels of the buttons each; 16 buttons, kinds and icons each, and 256 bytes for a name |
| Unknown sequences | `Host.unknown_bytes` of one, zero by default |
| Titles, working directories | 1024 bytes for a title (cut between two characters); 2047 bytes of body for OSC 7 |
| Title stack | 10 entries |
| Extra cursors | 4096 |
| Characters in one cell | One and up to 64 that combine with it; more are dropped |
| Styles and links that were chosen to collide in a hash table | 512 for a slot; text beyond that is plain, and a link counts as one without an id |
| Hyperlinks (OSC 8) | At most as much memory as `scrollback_bytes`, but no more than 4 KiB for each of `scrollback_rows`, and always 1 MiB. Links that no cell uses are dropped to make room; when there is none, new text gets no link |

A string (OSC, DCS or APC) that outgrows its limit is cut off: the rest of it is dropped up to its terminator.

Some sequences are short and change the whole screen or a large image, so a few KiB of them can keep the engine
busy for seconds. `write` counts that work and stops after the sequence that brings it to about 10 ms on a fast
processor. A sequence is never cut in two: one that copies a whole screen of the largest size takes longer, and so
does one that unpacks an image of hundreds of megabytes. [`slow.c`](fuzz/interfaces/c/slow.c) repeats every form of
a control sequence and many others, each in many states of the terminal, and looks for a `write` that takes longer
than a given time. All of the input still takes its time: a caller that must stay responsive does its other
work between two calls instead of writing the rest at once.

## Sizes and memory

`Terminal.new` allocates one 8-byte header per row of the screen. Cells, styles and hyperlinks are stored
when a program writes them, so a new terminal is small and a full one is not. An 80 by 24 terminal takes
2.7 KiB when it is new, 8.4 KiB with eleven words in each row, in seven
colors, 21.6 KiB when every row has a background color of its own up to the right edge,
and 88.8 KiB when every cell has a color of its own. These numbers were measured with
the WebAssembly module in Node.js 24, over 4,000 terminals. The test
`packages/terminal/__tests__/memory-per-terminal.test.ts` fills terminals in the first, second and fourth of
these ways, and with the scrollback below. It fails when one takes a sixth more or less than the number here.

A row that has left the screen is packed: 10,000 rows of 49 plain characters take about 680 KiB. Characters
beyond U+00FF take eight bytes for each cell, and a color one word for each run of cells that has it. Call
`compact_scrollback` until it returns false when there was no output for a while, and such rows get much
smaller: 10,000 rows of mixed Unicode text go from 5.1 to 1.5 MB. Nothing that the terminal returns changes.
It takes some milliseconds in all, at most 1,024 rows in a call. In the worst
case a cell takes about 300 bytes, with a style of its own and 64 combining characters. `scrollback_bytes`
bounds what the contents of the scrollback need, except for the newest block of up to 1,024 rows; the buffers
that hold them can be larger by half and 4 KiB for each block. It has no limit unless the application sets one,
so set it where the program is not trusted.

## Program status and program resume

OSC 7501 lets a program say what it is doing, and OSC 7577 lets it say how to start it again after the terminal
was closed. Superlogical published both for its terminal Rex, as protocols for any terminal: the
[Program Status Protocol](https://www.superlogical.com/rex/docs/build/program-status), which Ghostty also
parses, and the [Program Resume Protocol](https://www.superlogical.com/rex/docs/build/program-resume). The
engine follows revision 0.4 of the first and revision 0.6 of the second. Both are off by default: the engine
parses them only when the embedder sets the flag in `Host`, and otherwise drops them without a reply.

| Sequence | Flag in `Host` | Event | Reply |
| --- | --- | --- | --- |
| OSC 7501, program status | `program_status` | `Program` | the query `?` gets one reply |
| OSC 7577, program resume | `program_resume` | `Resume` | none |

The engine checks the form of a report and hands it over. Everything after that belongs to the embedder: it
keeps the records and decides when they end, as the specifications say. A report has at most 4087 bytes
between `7501;` or `7577;` and its end; a longer one is dropped.

### OSC 7501: program status

`Program` holds the values of one report, which replaces the older record with the same `id`. The state `Clear`
removes that record and every one below it, or all of them when `id` is `None`. A report that breaks a rule of
the protocol is dropped. The query `ESC ] 7501 ; ? ST` gets the reply
`ESC ] 7501 ; ?:states=idle,working,done,blocked,error:kinds=permission,question,auth ST`, with the terminator
of the query.

### OSC 7577: program resume

A record is a command that the terminal may run later, so the protocol signs each report with a token that only
the programs of one terminal know. The embedder

- makes a new token for every terminal, 22 to 64 characters of `A-Z a-z 0-9 _ -` from a secure random source,
  and sets it as `OSC7577_TOKEN` in the environment of the first process, in place of an inherited one;
- ignores a `Resume` event unless `mac` is the SHA-256 of `signed_body`, a `:` and the token, and `time` is
  within 60 seconds of its clock and not before the time of the last report of the same `pid`;
- then does what `action` says: `Set` registers the command, `Clear` removes it, and `Invalid` removes it too,
  because a program that sends a broken report has a new command that nobody can read.

`argv[0]` is a command to look up on `PATH` or an absolute path, and `cwd` is an absolute path. The engine does
not know the system that it runs for, so it takes the absolute paths of POSIX and of Windows. It drops a report
without a `mac` at its end, or without a `pid` or a `time` that can be read.

## Using the package from a Git repository

A project that embeds the engine lists it as a dependency in its `package.blood`. The engine lives in the
`blood/tsvt` folder of the repository, so the dependency names that path:

```text
Package {
    name: "consumer"
    version: "0.1.0"
    toolchain: "0.0.28"
    deps: [
        Dep { name: "tsvt", source: .Git { url: "https://github.com/smart-byte/termsplit-vt", rev: "<full commit hash>", path: "blood/tsvt" }, caps: [] }
    ]
}
```

Replace `<full commit hash>` by the commit that you want. The `toolchain` line selects Blood 0.0.28, the version
that the engine is tested with. Without it, Blood uses its default toolchain. Beside it, `main.blood` has the
program:

```text
namespace consumer

pub fn main() -> u8 needs { std.sys.Stdio } fails { std.sys.IoError } {
    let t = tsvt.Terminal.new(tsvt.Config { cols: 20, rows: 3 })
    let _ = t.write(std.bytes.of_str("hello"))
    let c = t.cursor()
    std.sys.Stdio.write_out(std.bytes.of_str("cursor at ${c.x},${c.y}\n"))?
    0
}
```

Then run these two commands in the folder of the project:

```sh
blood pkg lock
blood run consumer.main
```

`blood pkg lock` fetches the commit and writes `package.lock`. Later, `blood pkg fetch` restores the packages
from that lock file, and needs `git` on the `PATH`. `blood pkg fetch` alone fails in a new folder, because the
lock file does not exist yet.

Build a program that you ship with `blood build --lto full consumer.main`. Without `--lto full`, Blood optimizes
parts of the program apart, and the engine needs about 4 % more instructions.

## Running the examples and tests

```sh
blood pkg fetch
blood check
blood lint tsvt capi wasm examples
blood test tsvt capi wasm examples
blood run tsvt_examples.first.main
blood run tsvt_examples.hello.main
blood run tsvt_examples.streaming.main
blood run tsvt_examples.damage.main
blood run tsvt_examples.colors.main
blood run tsvt_examples.images.main
blood run tsvt_examples.input.main
blood run tsvt_examples.resize.main
blood run tsvt_examples.selection.main
blood run tsvt_examples.snapshot.main
blood run tsvt_examples.pty_shell.main
```

The examples are programs with a `main`, and the tests check their output. `blood run` takes the entry name of
the program, not a file name, and it is run from the `blood` folder of the repository.

The conformance package (`blood/conformance`) holds translations of the unit tests of Ghostty's `src/terminal`
and `src/input`, against the public interface of `tsvt`. Run it from the `blood` folder with
`BLOOD_NO_VERDICT_CACHE=1 blood test conformance --all-reaching`, so that no verdict is taken from a cache.
Every test declaration of those files has a row in `blood/conformance/coverage.tsv` with one of four states:
`same` (the same checks and expected values as Ghostty), `differs` (the engine's value, with the entry in
`DIFFERENCES.md` that explains it), `internal` (a private part of Ghostty that a caller cannot see, where a
visible part may be translated) and `absent` (a feature or a way to ask for it that `tsvt` does not offer). The
[README of the package](conformance/README.md) gives the counts per Ghostty file. The package calls the engine,
not the C library: the rows that check C functions are `absent`.
