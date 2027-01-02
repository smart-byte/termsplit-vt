# Differences from Ghostty

TermSplit VT follows the behavior of Ghostty's terminal engine: text, widths, colors, links, protection, prompt
marks, cursor, modes and replies. This file lists the differences that we know, and the reason for each.

An example names the columns, the rows, the rows of scrollback, and then the input. `r2x1` stands for a resize
to 2 columns and 1 row.

## Sequences that Ghostty's library leaves out

The library either does not know them or leaves them to the application around it.

| Example | What |
| --- | --- |
| `2 1 0 'aa\x1b[1;1;1;1$z'` | Rectangles: DECCRA, DECFRA, DECERA, DECSERA, DECCARA, DECRARA, DECSACE. A copy takes every blank as a space. |
| `1 1 0 '\x1b[> q'` | Kitty's multiple cursors |
| `1 1 0 '\x1bP$q*x\x1b\\'` | DECRQSS for `t`, `"p`, `"q`, `$}`, `$~`, `*x`, `*\|` |
| `1 1 0 '\x1b[22t\x1b]2;a\x07\x1b[23t'` | The title stack |
| `1 1 0 '\x1b[1;2;221mx'` | SGR 221 ends bold and SGR 222 ends faint; SGR 22 ends both. |
| `1 1 0 '\x1b[?s\x1b[?7l\x1b[?r'` | XTSAVE and XTRESTORE without parameters save and restore all modes, as in Kitty. That includes the blinking of the cursor, which is mode 12. |
| `80 24 0 '\x1b[36t'` | A program asks for 36 rows: DECSLPP (`CSI n t` from 24 on) and DECSNLS (`CSI n * \|`). The application gets `Event.ResizeRequest`. |
| `10 5 0 '\x1bPq#1~~~\x1b\\'` | Sixel images, with the modes 80 and 8452 and XTSMGRAPHICS, when the application takes images and has set the size of a cell. See [Sixel images](#sixel-images). |

## Sequences that Ghostty runs

| Example | Here | Ghostty |
| --- | --- | --- |
| `4 1 0 '\x1bXGa=T,i=1,f=24,s=1,v=1,c=1,r=1;AAAA\x1b\\'` | SOS and PM strings (`ESC X`, `ESC ^`) are ignored, whatever they hold, as in xterm | They run like an APC string: this one shows an image |
| `4 1 0 '\x1b_Ga=T,i=1,f=24,s=1,v=1;\x98AAAA\x1b\\'` | The bytes 0x98, 0x9E and 0x9F, which open a string of their own, end an APC string and drop it | They are skipped: this one shows an image |
| `3 2 0 '\x1b_\xc3\x9b2Jx\x1b\\A'` | The bytes of a character in UTF-8 belong to the string, also where one alone would be a control | The second byte of `\xc3\x9b` runs as CSI, so the string clears the screen and `x` is printed |

## Attributes

| Example | Here | Ghostty |
| --- | --- | --- |
| `4 1 0 '\x1b[1m\x1b[4;mx'` | An SGR parameter that is left out at the end is zero, as in xterm: this one ends all attributes. `38;5;` is color 0. | It doesn't count: the text is bold and underlined |
| `4 1 0 '\x1b[38:2mx'` | What colons join to 38, 48 or 58 belongs to the color, also when that isn't valid | The rest is run as an attribute of its own: this text is faint |

## What the application is told

| Case | Here | Ghostty |
| --- | --- | --- |
| `Terminal.update` after a write | It reports the rows whose cells or marks changed. The cursor is not part of it: compare `Terminal.cursor` with the last frame | It also reports the row of the cursor, the row that it left, and rows that an erase or a scroll left as they were. It leaves out a row that loses the placeholder at its end because the wide character behind it was deleted (DCH), and one where a variation selector joins a character without making it wide |
| A reset (RIS) while a progress or a program status is shown | One event, `Reset`, which also ends both | One event for each of them comes first |
| A reset while a clipboard write in parts (OSC 5522) arrives | The write is dropped | Its later parts still count |
| The answer to an OSC 52 question names the clipboard | With the letter of the question, as in xterm | With `c`, except for `s` and `p` |
| An OSC 52 write with the selector 0 or x | The event has the letter that the program sent. Every letter but `s` and `p` stands for the clipboard | The callback gets the standard location |
| A program asks for the size in pixels | Columns and rows times `Host.cell_width` and `Host.cell_height`, each at most 65,535 | The size that came with the last resize |
| A program turns on the size reports of mode 2048 before the application has set the size of a cell | It gets them, with zero for the pixels, as the [specification](https://gist.github.com/rockorager/e695fb2924d36b2bcf1fff4a3704bd83) asks | It gets none |
| A program asks for the title (`CSI 21 t`) | No answer: another program could have set that title to something that a shell runs | An answer, if the application allows it |
| A program asks for the name and version (XTVERSION), and the application set none | `tsvt` | `libghostty` |
| `CSI ? 1003 h CSI ? 1000 l`: a program switches one mouse mode on and another one off | `mouse_events` and the encoder agree: no mouse events | The getter reports the mode that is still set, the encoder sends nothing |
| A drag enters the terminal while the program takes drops | `drag_move` returns true: the program was told | It returns true only when the drag ends an earlier drop that the program had not concluded |
| Unknown sequences | One limit, `Host.unknown_bytes`, for OSC and APC. The content of an OSC is without the bytes below 0x20 | Each has a limit of its own |
| `20 2 0 'a\x1b]9;12 tests failed\x07b'`: an OSC 9 message that begins with 5 or 12 | A notification. The [commands of ConEmu](https://conemu.github.io/en/AnsiEscapeCodes.html#ConEmu_specific_OSC) with these numbers have nothing behind the number, or a `;` | With 5 nothing happens, and with 12 a prompt starts |
| A notification of Kitty (OSC 99) | With `Host.notifications` the application gets whole notifications, and programs get answers | The parser reads the sequence, the terminal does nothing with it |
| A program asks for the data of a drop (OSC 72) | It gets it at once: the application gives the data with `drag_drop` | The application can give it later |

## Characters

| Example | Here | Ghostty |
| --- | --- | --- |
| `1 1 0 '\x1b[?2027ha\xcc\x81'` | A combining mark joins the character before it, also in a terminal of one column | The mark is lost, or it stands alone in the next row |
| `2 1 0 '\x1b[?7laa\xcc\x81'` | With autowrap off, a mark after the last column joins the last cell | It joins the cell before the last |
| `5 2 0 '\x1b[?2027h\x1bV\xe2\x98\x81\x1bW\xef\xb8\x8f\x1b[2J'` | A character that a variation selector makes wide keeps its own colors, protection and marks in both halves | The second half takes those of the pen, so an erase can leave one half behind |
| `2 1 0 '\x1bV\xe7\x95\x8c\x1b[X'` | ECH on the second half of a protected wide character leaves the character alone | It erases it |
| `5 1 0 '4\x1b[22J'` | ED 22 on a terminal without scrollback drops the rows | They are kept as scrollback |
| `2 1 1000 'a\xe3\x81\x8c\x1b[K\r\xe1\x84\x9f'` | The placeholder at the end of a line, left there by a wide character that did not fit, becomes an ordinary blank when that character is erased | It stays a placeholder |
| `3 2 0 'aaab\xe3\x81\x8c\x1b[Haa\xe3\x81\x8c'` | It stays when the character that it belongs to is written over an older wide character in the next row | It is lost, so the line no longer says that a character is missing at its end |
| `1 1 9 '\xf0\x9f\x87\xb8\x1b[9b'` | Where REP has to print one character at a time, it stops after a full screen and leaves the cursor in the same column, so that a short sequence cannot ask for much work | It prints up to 65,535 characters |

## Resizing

| Example | Here | Ghostty |
| --- | --- | --- |
| `4 2 0 'ab\xe7\x95\x8c\x1b[1;3H' r3x2` | A cursor on a wide character goes with it to the next row | It stays at the end of the row before |
| `1 1 0 r1x2 'aa\x1b[Ha' r1x1` | A cursor whose row leaves the screen loses its pending wrap | It keeps it |
| `1 3 0 'abc\x1b[H1' r2x1` | The cursor of a row that left the screen goes to the first column | It stays behind the text |
| `1 2 0 '\x1b]133;A;redraw=1\x07\naaa' r1x3` | A prompt that the shell will redraw is cleared as far as it is still on the screen, also when its first row is gone | Only a part of it is cleared, or another row |
| `2 2 0 '\x1bc\x1b]133;A\x07a' r2x3` | After a reset (RIS) a prompt is cleared only when the shell asked for it | It is cleared anyway |
| `3 1 5 '\xe7\x95\x8c\xe7\x95\x8c\x1b[2GK' r2x1` | The unused cell that a wide character left behind when it wrapped counts as a blank once that character is overwritten, also when the cell is in the scrollback | In the scrollback the cell is dropped, and the text after it moves up |
| `3 2 5 'abcdefghi\x1b[2J\x1b[Hxy' r6x2` | Clearing the screen ends a line that began in the scrollback, so new text stays on its own row | The new text is joined to that line |
| `5 1 3 'abcdef\x1b[?40h\x1b[?3l'` | DECCOLM clears the screen, and with it the mark of a wrapped line | The mark stays on the blank row |

A prompt stays in a resize when the shell said nothing about redrawing it (`redraw` in OSC 133;A). Ghostty's C
interface does the same; its Zig interface begins with clearing switched on. A blank row that continues the line
above it ends that line in a reflow. Widening the alternate screen drops both marks of a wrapped line, not only the
first one.

## Scrolling inside margins

| Example | Here | Ghostty |
| --- | --- | --- |
| `3 4 0 'abcdef\r\nXYZ\x1b[2;3r\x1b[3;1H\n'` | When a part of a wrapped line scrolls away at a margin, the part that is left ends there | It still counts as wrapped, so a copy or a new width joins it to whatever row came next to it |
| `3 4 0 '1\r\n2\r\nabcdef\x1b[1;3r\x1b[3;1Hghijkl'` | The same below the margins: the row there is no longer the end of a line whose beginning moved | It is joined to the row above it |

## Images

| Example | Here | Ghostty |
| --- | --- | --- |
| `4 3 9 '\x1b_Ga=T,i=1,f=24,s=1,v=1,c=1,r=3,C=1;AAAA\x1b\\\x1b[3H\n\x1b[3J\x1b_Ga=p,i=1,C=1\x1b\\'` | When the scrollback is cleared, an image that is still partly on the screen stays, so that the screen does not change | The image is dropped |
| `10 5 1000 '\x1b_Ga=T,f=24,s=1,v=1;AAAA\x1b\\\x1bM'` | When the whole screen scrolls down, images move with their rows, as in Kitty | They stay behind |
| `10 5 0 '\x1b_Ga=T,i=1,f=24,s=1,v=1,c=1,r=2,C=1;AAAA\x1b\\\x1b[S'` | Without a scrollback, an image that leaves the screen at the top is listed with a negative row and otherwise unchanged | It is cut at the top and rounded with every row, so that a thin image disappears early |
| `4 2 0 '\x1b_Ga=t,i=1,f=24,s=1,v=1,o=z;eJxjYGAAAAADAAEA\x1b\\'` | Bytes after the end of compressed pixels are ignored, as in Kitty | The image is refused |
| `4 2 0 '\x1b_Ga=t,i=1,f=32,s=10000,v=10000;AAAA\x1b\\'` | An image that does not fit into the storage is answered with `ENOSPC: image storage full` | `ENOMEM: out of memory`, and `EINVAL: unsupported format` for a PNG |
| `4 2 0 '\x1b_Ga=t,i=1,f=24,s=1,v=1;AAAA\x1b\\\x1b_Ga=f,i=1,r=2,f=24,s=9,v=9;AAAA\x1b\\'` | The answer to an animation frame that is refused repeats the number of the frame, as in Kitty | It leaves the number out |

Images with the same `z` are listed by image number and then by placement number, as in Kitty; in Ghostty their
order is not defined. For placeholder cells, the edges of the parts of an image are rounded, so that the parts of
neighboring rows meet; Ghostty rounds their sizes. An image to which the program gave no number, and whose last
placement scrolled off a screen without scrollback, is freed with the next graphics command or resize instead of
at once.

### Sixel images

Terminals differ here. This engine does it so:

- The image belongs to the cells under it. Text that is written there, erasing and scrolling cut or move it, and a
  new image covers an older one, also where the new one has no pixel. Text below the image is not drawn through it.
- Where a picture has no pixel, the background color of the cell shows. With a second parameter of 1, cells of which
  the picture sets no pixel stay as they are.
- The cursor ends in the column where the image began, in the row where its last band of six pixels begins, as on the
  VT340. A line feed then leads below the image, or into its last row when a band crosses two rows.
- A pixel is square unless the raster attributes ask for another shape, and then it is a whole number of times as high
  as wide. The first parameter, which did that on old terminals, is ignored.
- A narrower screen cuts the image off at the edge; it does not wrap.
- When the size of a cell changes, the image is scaled with its cells.

A placement that is shown by placeholder cells is always drawn below the text, as in Kitty and Ghostty. When
a program writes or erases such cells, `Terminal.update` reports their rows, and `images_revision` stays: it
counts changes of the images themselves. Ghostty changes its counter for both, and for a reset of a terminal that
never had an image.

## Keys

The encoders give the same bytes for the same key, mouse and paste events when they follow the same rules for the
Option key. Ghostty's library takes those of the system that it was built for; here the `macos` option of the key
encoder decides. Three cases remain:

| Event | Here | Ghostty |
| --- | --- | --- |
| Composed text without a key, with the Kitty flags 8 and 16 | `CSI 0 ; ; CODEPOINTS u`, as in the Kitty specification | The bare text |
| Text with a control character from U+0080 to U+009F, with the Kitty flag 16 | The character is left out, as the specification demands | It is sent |
| A keypad key on which the layout has another character than the US layout, such as the comma of a German keyboard, outside of the application mode and of the Kitty protocol | That character, as in xterm | The character of the US layout |

A click into the command line of a shell (OSC 133) moves its cursor by the same rules, except for these places:

| Click | Here | Ghostty |
| --- | --- | --- |
| On a cell of the command line that is not input, such as a prompt on the right or an indentation that the shell wrote | The cursor goes to the next character of the input, or behind the last one | It goes to the end or to the beginning of the input in that row |
| Behind an input whose last row is full, when the row below belongs to something else | Behind the last character | On the last character |
| While the cursor waits in the last column to wrap | It counts as behind the character there, where the shell has it | It counts as on that character, so it stops one character too far to the right |
| In a view that is scrolled back, for a shell that asked with `click_events=1` | The row on the screen; nothing is sent for a row above the screen | The row in the view |

## Selecting, searching and copying

| Case | Here | Ghostty |
| --- | --- | --- |
| Rows scroll inside margins under a selection | The selection keeps its rows: it belongs to the application | It follows the text |
| The selected match of a search disappears | No match is selected | Another match is selected |
| A hyperlink in styled text, copied as HTML | The link lies inside the element of the style, so that elements nest | The link can end inside another element |
| A selection begins or ends on one half of a wide character | `selection_columns` names both halves | It names one, and its renderer draws the other one too |
| An empty row inside of a wrapped line, such as a long indentation after the window got narrower | It counts as its blanks when the text is joined: one line stays one line, for a copy and for a search | It becomes a line break, and the blanks before it move behind the break |
| A rectangular selection or a copy as HTML spans several thousand rows | Every row is a line | The line break between two of its pages is lost |
| A rectangular selection has a row whose only cell is the unused one before a wrapped wide character | The row is an empty line | The row is left out |
| A search in a wrapped line of several thousand rows | Every match is listed once | Matches are listed twice where the line crosses pages |
| A search for one character that is in the first cell of a screen without scrollback | It is found | It is missed |
| A combining mark on a blank cell is copied as text | It is copied | It is left out |
| The line to select goes on below the last row of the screen | It is selected up to the last row | Nothing is selected |
| Nothing but the selection is asked of the formatter | Only the text and its styles are written | The C interface adds the style of the pen after the text |
| A wrapped line has a blank cell where it wraps, is written as VT sequences with its rows joined, and a terminal of the same size reads them | The same rows | `abcdefgh` in six columns, with the `g` erased, comes back as `abcdeh`: a movement or an erasure does not wrap |
| The same with a line in a background color that wrapped on the last row | The cells behind its end have the default background | They have the color of the line |
| A row without text has an empty cell with a color, such as the unused one before a wide character that wrapped on the alternate screen, after that screen became wider, and is written as VT sequences | The cell is written with its color | The row is left out |
| A wide character inside a hyperlink wraps because only one column is left, is then overwritten, and the lines are written as VT sequences | The unused cell at the end of the first row is written as a blank and keeps its link | The cell is left out |
| The cursor is written as VT sequences, and a program chose its shape | Its position and its shape | Its position |
| A program left the alternate screen by another mode than it entered it with, such as `CSI ? 1049 h` and `CSI ? 47 l`, and the modes are written as VT sequences | The mode that is left over is not written, so the reader stays on the primary screen | It is written, and the reader shows the alternate screen |

## Bounds

- The limit of the scrollback in rows is exact. Ghostty drops whole pages of rows.
- `CSI n b` (REP) prints at most one screenful where characters have to be printed one by one (insert mode,
  margins, no autowrap, mapped character sets) and where scrolling moves images inside margins. The screen and
  the cursor end the same. Fewer copies of that one character reach the scrollback:
  `4 2 100 '\x1b(0q\x1b[100b'`.
- A title longer than 1,024 bytes is cut between two characters. Ghostty cuts it at byte 1,024.
- Images: at most 4,096 images and 4,096 placements per screen. The data of an image is unpacked only up to
  `graphics_bytes`; the program then gets `ENOSPC`.
- The engine opens no files. It asks the embedder for images in files and shared memory, and refuses them unless
  `Host.image_files` is set. As in Kitty, every failure with a file has the same answer, so that a program on another
  computer learns nothing about the files here, and a file may be longer than the pixels in it, which `kitten icat`
  needs to find out that it can use shared memory. Ghostty tells failures apart, and refuses such a file.
- The outline of one registered glyph may have up to 65,536 points; together all outlines take at most 16 MiB. Ghostty
  refuses an outline with more than 5,461 points, because they take more than 64 KiB of its memory.
- Hyperlinks have a bound of their own; text beyond it gets no link. In Ghostty they count as memory of the scrollback,
  so the oldest rows go instead.
- A XTGETTCAP query is cut at 8 KiB, the capture limit of a DCS string: a longer query gets no answer.

All other bounds are in the table "Limits against hostile programs" of [README.md](README.md).

## What Ghostty's library has and TermSplit VT does not

Protocols:

- Dragging out of the terminal (OSC 72). A program that offers a drag gets `EPERM`. An application that also switches
  drops off supports nothing of the protocol, so a query (`t=q`) gets no answer, as in Ghostty with both switched off.
- Paste events (mode 5522). The mode is stored and reported, but a paste is not announced to the program.
- Checksums of rectangles (DECRQCRA) and reports of the title, which Ghostty answers if the application allows it.

Ghostty's parser also knows OSC 66, OSC 3008, more of the ConEmu commands of OSC 9, and the colors of the
selection, the text under the cursor and the visual bell in OSC 21, but its terminal does nothing with them. The same
is true here, without the parser.

Interface:

- Events for the start and the end of synchronized output. Mode 2026 can be read here.
- References to cells that move with the text, and a position of the viewport. Rows have absolute numbers here,
  which stay the same while the text scrolls, and `resize_with_points` moves points with the text when a resize
  rewraps it; the viewport belongs to the application.
- Changing the limits of the scrollback and of the images, or the default modes of a terminal that exists.
- A formatter that replaces characters or that tells which cell each character came from.
- Restoring a snapshot in parts. `Terminal.compact_scrollback` packs rows of the scrollback; the pages are not
  compressed.
- An allocator, a PNG decoder or a log function of the application's own.
- The MIME types that a program registers for drops, and those that it accepts.
- Small helpers: whether a text is safe to paste, the width of a character cluster, the luminance and the
  contrast of colors, a palette made from a few colors, the names of the X11 colors.
