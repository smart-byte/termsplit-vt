/*
 * tsvt: a terminal engine for C.
 *
 * A terminal is a handle, a 64-bit number that names one terminal in this process. Zero is never
 * a handle. Any thread may use a handle, one thread at a time: a call while another thread is in a
 * call with the same handle gets the failure value of its function and changes nothing. That looks
 * like an invalid handle, so threads that share a terminal need a lock of their own. A process can
 * hold up to TSVT_MAX_HANDLES handles at the same time; after that tsvt_new returns zero until one
 * is freed.
 *
 * A handle that is zero, freed or in use, an index out of range, or an output buffer that is too
 * small gives the failure value of the function and changes nothing. A null pointer counts as an
 * empty buffer, except that a null input with a nonzero length is refused with the failure value of
 * its function. The length of an input and the capacity of an output buffer must be the real ones:
 * SIZE_MAX does not stand for a buffer that is large enough. Inputs are read during the call; the
 * engine keeps copies of what it needs later.
 *
 * Output buffers are filled only when the whole result fits. Functions that return a length or a
 * count return it either way, so a caller that gets a larger number than its buffer holds retries
 * with a buffer of that size. Such a function does not consume its result: tsvt_next_event keeps
 * an event whose payload did not fit. The exception is tsvt_take_replies, which copies as many bytes
 * as fit and keeps the rest for the next call. An output buffer must not overlap an input: such a call
 * gets the failure value of its function, as tsvt_key_encode and tsvt_paste_encode do.
 *
 * Failure values: functions that return a size or a count return SIZE_MAX for an invalid handle,
 * tsvt_first_row returns UINT64_MAX, functions that return a bool return false, and tsvt_update
 * returns TSVT_DAMAGE_NONE. The comment of every other function names its failure value.
 *
 * The engine performs no I/O and calls no callbacks. The C side drives it: feed bytes with
 * tsvt_write, drain tsvt_next_event and tsvt_take_replies, then call tsvt_update and draw the rows
 * that tsvt_row_changed names.
 *
 * Requires a 64-bit platform, where size_t and uint64_t have the same width. The prebuilt targets
 * are listed in README.md.
 */
#ifndef TSVT_H
#define TSVT_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef uint64_t tsvt_terminal;

/* Version of this header. tsvt_version returns the one of the library. */
#define TSVT_VERSION_MAJOR 0
#define TSVT_VERSION_MINOR 2
#define TSVT_VERSION_PATCH 0

/* Largest sizes that tsvt_new and tsvt_resize accept, for each dimension. */
#define TSVT_MAX_SIDE 10000u
/* Largest scrollback that tsvt_new accepts, in rows. */
#define TSVT_MAX_SCROLLBACK 1000000u
/* Most handles that can exist at the same time in one process. */
#define TSVT_MAX_HANDLES 65535u
/* Entries in the palette. */
#define TSVT_PALETTE_SIZE 256u
/* Longest text that tsvt_set_text takes, in bytes. */
#define TSVT_MAX_TEXT 4096u
/* Most items that tsvt_drag_add keeps for one drop. */
#define TSVT_MAX_DRAG_ITEMS 16u
/* In place of a color: none. */
#define TSVT_NO_COLOR 0xFFFFFFFFu

/* Settings of a new terminal. Fill them with tsvt_config_init, then change what you need. */
typedef struct tsvt_config {
    /* sizeof(tsvt_config), set by tsvt_config_init, so that later versions can add fields. */
    size_t size;
    uint64_t cols;
    uint64_t rows;
    /* Rows that are kept after they scrolled off the primary screen. */
    uint64_t scrollback_rows;
    /* Most bytes for those rows, as their contents need them; zero means no limit. The buffers that hold
     * them can be larger by half and 4 KiB for each block of rows. The newest block, up to 1,024 rows, is
     * neither counted nor dropped. Hyperlinks may take as much again, but no more than 4 KiB for each of
     * `scrollback_rows`, and always 1 MiB. Beyond that new text gets no links. */
    uint64_t scrollback_bytes;
    /* Most memory for images, for each of the two screens. While it is zero, the default, programs
     * are told that the terminal shows no images. */
    uint64_t graphics_bytes;
    /* The cursor until a program chooses another one: 0 block, 1 underline, 2 bar. */
    uint32_t cursor_shape;
    bool cursor_blink;
    /* Whether tsvt_next_event reports anything. When false, there is nothing to drain. */
    bool events;
} tsvt_config;

/* A cell of the scrollback or the screen. `row` is an absolute number, as from tsvt_first_row: row
 * index `i` of tsvt_read_row has the number tsvt_first_row() + i, and keeps it while text scrolls. */
typedef struct tsvt_point {
    uint64_t row;
    uint64_t column;
} tsvt_point;

/* A range of cells, both ends included. `start` is where the selection began, which can be after
 * `end`. A rectangle has the same columns on every row. */
typedef struct tsvt_selection {
    tsvt_point start;
    tsvt_point end;
    bool rectangle;
} tsvt_selection;

/* One cell of a row, eight 32-bit words. Colors are 0xRRGGBB, resolved against the palette and
 * the default colors, except where a flag says otherwise. */
typedef struct tsvt_cell {
    /* First scalar of the cell, zero for a blank. */
    uint32_t codepoint;
    /* 0 narrow, 1 wide, 2 the second column of a wide character, 3 an unused column before a wide
     * character that wrapped. */
    uint32_t width;
    uint32_t foreground;
    uint32_t background;
    /* Underline color; the foreground when the program set none. */
    uint32_t underline;
    /* TSVT_ATTR_* bits. The underline style that the program chose (SGR 4 and its subparameters)
     * is in bits 8 to 10, where 0 means none and 1 a single underline. */
    uint32_t attributes;
    /* Link number for tsvt_link, zero for none. */
    uint32_t link;
    /* TSVT_CELL_* bits. */
    uint32_t flags;
} tsvt_cell;

enum tsvt_cell_flag {
    TSVT_CELL_PROTECTED = 1,
    /* No flag but a shift: bits 1 and 2 are the semantic mark, 0 output, 1 input, 2 prompt. */
    TSVT_CELL_SEMANTIC_SHIFT = 1,
    /* The cell has more scalars than `codepoint`: tsvt_row_grapheme gives all of them. */
    TSVT_CELL_CLUSTER = 8,
    /* The program set no foreground or background for this cell. */
    TSVT_CELL_FOREGROUND_DEFAULT = 16,
    TSVT_CELL_BACKGROUND_DEFAULT = 32,
    TSVT_CELL_UNDERLINE_COLORED = 64
};

enum tsvt_attribute {
    TSVT_ATTR_BOLD = 1,
    TSVT_ATTR_ITALIC = 2,
    TSVT_ATTR_FAINT = 4,
    TSVT_ATTR_BLINK = 8,
    TSVT_ATTR_INVERSE = 16,
    TSVT_ATTR_INVISIBLE = 32,
    TSVT_ATTR_STRIKETHROUGH = 64,
    TSVT_ATTR_OVERLINE = 128
};

/* Row flags from tsvt_row_flags. */
enum tsvt_row_flag {
    TSVT_ROW_WRAP = 1,
    TSVT_ROW_CONTINUED = 2,
    TSVT_ROW_PROMPT = 4,
    TSVT_ROW_PROMPT_CONTINUATION = 8
};

/* Results of tsvt_update. */
enum tsvt_damage {
    TSVT_DAMAGE_NONE = 0,
    /* Draw the rows for which tsvt_row_changed is true. */
    TSVT_DAMAGE_ROWS = 1,
    /* Draw everything: the size changed, the screen changed, or rows moved. */
    TSVT_DAMAGE_ALL = 2
};

/* Cursor flags from tsvt_cursor. */
enum tsvt_cursor_flag {
    TSVT_CURSOR_VISIBLE = 1,
    TSVT_CURSOR_BLINKING = 2,
    /* The last column was written and the next character starts a new row. */
    TSVT_CURSOR_PENDING_WRAP = 4,
    /* The program left the cursor style to the embedder. */
    TSVT_CURSOR_FOLLOWS_DEFAULT = 8,
    /* No flag but a shift: bits 4 and 5 are the shape, 0 block, 1 underline, 2 bar. */
    TSVT_CURSOR_SHAPE_SHIFT = 4
};

/* Event kinds from tsvt_next_event, with the payload of each. Numbers in payloads are
 * little-endian without padding. A text is a u32 length and then that many bytes. Ignore kinds that
 * you do not know: later versions can add some. */
enum tsvt_event_kind {
    TSVT_EVENT_NONE = 0,
    /* No payload. */
    TSVT_EVENT_BELL = 1,
    /* text title: the new one, at most 1024 bytes, cut between two characters when it is longer.
     * tsvt_title has the newest one. A title that is not valid UTF-8 is ignored: there is no event
     * and the title stays. A body (the bytes after `OSC 0 ;`) longer than 2047 bytes is ignored whole. */
    TSVT_EVENT_TITLE = 2,
    /* text URI: what the program reported, as it came: the bytes it sent after `OSC 7 ;`, at most 2047
     * of them. A body longer than 2047 bytes is ignored. tsvt_working_directory has the newest one. */
    TSVT_EVENT_DIRECTORY = 3,
    /* text title, text body: the bytes that the program sent, without those below 0x20. They can hold other
     * control characters, and need not be UTF-8. */
    TSVT_EVENT_NOTIFICATION = 4,
    /* u8 state (0 none, 1 running, 2 failed, 3 without a percentage, 4 paused), u8 percentage or
     * 255 for none. */
    TSVT_EVENT_PROGRESS = 5,
    /* OSC 52: put a text on the clipboard. u8 clipboard ('s' selection, 'p' primary selection,
     * anything else the clipboard), text. It comes without any TSVT_CAN_* bit: you decide whether the
     * text reaches the clipboard. */
    TSVT_EVENT_CLIPBOARD_TEXT = 6,
    /* OSC 52: the program asks for the clipboard. u8 clipboard, u8 end (0 BEL, 1 ST). Pass both to
     * tsvt_answer_clipboard. Only with TSVT_CAN_READ_CLIPBOARD; without it the program gets no
     * answer. */
    TSVT_EVENT_CLIPBOARD_QUERY = 7,
    /* u64 columns, u64 rows; zero leaves a dimension alone. The terminal keeps its size until you
     * call tsvt_resize; do that before you write the rest. */
    TSVT_EVENT_RESIZE_REQUEST = 8,
    /* No payload. The program reset the terminal. That also ends the progress and the program status
     * that it reported. */
    TSVT_EVENT_RESET = 9,
    /* The program changed or restored a color. u32 slot, or 0xFFFFFFFF for the whole palette. */
    TSVT_EVENT_COLOR = 10,
    /* A mark of the shell integration (OSC 133). u8 mark (TSVT_PROMPT_*), u8 kind (0 none, 1
     * initial, 2 right, 3 continuation, 4 secondary), u8 alternate screen, u8 has an exit code,
     * i32 exit code, u64 absolute row, text command line, text application id, text what went wrong
     * (few shells say it). */
    TSVT_EVENT_PROMPT = 11,
    /* OSC 7501: the program reports what it is doing. u8 state (0 idle, 1 working, 2 done, 3
     * blocked, 4 failed, 5 clear), u8 kind of a block (0 none, 1
     * permission, 2 question, 3 sign-in), u8 percentage or 255, u8 which of
     * the texts follow (bit 0 id, 1 application, 2 title, 3 message), then those texts. Only with
     * TSVT_CAN_PROGRAM_STATUS. */
    TSVT_EVENT_PROGRAM_STATUS = 12,
    /* OSC 5522: the program writes to the clipboard. u32 request, u8 primary selection, u8 whether
     * the decision may be remembered, u8 whether it was already granted, text name of the program,
     * u32 number of contents, then for each: text MIME type, text data. Answer with
     * tsvt_finish_clipboard_write. Only with TSVT_CAN_WRITE_CLIPBOARD. */
    TSVT_EVENT_CLIPBOARD_WRITE = 13,
    /* OSC 5522: the program reads the clipboard. u32 request, u8 primary selection, u8 whether the
     * decision may be remembered, u8 whether it was already granted, u8 whether it asks for the
     * list of types, text name of the program, u32 number of types, then a text for each. Answer
     * with tsvt_add_clipboard_data and tsvt_finish_clipboard_read. Only with
     * TSVT_CAN_READ_CLIPBOARD. */
    TSVT_EVENT_CLIPBOARD_READ = 14,
    /* OSC 72, drag and drop. u8: 0 the program registered or unregistered, 1 it answered the
     * current drag (see tsvt_drag_accepted), 2 the drop ended without a transfer, also because
     * another drag took its place, 3 it copied, 4 it moved. Only with TSVT_CAN_DRAG_AND_DROP. */
    TSVT_EVENT_DRAG_AND_DROP = 15,
    /* The program left an image in a file, on the machine that it runs on. u8 where
     * (TSVT_IMAGE_IN_*), u64 where the data begins, u64 how many bytes to read (zero: all that
     * follow), text path of the file or name of the shared memory, 1 to 4096 bytes and none of them
     * zero. Answer with tsvt_answer_image_file before you write the rest of the output. The program
     * chooses the name, so a file that only you may read can be meant: open regular files only, none
     * below /proc, /sys or /dev except /dev/shm (look at the path with links and ".." resolved), and
     * read no more than `graphics_bytes` of the configuration. Only with TSVT_CAN_READ_IMAGE_FILES;
     * without it the program gets an error. */
    TSVT_EVENT_IMAGE_FILE = 16,
    /* OSC 99: show a notification. While one with the same id is open, and the id is not empty, this
     * one takes its place. u8 when to show it (0 always, 1 while the terminal has no keyboard focus, 2
     * while it also can not be seen), u8 urgency (0 low, 1 normal, 2 critical), u8 flags (1 a click
     * brings the terminal to the front, 2 the program waits for tsvt_notification_activated, 4 and for
     * tsvt_notification_closed), u32 after how many milliseconds to close it (zero never, 0xFFFFFFFF
     * as the system does), text id, text title (never empty), text body, text name of the program,
     * text sound ("system", "silent" or another name), then three lists, each a u32 number of texts
     * and those: the labels of the buttons, what kind of notification it is in the words of the
     * program, and names of icons, the best first. The texts are UTF-8 without control characters but
     * line feeds and tabs; do not take them for markup. Only with tsvt_set_notifications. */
    TSVT_EVENT_KITTY_NOTIFICATION = 17,
    /* OSC 99: close the notification with this id, if it is open. text id. Only with
     * tsvt_set_notifications. */
    TSVT_EVENT_CLOSE_NOTIFICATION = 18,
    /* A whole OSC or APC sequence that the library does not handle, for a protocol of your own. u8
     * kind (0 OSC, 1 APC), u8 whether it was longer, u8 end (0 BEL, 1 ST), text what is between the
     * introducer and the end: without the bytes below 0x20 in an OSC, and without what is not ASCII in
     * an APC. A malformed sequence of a known kind does not come. Only with
     * tsvt_set_unknown_sequences. */
    TSVT_EVENT_UNKNOWN_SEQUENCE = 19
};

enum tsvt_image_source {
    TSVT_IMAGE_IN_FILE = 0,
    /* You delete the file once you read it. Do so only when its path, with links and ".." resolved,
     * is in a directory for temporary files and contains "tty-graphics-protocol", or a program could
     * have any file deleted. */
    TSVT_IMAGE_IN_TEMPORARY_FILE = 1,
    /* A POSIX shared memory object. You unlink it once you read it. */
    TSVT_IMAGE_IN_SHARED_MEMORY = 2
};

enum tsvt_prompt_mark {
    TSVT_PROMPT_START = 0,
    TSVT_PROMPT_INPUT = 1,
    TSVT_PROMPT_OUTPUT = 2,
    TSVT_PROMPT_END = 3
};

/* Colors of a terminal. */
enum tsvt_color_slot {
    TSVT_COLOR_FOREGROUND = 0,
    TSVT_COLOR_BACKGROUND = 1,
    TSVT_COLOR_CURSOR = 2,
    /* Add the index of a palette entry, 0 to 255. */
    TSVT_COLOR_PALETTE = 256
};

/* Texts that tsvt_set_text sets. */
enum tsvt_text {
    /* Answer to ENQ. */
    TSVT_TEXT_ANSWERBACK = 0,
    /* Name and version of the embedder, the answer to XTVERSION. */
    TSVT_TEXT_VERSION = 1,
    /* Terminfo name, the answer to XTGETTCAP. */
    TSVT_TEXT_TERMINAL_NAME = 2
};

enum tsvt_color_scheme {
    TSVT_COLOR_SCHEME_UNKNOWN = 0,
    TSVT_COLOR_SCHEME_DARK = 1,
    TSVT_COLOR_SCHEME_LIGHT = 2
};

/* What the embedder takes part in, for tsvt_set_capabilities. */
enum tsvt_capability {
    TSVT_CAN_READ_CLIPBOARD = 1,
    TSVT_CAN_WRITE_CLIPBOARD = 2,
    TSVT_CAN_PROGRAM_STATUS = 4,
    /* It passes drags to tsvt_drag_move, tsvt_drag_leave and tsvt_drag_drop. */
    TSVT_CAN_DRAG_AND_DROP = 8,
    /* It answers TSVT_EVENT_IMAGE_FILE. */
    TSVT_CAN_READ_IMAGE_FILES = 16
};

/* What you can do with Kitty's notifications, for tsvt_set_notifications. Programs hear of it when they
 * ask. The event has what the program wants in any case. */
enum tsvt_notification_support {
    /* You show and close them. Without this bit the others mean nothing. */
    TSVT_NOTIFY_SHOW = 1,
    /* You can bring the terminal to the front after a click, and call tsvt_notification_activated. */
    TSVT_NOTIFY_ACTIONS = 2,
    /* You call tsvt_notification_closed. */
    TSVT_NOTIFY_CLOSE_EVENTS = 4,
    /* You show them only when the program wants it. */
    TSVT_NOTIFY_OCCASIONS = 8,
    TSVT_NOTIFY_BUTTONS = 16,
    /* You know the sounds "system" and "silent". */
    TSVT_NOTIFY_SOUNDS = 32,
    TSVT_NOTIFY_URGENCY = 64,
    TSVT_NOTIFY_EXPIRY = 128
};

/* What tsvt_format writes. */
enum tsvt_format_kind {
    TSVT_FORMAT_PLAIN = 0,
    TSVT_FORMAT_VT = 1,
    TSVT_FORMAT_HTML = 2
};

/* State that the VT form writes besides the text; the palette also goes into the HTML form. */
enum tsvt_format_extra {
    TSVT_FORMAT_PALETTE = 1,
    TSVT_FORMAT_STYLE = 2,
    TSVT_FORMAT_SCROLLING_REGION = 4,
    TSVT_FORMAT_TABSTOPS = 8,
    TSVT_FORMAT_WORKING_DIRECTORY = 16,
    TSVT_FORMAT_KEYBOARD = 32,
    TSVT_FORMAT_MODES = 64,
    /* The position, and the shape when a program chose one. */
    TSVT_FORMAT_CURSOR = 128,
    TSVT_FORMAT_HYPERLINK = 256,
    TSVT_FORMAT_PROTECTION = 512,
    TSVT_FORMAT_KITTY_KEYBOARD = 1024,
    TSVT_FORMAT_CHARSETS = 2048,
    TSVT_FORMAT_TITLE = 4096,
    TSVT_FORMAT_EVERYTHING = 8191
};

typedef struct tsvt_format_options {
    /* sizeof(tsvt_format_options), set by tsvt_format_options_init. */
    size_t size;
    /* TSVT_FORMAT_PLAIN, TSVT_FORMAT_VT or TSVT_FORMAT_HTML. */
    uint32_t kind;
    /* tsvt_format_extra bits. */
    uint32_t extra;
    /* Joins the rows of a line that wrapped. A terminal that reads the VT form wraps it again. */
    bool unwrap;
    /* Leaves out spaces at the ends of rows. */
    bool trim;
    /* The cells to write, or null for the whole screen with its scrollback. */
    const tsvt_selection *selection;
    /* Default colors that the VT and HTML forms set, or TSVT_NO_COLOR. */
    uint32_t foreground;
    uint32_t background;
} tsvt_format_options;

/* What Windows says about a key, for tsvt_key_encode_win32. */
typedef struct tsvt_win32_key {
    /* The wParam of WM_KEYDOWN, 0 to 255, or zero when it is not known. */
    uint16_t virtual_key;
    /* Bits 16 to 23 of its lParam, or zero, and bit 24. `extended` is read with a `scan_code` only. */
    uint16_t scan_code;
    bool extended;
    /* Whether `character` is known: the UTF-16 unit of WM_CHAR, zero for a key that types nothing. */
    bool has_character;
    uint16_t character;
} tsvt_win32_key;

/* A key press, for tsvt_key_encode. */
typedef struct tsvt_key_event {
    /* TSVT_KEY_RELEASE, TSVT_KEY_PRESS or TSVT_KEY_REPEAT. */
    uint32_t action;
    /* A tsvt_key: the physical key. */
    uint32_t key;
    /* TSVT_MOD_* bits. */
    uint32_t modifiers;
    /* The ones of them that the platform already applied to `text`. */
    uint32_t consumed_modifiers;
    /* The character of the key without Shift, or zero. */
    uint32_t unshifted_codepoint;
    /* Whether the key is part of an unfinished composition. Then nothing is sent, except for a modifier
     * key while the Kitty keyboard protocol reports all keys. */
    bool composing;
    /* The UTF-8 text that the platform produced for the key, without Ctrl or Alt; can be null. Leave
     * out a control character, such as U+0003 for Ctrl+C: the library finds the bytes from the key and
     * the modifiers. */
    const uint8_t *text;
    size_t text_length;
} tsvt_key_event;

/* How keys are encoded, for tsvt_key_encode_with. */
typedef struct tsvt_key_options {
    /* sizeof(tsvt_key_options), set by tsvt_key_options_init. */
    size_t size;
    /* Flags of the Kitty keyboard protocol, 0 to 31. */
    uint32_t kitty_flags;
    /* Which Option key works as Alt on macOS: 0 none, 1 both, 2 left, 3 right. */
    uint32_t option_as_alt;
    /* Follow the macOS rules for Option and Command. */
    bool macos;
    /* Backspace sends BS instead of DEL (DECBKM). */
    bool backspace_sends_bs;
    /* DECCKM and DECKPAM. */
    bool application_cursor_keys;
    bool application_keypad;
    /* Modes 1035 and 1036. */
    bool ignore_keypad_with_num_lock;
    bool alt_sends_escape;
    /* xterm's modifyOtherKeys, level 2. */
    bool modify_other_keys;
} tsvt_key_options;

enum tsvt_mouse_action {
    TSVT_MOUSE_PRESS = 0,
    TSVT_MOUSE_RELEASE = 1,
    TSVT_MOUSE_MOTION = 2,
    /* The pointer left the terminal. */
    TSVT_MOUSE_LEAVE = 3
};

enum tsvt_mouse_button {
    TSVT_BUTTON_NONE = 0,
    TSVT_BUTTON_LEFT = 1,
    TSVT_BUTTON_RIGHT = 2,
    TSVT_BUTTON_MIDDLE = 3,
    TSVT_BUTTON_WHEEL_UP = 4,
    TSVT_BUTTON_WHEEL_DOWN = 5,
    TSVT_BUTTON_WHEEL_LEFT = 6,
    TSVT_BUTTON_WHEEL_RIGHT = 7,
    TSVT_BUTTON_BACK = 8,
    TSVT_BUTTON_FORWARD = 9,
    TSVT_BUTTON_TEN = 10,
    TSVT_BUTTON_ELEVEN = 11
};

typedef struct tsvt_mouse_event {
    uint32_t action;
    uint32_t button;
    /* TSVT_MOD_SHIFT, TSVT_MOD_CTRL and TSVT_MOD_ALT. */
    uint32_t modifiers;
    /* Position in pixels from the top left of the surface, padding included. */
    float x;
    float y;
    /* Whether any button is down, for motion. */
    bool pressed;
} tsvt_mouse_event;

/* The surface that shows the terminal, in pixels. The cell size must not be zero. */
typedef struct tsvt_surface {
    uint32_t width;
    uint32_t height;
    uint32_t cell_width;
    uint32_t cell_height;
    uint32_t padding_top;
    uint32_t padding_right;
    uint32_t padding_bottom;
    uint32_t padding_left;
} tsvt_surface;

/* Which mouse events the program asked for, from tsvt_mouse_events. */
enum tsvt_mouse_events {
    TSVT_MOUSE_EVENTS_NONE = 0,
    /* Presses only (mode 9). */
    TSVT_MOUSE_EVENTS_PRESS = 1,
    /* Presses and releases (mode 1000). */
    TSVT_MOUSE_EVENTS_CLICK = 2,
    /* Also motion while a button is down (mode 1002). */
    TSVT_MOUSE_EVENTS_DRAG = 3,
    /* Also every other motion (mode 1003). */
    TSVT_MOUSE_EVENTS_ALL = 4
};

/* Pointer shapes from tsvt_mouse_shape: the CSS cursor names. */
enum tsvt_mouse_shape {
    TSVT_MOUSE_SHAPE_DEFAULT = 0,
    TSVT_MOUSE_SHAPE_CONTEXT_MENU = 1,
    TSVT_MOUSE_SHAPE_HELP = 2,
    TSVT_MOUSE_SHAPE_POINTER = 3,
    TSVT_MOUSE_SHAPE_PROGRESS = 4,
    TSVT_MOUSE_SHAPE_WAIT = 5,
    TSVT_MOUSE_SHAPE_CELL = 6,
    TSVT_MOUSE_SHAPE_CROSSHAIR = 7,
    TSVT_MOUSE_SHAPE_TEXT = 8,
    TSVT_MOUSE_SHAPE_VERTICAL_TEXT = 9,
    TSVT_MOUSE_SHAPE_ALIAS = 10,
    TSVT_MOUSE_SHAPE_COPY = 11,
    TSVT_MOUSE_SHAPE_MOVE = 12,
    TSVT_MOUSE_SHAPE_NO_DROP = 13,
    TSVT_MOUSE_SHAPE_NOT_ALLOWED = 14,
    TSVT_MOUSE_SHAPE_GRAB = 15,
    TSVT_MOUSE_SHAPE_GRABBING = 16,
    TSVT_MOUSE_SHAPE_ALL_SCROLL = 17,
    TSVT_MOUSE_SHAPE_COL_RESIZE = 18,
    TSVT_MOUSE_SHAPE_ROW_RESIZE = 19,
    TSVT_MOUSE_SHAPE_N_RESIZE = 20,
    TSVT_MOUSE_SHAPE_E_RESIZE = 21,
    TSVT_MOUSE_SHAPE_S_RESIZE = 22,
    TSVT_MOUSE_SHAPE_W_RESIZE = 23,
    TSVT_MOUSE_SHAPE_NE_RESIZE = 24,
    TSVT_MOUSE_SHAPE_NW_RESIZE = 25,
    TSVT_MOUSE_SHAPE_SE_RESIZE = 26,
    TSVT_MOUSE_SHAPE_SW_RESIZE = 27,
    TSVT_MOUSE_SHAPE_EW_RESIZE = 28,
    TSVT_MOUSE_SHAPE_NS_RESIZE = 29,
    TSVT_MOUSE_SHAPE_NESW_RESIZE = 30,
    TSVT_MOUSE_SHAPE_NWSE_RESIZE = 31,
    TSVT_MOUSE_SHAPE_ZOOM_IN = 32,
    TSVT_MOUSE_SHAPE_ZOOM_OUT = 33
};

/* What one click selects; see tsvt_gesture_press. */
enum tsvt_granularity {
    TSVT_SELECT_CELL = 0,
    TSVT_SELECT_WORD = 1,
    TSVT_SELECT_LINE = 2,
    TSVT_SELECT_OUTPUT = 3
};

/* Movements of tsvt_selection_adjust. */
enum tsvt_selection_step {
    TSVT_STEP_LEFT = 0,
    TSVT_STEP_RIGHT = 1,
    TSVT_STEP_UP = 2,
    TSVT_STEP_DOWN = 3,
    TSVT_STEP_HOME = 4,
    TSVT_STEP_END = 5,
    TSVT_STEP_PAGE_UP = 6,
    TSVT_STEP_PAGE_DOWN = 7,
    TSVT_STEP_LINE_START = 8,
    TSVT_STEP_LINE_END = 9
};

/* Which way a selection runs, from tsvt_selection_order. */
enum tsvt_selection_order {
    TSVT_ORDER_FORWARD = 0,
    TSVT_ORDER_REVERSE = 1,
    /* Rectangles whose start is at the top right or the bottom left. */
    TSVT_ORDER_MIRRORED_FORWARD = 2,
    TSVT_ORDER_MIRRORED_REVERSE = 3
};

/* How clicks become selections; see tsvt_gesture_press. */
typedef struct tsvt_gesture_options {
    /* sizeof(tsvt_gesture_options), set by tsvt_gesture_options_init. */
    size_t size;
    /* A press within this time of the one before, and within this distance of the first one, counts
     * as another click of the same sequence. */
    uint64_t repeat_interval_ns;
    double repeat_distance;
    /* TSVT_SELECT_* for the first, the second and the third click. */
    uint32_t granularity[3];
    /* Scalars that end a word, or null for the usual ones. */
    const uint32_t *boundaries;
    size_t boundary_count;
    /* Width of a cell, space left of the first column, and height of the grid, in pixels. */
    uint32_t cell_width;
    uint32_t padding_left;
    double height;
} tsvt_gesture_options;

/* One placement of an image on the shown screen. */
typedef struct tsvt_image_placement {
    uint32_t image_id;
    /* Zero when the program gave none. */
    uint32_t placement_id;
    /* Top left cell, relative to the top left of the screen. An image that scrolled partly off the
     * top has a negative row. */
    int64_t column;
    int64_t row;
    /* Size in cells. */
    uint32_t columns;
    uint32_t rows;
    /* Where the image starts inside the first cell, and the size to draw it at, in pixels. It need
     * not fill the cells. */
    uint32_t x_offset;
    uint32_t y_offset;
    uint32_t width;
    uint32_t height;
    /* The part of the image that is shown, in pixels of the image. */
    uint32_t source_x;
    uint32_t source_y;
    uint32_t source_width;
    uint32_t source_height;
    /* Images with a negative z are drawn below the text. */
    int32_t z;
    /* The image is shown by placeholder cells in the text: draw what tsvt_placeholder_images gives
     * for each row. `column`, `row`, `width` and `height` are zero. */
    bool by_placeholders;
} tsvt_image_placement;

typedef struct tsvt_image {
    uint32_t width;
    uint32_t height;
    /* Bytes per pixel: 3 for RGB, 4 for RGBA. */
    uint32_t channels;
    /* Changes whenever the pixels do, also with the frames of an animation. */
    uint64_t revision;
} tsvt_image;

/* A further cursor that the program shows (Kitty's multiple cursors protocol). */
typedef struct tsvt_extra_cursor {
    uint32_t column;
    uint32_t row;
    /* 0 block, 1 underline, 2 bar, 3 the shape of the main cursor. */
    uint32_t shape;
} tsvt_extra_cursor;

/* The color that a program gave the text under an extra cursor, or the cursor itself. */
typedef struct tsvt_extra_cursor_color {
    /* One of TSVT_EXTRA_COLOR_*. */
    uint32_t kind;
    /* 0xRRGGBB for TSVT_EXTRA_COLOR_RGB, the palette index for TSVT_EXTRA_COLOR_INDEXED, else 0. */
    uint32_t value;
} tsvt_extra_cursor_color;

enum tsvt_extra_cursor_color_kind {
    /* As the main cursor. */
    TSVT_EXTRA_COLOR_UNSET = 0,
    /* Reverse video. */
    TSVT_EXTRA_COLOR_REVERSE = 1,
    TSVT_EXTRA_COLOR_RGB = 2,
    TSVT_EXTRA_COLOR_INDEXED = 3
};

/* A drag over the terminal, for tsvt_drag_move and tsvt_drag_drop. */
typedef struct tsvt_drag {
    uint32_t column;
    uint32_t row;
    /* Pixels from the top left of the grid. */
    int32_t x;
    int32_t y;
    bool allow_copy;
    bool allow_move;
} tsvt_drag;

/* Results of a request to the clipboard, for tsvt_finish_clipboard_*. */
enum tsvt_clipboard_result {
    TSVT_CLIPBOARD_DONE = 0,
    /* The user or a setting refused. */
    TSVT_CLIPBOARD_DENIED = 1,
    TSVT_CLIPBOARD_UNSUPPORTED = 2,
    TSVT_CLIPBOARD_BUSY = 3,
    TSVT_CLIPBOARD_FAILED = 4
};

/* Actions for tsvt_key_encode. */
enum tsvt_key_action {
    TSVT_KEY_RELEASE = 0,
    TSVT_KEY_PRESS = 1,
    TSVT_KEY_REPEAT = 2
};

/* Modifier bits for tsvt_key_encode. */
enum tsvt_key_mod {
    TSVT_MOD_SHIFT = 1,
    TSVT_MOD_CTRL = 2,
    TSVT_MOD_ALT = 4,
    TSVT_MOD_SUPER = 8,
    TSVT_MOD_CAPS_LOCK = 16,
    TSVT_MOD_NUM_LOCK = 32,
    TSVT_MOD_RIGHT_SHIFT = 64,
    TSVT_MOD_RIGHT_CTRL = 128,
    TSVT_MOD_RIGHT_ALT = 256,
    TSVT_MOD_RIGHT_SUPER = 512
};

/* Physical keys for tsvt_key_encode. */
typedef enum tsvt_key {
    TSVT_KEY_UNIDENTIFIED = 0,
    TSVT_KEY_BACKQUOTE = 1,
    TSVT_KEY_BACKSLASH = 2,
    TSVT_KEY_BRACKET_LEFT = 3,
    TSVT_KEY_BRACKET_RIGHT = 4,
    TSVT_KEY_COMMA = 5,
    TSVT_KEY_DIGIT0 = 6,
    TSVT_KEY_DIGIT1 = 7,
    TSVT_KEY_DIGIT2 = 8,
    TSVT_KEY_DIGIT3 = 9,
    TSVT_KEY_DIGIT4 = 10,
    TSVT_KEY_DIGIT5 = 11,
    TSVT_KEY_DIGIT6 = 12,
    TSVT_KEY_DIGIT7 = 13,
    TSVT_KEY_DIGIT8 = 14,
    TSVT_KEY_DIGIT9 = 15,
    TSVT_KEY_EQUAL = 16,
    TSVT_KEY_INTL_BACKSLASH = 17,
    TSVT_KEY_INTL_RO = 18,
    TSVT_KEY_INTL_YEN = 19,
    TSVT_KEY_A = 20,
    TSVT_KEY_B = 21,
    TSVT_KEY_C = 22,
    TSVT_KEY_D = 23,
    TSVT_KEY_E = 24,
    TSVT_KEY_F = 25,
    TSVT_KEY_G = 26,
    TSVT_KEY_H = 27,
    TSVT_KEY_I = 28,
    TSVT_KEY_J = 29,
    TSVT_KEY_K = 30,
    TSVT_KEY_L = 31,
    TSVT_KEY_M = 32,
    TSVT_KEY_N = 33,
    TSVT_KEY_O = 34,
    TSVT_KEY_P = 35,
    TSVT_KEY_Q = 36,
    TSVT_KEY_R = 37,
    TSVT_KEY_S = 38,
    TSVT_KEY_T = 39,
    TSVT_KEY_U = 40,
    TSVT_KEY_V = 41,
    TSVT_KEY_W = 42,
    TSVT_KEY_X = 43,
    TSVT_KEY_Y = 44,
    TSVT_KEY_Z = 45,
    TSVT_KEY_MINUS = 46,
    TSVT_KEY_PERIOD = 47,
    TSVT_KEY_QUOTE = 48,
    TSVT_KEY_SEMICOLON = 49,
    TSVT_KEY_SLASH = 50,
    TSVT_KEY_ALT_LEFT = 51,
    TSVT_KEY_ALT_RIGHT = 52,
    TSVT_KEY_BACKSPACE = 53,
    TSVT_KEY_CAPS_LOCK = 54,
    TSVT_KEY_CONTEXT_MENU = 55,
    TSVT_KEY_CONTROL_LEFT = 56,
    TSVT_KEY_CONTROL_RIGHT = 57,
    TSVT_KEY_ENTER = 58,
    TSVT_KEY_META_LEFT = 59,
    TSVT_KEY_META_RIGHT = 60,
    TSVT_KEY_SHIFT_LEFT = 61,
    TSVT_KEY_SHIFT_RIGHT = 62,
    TSVT_KEY_SPACE = 63,
    TSVT_KEY_TAB = 64,
    TSVT_KEY_CONVERT = 65,
    TSVT_KEY_KANA_MODE = 66,
    TSVT_KEY_NON_CONVERT = 67,
    TSVT_KEY_DELETE = 68,
    TSVT_KEY_END = 69,
    TSVT_KEY_HELP = 70,
    TSVT_KEY_HOME = 71,
    TSVT_KEY_INSERT = 72,
    TSVT_KEY_PAGE_DOWN = 73,
    TSVT_KEY_PAGE_UP = 74,
    TSVT_KEY_ARROW_DOWN = 75,
    TSVT_KEY_ARROW_LEFT = 76,
    TSVT_KEY_ARROW_RIGHT = 77,
    TSVT_KEY_ARROW_UP = 78,
    TSVT_KEY_NUM_LOCK = 79,
    TSVT_KEY_NUMPAD0 = 80,
    TSVT_KEY_NUMPAD1 = 81,
    TSVT_KEY_NUMPAD2 = 82,
    TSVT_KEY_NUMPAD3 = 83,
    TSVT_KEY_NUMPAD4 = 84,
    TSVT_KEY_NUMPAD5 = 85,
    TSVT_KEY_NUMPAD6 = 86,
    TSVT_KEY_NUMPAD7 = 87,
    TSVT_KEY_NUMPAD8 = 88,
    TSVT_KEY_NUMPAD9 = 89,
    TSVT_KEY_NUMPAD_ADD = 90,
    TSVT_KEY_NUMPAD_BACKSPACE = 91,
    TSVT_KEY_NUMPAD_CLEAR = 92,
    TSVT_KEY_NUMPAD_CLEAR_ENTRY = 93,
    TSVT_KEY_NUMPAD_COMMA = 94,
    TSVT_KEY_NUMPAD_DECIMAL = 95,
    TSVT_KEY_NUMPAD_DIVIDE = 96,
    TSVT_KEY_NUMPAD_ENTER = 97,
    TSVT_KEY_NUMPAD_EQUAL = 98,
    TSVT_KEY_NUMPAD_MEMORY_ADD = 99,
    TSVT_KEY_NUMPAD_MEMORY_CLEAR = 100,
    TSVT_KEY_NUMPAD_MEMORY_RECALL = 101,
    TSVT_KEY_NUMPAD_MEMORY_STORE = 102,
    TSVT_KEY_NUMPAD_MEMORY_SUBTRACT = 103,
    TSVT_KEY_NUMPAD_MULTIPLY = 104,
    TSVT_KEY_NUMPAD_PAREN_LEFT = 105,
    TSVT_KEY_NUMPAD_PAREN_RIGHT = 106,
    TSVT_KEY_NUMPAD_SUBTRACT = 107,
    TSVT_KEY_NUMPAD_SEPARATOR = 108,
    TSVT_KEY_NUMPAD_UP = 109,
    TSVT_KEY_NUMPAD_DOWN = 110,
    TSVT_KEY_NUMPAD_RIGHT = 111,
    TSVT_KEY_NUMPAD_LEFT = 112,
    TSVT_KEY_NUMPAD_BEGIN = 113,
    TSVT_KEY_NUMPAD_HOME = 114,
    TSVT_KEY_NUMPAD_END = 115,
    TSVT_KEY_NUMPAD_INSERT = 116,
    TSVT_KEY_NUMPAD_DELETE = 117,
    TSVT_KEY_NUMPAD_PAGE_UP = 118,
    TSVT_KEY_NUMPAD_PAGE_DOWN = 119,
    TSVT_KEY_ESCAPE = 120,
    TSVT_KEY_F1 = 121,
    TSVT_KEY_F2 = 122,
    TSVT_KEY_F3 = 123,
    TSVT_KEY_F4 = 124,
    TSVT_KEY_F5 = 125,
    TSVT_KEY_F6 = 126,
    TSVT_KEY_F7 = 127,
    TSVT_KEY_F8 = 128,
    TSVT_KEY_F9 = 129,
    TSVT_KEY_F10 = 130,
    TSVT_KEY_F11 = 131,
    TSVT_KEY_F12 = 132,
    TSVT_KEY_F13 = 133,
    TSVT_KEY_F14 = 134,
    TSVT_KEY_F15 = 135,
    TSVT_KEY_F16 = 136,
    TSVT_KEY_F17 = 137,
    TSVT_KEY_F18 = 138,
    TSVT_KEY_F19 = 139,
    TSVT_KEY_F20 = 140,
    TSVT_KEY_F21 = 141,
    TSVT_KEY_F22 = 142,
    TSVT_KEY_F23 = 143,
    TSVT_KEY_F24 = 144,
    TSVT_KEY_F25 = 145,
    TSVT_KEY_FN = 146,
    TSVT_KEY_FN_LOCK = 147,
    TSVT_KEY_PRINT_SCREEN = 148,
    TSVT_KEY_SCROLL_LOCK = 149,
    TSVT_KEY_PAUSE = 150,
    TSVT_KEY_BROWSER_BACK = 151,
    TSVT_KEY_BROWSER_FAVORITES = 152,
    TSVT_KEY_BROWSER_FORWARD = 153,
    TSVT_KEY_BROWSER_HOME = 154,
    TSVT_KEY_BROWSER_REFRESH = 155,
    TSVT_KEY_BROWSER_SEARCH = 156,
    TSVT_KEY_BROWSER_STOP = 157,
    TSVT_KEY_EJECT = 158,
    TSVT_KEY_LAUNCH_APP1 = 159,
    TSVT_KEY_LAUNCH_APP2 = 160,
    TSVT_KEY_LAUNCH_MAIL = 161,
    TSVT_KEY_MEDIA_PLAY_PAUSE = 162,
    TSVT_KEY_MEDIA_SELECT = 163,
    TSVT_KEY_MEDIA_STOP = 164,
    TSVT_KEY_MEDIA_TRACK_NEXT = 165,
    TSVT_KEY_MEDIA_TRACK_PREVIOUS = 166,
    TSVT_KEY_POWER = 167,
    TSVT_KEY_SLEEP = 168,
    TSVT_KEY_AUDIO_VOLUME_DOWN = 169,
    TSVT_KEY_AUDIO_VOLUME_MUTE = 170,
    TSVT_KEY_AUDIO_VOLUME_UP = 171,
    TSVT_KEY_WAKE_UP = 172,
    TSVT_KEY_COPY = 173,
    TSVT_KEY_CUT = 174,
    TSVT_KEY_PASTE = 175,
} tsvt_key;

/* Version of the library: major << 16 | minor << 8 | patch. */
uint32_t tsvt_version(void);

/* Version of the Unicode data for widths and grapheme clusters, packed as in tsvt_version. */
uint32_t tsvt_unicode_version(void);

/* --- Terminals --- */

/* Fills `config` with the defaults: 80 by 24 cells, 10,000 rows of scrollback, a steady block
 * cursor, events, no images. */
void tsvt_config_init(tsvt_config *config);

/* Creates a terminal; null stands for the defaults. Returns zero when a size is out of range, when
 * the scrollback is over TSVT_MAX_SCROLLBACK, when cursor_shape is not 0 to 2, or when memory ran
 * out. Returns zero, too, when the config is smaller than its first version. */
tsvt_terminal tsvt_new(const tsvt_config *config);

/* Frees a terminal. Returns false for a handle that is not live, and also while another call holds the
 * handle: the terminal then stays alive, so call tsvt_free again once that call has returned. */
bool tsvt_free(tsvt_terminal terminal);

/* Feeds program output to the terminal and returns how many bytes it used. It stops early when
 * its event queue or its reply buffer is full, after about 10 ms of slow sequences, and right after
 * a request for another size (TSVT_EVENT_RESIZE_REQUEST) or for an image in a file
 * (TSVT_EVENT_IMAGE_FILE), so that you can answer before the output that builds on it.
 * Drain tsvt_next_event and tsvt_take_replies, then pass the rest. Returns SIZE_MAX for an invalid
 * handle and for a null `bytes` with a nonzero length. */
size_t tsvt_write(tsvt_terminal terminal, const uint8_t *bytes, size_t length);

/* Resets the terminal as RIS does, for the "reset" command of an application: the text, the
 * scrollback, modes, styles and the title are gone, and a sequence that has not ended is forgotten.
 * The settings of the embedder stay, and so do events and replies that were not taken yet. Returns
 * false for an invalid handle. */
bool tsvt_reset(tsvt_terminal terminal);

/* Drops the rows above the primary screen. Returns false for an invalid handle. */
bool tsvt_clear_scrollback(tsvt_terminal terminal);

/* Makes the scrollback take less memory without changing what it holds: above all rows with characters
 * beyond Latin-1, and rows whose color changes every few cells. A call takes up to 1,024 rows. Returns
 * whether there is more to do, and false for an invalid handle. Call it until it returns false once
 * there was no output for a few seconds; the terminal never does it by itself. */
bool tsvt_compact_scrollback(tsvt_terminal terminal);

/* Changes the size. Returns false for a dimension that is zero or too large. A program that asked
 * to hear of its size (mode 2048) gets a reply, so drain tsvt_take_replies afterwards. */
bool tsvt_resize(tsvt_terminal terminal, uint64_t cols, uint64_t rows);

/* Like tsvt_resize, and moves `count` points on the shown screen with the text that they are on, such
 * as the ends of a selection or the first row that a view shows. One behind the text of its row stays
 * as far behind it as the new width allows. Afterwards the row of a point whose text is not stored any
 * more is below tsvt_first_row. Meant for a few hundred points at most. Also returns false, with
 * nothing changed, for null points with a nonzero count. */
bool tsvt_resize_with_points(tsvt_terminal terminal, uint64_t cols, uint64_t rows, tsvt_point *points, size_t count);

/* Whether a resize may bring rows back from the scrollback when the screen gets more room, as it does by
 * default. Without it, blank rows follow at the bottom, and only a line that begins in the scrollback and
 * ends on the screen can come back. Turn it off for a pseudoconsole of Windows (ConPTY), whose own screen
 * cannot take rows back and would then differ. */
bool tsvt_set_resize_pulls_scrollback(tsvt_terminal terminal, bool on);

/* Sets the size of one cell in pixels. While it is zero, as in a new terminal, programs get no
 * answer when they ask for sizes in pixels, and the reports of mode 2048 say zero pixels. Set it
 * before tsvt_resize when both change. Returns false for an invalid handle. */
bool tsvt_set_cell_size(tsvt_terminal terminal, uint32_t width, uint32_t height);

/* Writes the current size. Returns false for an invalid handle. */
bool tsvt_size(tsvt_terminal terminal, uint32_t *cols, uint32_t *rows);

/* How often a resize has rewrapped the text so far. Absolute row numbers that were stored before
 * the number changed no longer name the same text. Returns UINT64_MAX for an invalid handle. */
uint64_t tsvt_resizes(tsvt_terminal terminal);

/* Whether the alternate screen is shown, which has no scrollback. */
bool tsvt_is_alternate(tsvt_terminal terminal);

/* Whether the cursor is at a prompt of the shell or in the command that is typed there. An
 * application can then close the terminal without a question. False on the alternate screen, without
 * shell integration (OSC 133), and for an invalid handle. */
bool tsvt_cursor_at_prompt(tsvt_terminal terminal);

/* --- What programs can ask about the embedder --- */

/* Sets a TSVT_TEXT_*. Returns false for an unknown text, one longer than TSVT_MAX_TEXT, a null text
 * with a nonzero length, and an invalid handle. A null text with a length of zero sets an empty text. */
bool tsvt_set_text(tsvt_terminal terminal, uint32_t text, const uint8_t *bytes, size_t length);

/* Sets a TSVT_COLOR_SCHEME_*. A program that asked to hear of changes (mode 2031) gets a reply. */
bool tsvt_set_color_scheme(tsvt_terminal terminal, uint32_t scheme);

/* Says whether the terminal can be seen. A program that asked to hear of changes gets a reply. */
bool tsvt_set_visible(tsvt_terminal terminal, bool visible);

/* Sets what the embedder takes part in, as TSVT_CAN_* bits; nothing in a new terminal. To programs
 * the others look unsupported. Returns false for an unknown bit and for an invalid handle. */
bool tsvt_set_capabilities(tsvt_terminal terminal, uint32_t capabilities);

/* Sets the answers to the device attributes requests: the conformance level (62 is a VT220), the
 * feature numbers of DA1, the terminal type and firmware version of DA2 and the unit id of DA3.
 * Returns false for more than 32 features. */
bool tsvt_set_device(tsvt_terminal terminal, uint16_t conformance, const uint16_t *features,
                     size_t feature_count, uint16_t type, uint16_t firmware, uint32_t unit_id);

/* --- Drawing --- */

/* While the DEC private mode 2026 is set, the program is in the middle of a picture. Draw the
 * picture from before until the mode is reset, but wait no longer than about a second.
 *
 * Brings the frame up to date and returns a TSVT_DAMAGE_* value. Call it before drawing, and
 * tsvt_mark_drawn after. Returns TSVT_DAMAGE_NONE for an invalid handle. */
uint32_t tsvt_update(tsvt_terminal terminal);

/* Call after everything that tsvt_update reported was drawn. Returns false for an invalid handle. */
bool tsvt_mark_drawn(tsvt_terminal terminal);

/* Whether screen row `row` (0 is the top of the screen) has to be drawn again as of the last
 * tsvt_update. False for an invalid handle or a row beyond the screen. */
bool tsvt_row_changed(tsvt_terminal terminal, uint64_t row);

/* Whether a changed row shows what another row showed before, as after scrolling. A renderer that
 * keeps drawn rows by tsvt_row_revision can use them again. False for an invalid handle. */
bool tsvt_rows_moved(tsvt_terminal terminal);

/* Identifies the look of screen row `row` as of the last tsvt_update: its content, styles and
 * colors. Rows with the same number look the same. Returns UINT64_MAX for an invalid handle or
 * row. */
uint64_t tsvt_row_revision(tsvt_terminal terminal, uint64_t row);

/* Writes the cells of row `index` and returns the number of cells in the row, which is the number
 * of columns. Index zero is the oldest kept row; the screen follows the scrollback. The cells are
 * written only when `capacity` holds all of them, so the buffer needs the number that was returned
 * before. Returns SIZE_MAX for an invalid handle or index. */
size_t tsvt_read_row(tsvt_terminal terminal, uint64_t index, tsvt_cell *cells, size_t capacity);

/* Writes the row flags (TSVT_ROW_*) of row `index`. Returns false for an invalid handle or index. */
bool tsvt_row_flags(tsvt_terminal terminal, uint64_t index, uint32_t *flags);

/* Writes all scalars of one cell of row `index`, none for a blank, and returns how many
 * there are. Writes nothing when `scalars` holds fewer. Returns SIZE_MAX for an invalid handle, an
 * index beyond the scrollback and the screen, or a column beyond the row. */
size_t tsvt_row_grapheme(tsvt_terminal terminal, uint64_t index, uint64_t column, uint32_t *scalars, size_t capacity);

/* Rows that scrolled off the top of the primary screen and are kept. Returns SIZE_MAX for an
 * invalid handle. */
size_t tsvt_scrollback_rows(tsvt_terminal terminal);

/* Absolute number of row index zero. A row keeps its absolute number while text scrolls, so this
 * number grows when the oldest rows are dropped. A resize that rewraps text and tsvt_restore give the
 * rows new numbers.
 * Returns UINT64_MAX for an invalid handle. */
uint64_t tsvt_first_row(tsvt_terminal terminal);

/* The first row of the closest prompt (OSC 133) that begins above or below `row`, for a view that jumps
 * to it; both are absolute numbers. UINT64_MAX when there is none, when `row` for tsvt_prompt_above is
 * more than one below the last row, and for an invalid handle. */
uint64_t tsvt_prompt_above(tsvt_terminal terminal, uint64_t row);
uint64_t tsvt_prompt_below(tsvt_terminal terminal, uint64_t row);

/* Writes the cursor column, row and TSVT_CURSOR_* flags. Returns false for an invalid handle. */
bool tsvt_cursor(tsvt_terminal terminal, uint32_t *column, uint32_t *row, uint32_t *flags);

/* Writes the extra cursors and returns how many there are; writes nothing when `cursors` holds
 * fewer. Returns SIZE_MAX for an invalid handle. */
size_t tsvt_extra_cursors(tsvt_terminal terminal, tsvt_extra_cursor *cursors, size_t capacity);

/* Writes the colors of the extra cursors: first the text under them, then the cursors. A null pointer
 * writes nothing. Returns false for an invalid handle. */
bool tsvt_extra_cursor_colors(tsvt_terminal terminal, tsvt_extra_cursor_color *text, tsvt_extra_cursor_color *cursor);

/* --- Events and replies --- */

/* Copies the window title and returns its length; copies nothing when the buffer is too small.
 * Returns SIZE_MAX for an invalid handle. The title is valid UTF-8, at most 1024 bytes, and is cut
 * between two characters. */
size_t tsvt_title(tsvt_terminal terminal, uint8_t *out, size_t capacity);

/* Copies the working directory that the program reported, as tsvt_title, with the bytes the program
 * sent (at most 2047 of them). Returns SIZE_MAX for an invalid handle. */
size_t tsvt_working_directory(tsvt_terminal terminal, uint8_t *out, size_t capacity);

/* Takes the oldest event. Its kind goes to *kind (which may be null) and its payload to `out`.
 * Returns the payload length, or zero with TSVT_EVENT_NONE when there is no event. When the
 * payload does not fit, nothing is copied, the event stays queued, and the length is returned so
 * the caller can retry with a larger buffer. An event without a payload always fits: the first call
 * takes it, also with a null buffer, and no second call must follow. Returns SIZE_MAX for an invalid
 * handle. There is no call that discards an event: to skip one, pass a buffer that holds its
 * payload. A loop that never does so does not end. */
size_t tsvt_next_event(tsvt_terminal terminal, uint32_t *kind, uint8_t *out, size_t capacity);

/* Copies replies the program must receive, in order, as many bytes as fit, and returns how many
 * were copied. The rest stays for the next call. Zero when there are none. Returns SIZE_MAX for an
 * invalid handle. Unlike the other output buffers, this one is filled partly when the replies do not
 * fit. A null buffer copies nothing and returns zero; the replies are kept for the next call. */
size_t tsvt_take_replies(tsvt_terminal terminal, uint8_t *out, size_t capacity);

/* --- Modes, links and colors --- */

/* Whether a mode is set: a DEC private mode when `ansi` is false, an ANSI mode when it is true.
 * False for a number that names no mode, and for an invalid handle. */
bool tsvt_mode(tsvt_terminal terminal, uint32_t number, bool ansi);

/* Copies the target of link `link` (a cell's link field) and returns its length. Zero when there
 * is no such link. Returns SIZE_MAX for an invalid handle. Ask when the target is needed: once no
 * cell uses a link, another one can get its number. */
size_t tsvt_link(tsvt_terminal terminal, uint32_t link, uint8_t *out, size_t capacity);

/* Sets the default color of `slot`, a palette entry included, to `rgb` (0xRRGGBB). The program can
 * replace it, and a reset by the program goes back to this value. TSVT_NO_COLOR takes the default
 * back: a palette entry gets its built-in color again, the other slots have none. Returns false for
 * an unknown slot or an invalid handle. */
bool tsvt_set_default_color(tsvt_terminal terminal, uint32_t slot, uint32_t rgb);

/* Sets the 256 palette entries from `colors` (0xRRGGBB each, or TSVT_NO_COLOR for the built-in
 * color), as the defaults that a reset by the program goes back to. Returns false when `colors` is null or the handle is invalid. */
bool tsvt_set_palette(tsvt_terminal terminal, const uint32_t *colors);

/* Writes the color that `slot` has now. Returns false when neither the embedder nor the program
 * set one, for an unknown slot and for an invalid handle. */
bool tsvt_color(tsvt_terminal terminal, uint32_t slot, uint32_t *rgb);

/* Writes the color that the program set for `slot`. Returns false when it set none and for an
 * invalid handle. */
bool tsvt_replaced_color(tsvt_terminal terminal, uint32_t slot, uint32_t *rgb);

/* Reads a color as programs write it: "#rgb" to "#rrrrggggbbbb", "rgb:r/g/b", "rgbi:r/g/b" with
 * decimal fractions from 0 to 1 (no exponents), or an X11 name. Returns false for anything else,
 * and for a null text with a nonzero length. */
bool tsvt_parse_color(const uint8_t *text, size_t length, uint32_t *rgb);

/* --- Input --- */

/* Encodes a key press for the modes that the program set and returns its length, which is zero when
 * the key sends nothing. Writes nothing when `out` is too small. Returns SIZE_MAX for an invalid
 * handle, a null event or a value out of range. */
size_t tsvt_key_encode(tsvt_terminal terminal, const tsvt_key_event *event, uint8_t *out, size_t capacity);

/* As tsvt_key_encode, but sends every press, repeat and release as a record for a Windows console (Win32 input
 * mode), unless the program uses the Kitty keyboard protocol. Use it in front of a pseudoconsole of Windows
 * (ConPTY) while tsvt_mode says that mode 9001 is on, with which the console asks for the records. Without
 * `native`, and for its parts that are not known, the library works out what Windows would say, which is right
 * for most keyboard layouts. */
size_t tsvt_key_encode_win32(tsvt_terminal terminal, const tsvt_key_event *event, const tsvt_win32_key *native,
                             uint8_t *out, size_t capacity);

/* Sets how the macOS modifiers work in tsvt_key_encode: `option_as_alt` as in tsvt_key_options, and
 * `macos` for the macOS rules, which are on by default when the library was built for macOS. */
bool tsvt_set_key_platform(tsvt_terminal terminal, uint32_t option_as_alt, bool macos);

/* Fills `options` with the defaults of a new terminal. */
void tsvt_key_options_init(tsvt_key_options *options);

/* Writes the options that tsvt_key_encode uses for this terminal now. */
bool tsvt_key_options_of(tsvt_terminal terminal, tsvt_key_options *options);

/* Encodes a key press without a terminal, as tsvt_key_encode. A null `options` stands for the
 * defaults of tsvt_key_options_init. Returns SIZE_MAX for a null event, for an options or event value
 * out of range, and for an options `size` smaller than the first version. A buffer that is too small
 * gets nothing written, and the length is returned, as for the other output functions. */
size_t tsvt_key_encode_with(const tsvt_key_options *options, const tsvt_key_event *event, uint8_t *out,
                            size_t capacity);

/* Which mouse events the program asked for, a TSVT_MOUSE_EVENTS_* value. While it is not
 * TSVT_MOUSE_EVENTS_NONE, pass mouse events to tsvt_mouse_encode instead of selecting text.
 * TSVT_MOUSE_EVENTS_NONE for an invalid handle. */
uint32_t tsvt_mouse_events(tsvt_terminal terminal);

/* Whether the program wants to get clicks with Shift itself: 1 yes, 0 no, -1 it did not say, and -2
 * for an invalid handle. */
int32_t tsvt_mouse_shift_capture(tsvt_terminal terminal);

/* The pointer shape that the program asked for, a TSVT_MOUSE_SHAPE_* value. A new terminal shows
 * TSVT_MOUSE_SHAPE_TEXT. Returns TSVT_MOUSE_SHAPE_DEFAULT for an invalid handle. */
uint32_t tsvt_mouse_shape(tsvt_terminal terminal);

/* Encodes a mouse event for what the program asked for and returns its length, which is zero when
 * it does not want the event. Writes nothing when `out` is too small. Returns SIZE_MAX for an
 * invalid handle, a null pointer, a cell size of zero or a value out of range. */
size_t tsvt_mouse_encode(tsvt_terminal terminal, const tsvt_mouse_event *event, const tsvt_surface *surface,
                         uint8_t *out, size_t capacity);

/* Encodes that the terminal got or lost the keyboard focus. Zero when the program did not ask for
 * it (mode 1004), and SIZE_MAX for an invalid handle. */
size_t tsvt_focus_encode(tsvt_terminal terminal, bool gained, uint8_t *out, size_t capacity);

/* Writes what the program has to read for a left click on `at`, so that the shell moves its cursor there:
 * arrow keys or a mouse event, as the shell asked (OSC 133). Zero when there is nothing to send: the
 * cursor is at no prompt whose shell wants clicks, the click is above that prompt or needs more than 16,384
 * keys. Call it when the button is released without a selection and tsvt_mouse_events is
 * TSVT_MOUSE_EVENTS_NONE. Returns SIZE_MAX for an invalid handle or a null `at`. */
size_t tsvt_prompt_click_encode(tsvt_terminal terminal, const tsvt_point *at, uint8_t *out, size_t capacity);

/* Prepares text to be pasted: control characters that could act as commands are replaced, and it is
 * put into brackets when the program asked for that (mode 2004). Returns the length, SIZE_MAX for an
 * invalid handle, and SIZE_MAX for a null text with a nonzero length. */
size_t tsvt_paste_encode(tsvt_terminal terminal, const uint8_t *text, size_t length, uint8_t *out,
                         size_t capacity);

/* Whether pasted text can start no command by itself: false when it has a line break or the end of
 * a bracketed paste in it, and for a null text with a nonzero length. A terminal asks its user first
 * when this is false. */
bool tsvt_paste_is_safe(const uint8_t *text, size_t length);

/* --- Text and selections --- */

/* Fills `options` with the defaults: plain text, trimmed, the whole screen with its scrollback. */
void tsvt_format_options_init(tsvt_format_options *options);

/* Writes the text of the terminal and returns its length; writes nothing when `out` is too small.
 * Null options stand for the defaults. The text is made anew in every call, so start with a buffer
 * that is likely large enough. Returns SIZE_MAX for an invalid handle, an unknown kind, extra bits
 * that are not in tsvt_format_extra, and a color that is out of range. */
size_t tsvt_format(tsvt_terminal terminal, const tsvt_format_options *options, uint8_t *out, size_t capacity);

/* The functions tsvt_select_* write a selection and return true, or return false when there is
 * nothing to select at the point, or for an invalid handle. `boundaries` lists the scalars that end a
 * word; null stands for the usual ones. */
bool tsvt_select_word(tsvt_terminal terminal, uint64_t row, uint64_t column, const uint32_t *boundaries,
                      size_t boundary_count, tsvt_selection *selection);

/* The word nearest to `from` on the way to `to`, both included. False for an invalid handle or
 * nothing to select. */
bool tsvt_select_word_between(tsvt_terminal terminal, const tsvt_point *from, const tsvt_point *to,
                              const uint32_t *boundaries, size_t boundary_count, tsvt_selection *selection);

/* The whole line with its wrapped rows, without blanks at its ends when `trim` is true. False for
 * an invalid handle or a point that is not in the terminal. */
bool tsvt_select_line(tsvt_terminal terminal, uint64_t row, uint64_t column, bool trim, tsvt_selection *selection);

/* The output of the command at the point, when the shell marks its prompts (OSC 133). A blank cell
 * beside output or beside a prompt counts too. False for an invalid handle, a null selection, or
 * when no output is marked there. */
bool tsvt_select_output(tsvt_terminal terminal, uint64_t row, uint64_t column, tsvt_selection *selection);

/* Everything from the first to the last character. False for an invalid handle and when the terminal
 * holds no character other than blanks. */
bool tsvt_select_all(tsvt_terminal terminal, tsvt_selection *selection);

/* Moves the end of a selection by a TSVT_STEP_*, as Shift with an arrow key does. False for an invalid
 * handle, a null selection, a step out of range, or a selection whose end lies beyond the last row or
 * the last column of the terminal; the selection is then unchanged. */
bool tsvt_selection_adjust(tsvt_terminal terminal, tsvt_selection *selection, uint32_t step);

/* The TSVT_ORDER_* of a selection. TSVT_ORDER_FORWARD for a null selection. */
uint32_t tsvt_selection_order(const tsvt_selection *selection);

/* Writes the first and the last column of absolute row `row` to draw as selected, both included. Both
 * halves of a wide character go together, and so do the cell that stays blank at the end of a wrapped
 * row and the wide character that did not fit into it. Returns false when the row is not selected or
 * not kept, for a null selection and for an invalid handle. */
bool tsvt_selection_columns(tsvt_terminal terminal, const tsvt_selection *selection, uint64_t row,
                            uint64_t *first, uint64_t *last);

/* A gesture turns the presses and drags of the primary button into selections. Each terminal has
 * one. The functions return true with a selection, and false when there is none, which clears the
 * one that is shown. Until tsvt_gesture_set_options is called, a terminal uses the defaults of
 * tsvt_gesture_options_init. */

/* Fills `options`: half a second, five pixels, cell, word and line, the usual word boundaries. Set
 * the sizes in pixels yourself. */
void tsvt_gesture_options_init(tsvt_gesture_options *options);

/* Copies the options. Returns false for more than 256 boundaries, a granularity out of range, a cell
 * width of zero, a null options pointer, boundaries that are null with a count, or an invalid
 * handle. */
bool tsvt_gesture_set_options(tsvt_terminal terminal, const tsvt_gesture_options *options);

/* A press at `x`, `y` in pixels over the cell `at`. `time_ns` is a clock of the caller. Returns true
 * with the selection that the click makes, such as the word of a second click at the same place.
 * Returns false when the click makes none, as a first click does. Also false for a null pointer or
 * selection, a coordinate that is not finite, and an invalid handle. */
bool tsvt_gesture_press(tsvt_terminal terminal, uint64_t time_ns, const tsvt_point *at, double x, double y,
                        tsvt_selection *selection);

/* The pointer moved while the button is down. `rectangle` selects a rectangle of cells. Returns false
 * when there is no selection, for a null pointer, a coordinate that is not finite, and an invalid
 * handle. */
bool tsvt_gesture_drag(tsvt_terminal terminal, const tsvt_point *at, double x, double y, bool rectangle,
                       tsvt_selection *selection);

/* The button was released over the cell `at`, or outside the grid when `at` is null. Returns
 * whether it was a drag rather than a click, and false for an invalid handle. */
bool tsvt_gesture_release(tsvt_terminal terminal, const tsvt_point *at);

/* How many rows to scroll now because the pointer is above (negative) or below the grid during a
 * drag. Ask again about every 15 ms while it is not zero, scroll, then call tsvt_gesture_drag.
 * INT64_MIN for an invalid handle. */
int64_t tsvt_gesture_autoscroll(tsvt_terminal terminal);

/* Forgets the clicks so far. Returns false for an invalid handle. */
bool tsvt_gesture_reset(tsvt_terminal terminal);

/* --- Search --- */

/* Starts a search for UTF-8 text in the screen and its scrollback, without regard to ASCII case. It
 * has no matches yet: tsvt_search_update looks through the screen and tsvt_search_step through the
 * scrollback. Each terminal has one search; this ends the one before. An empty text finds nothing.
 * Returns false for an invalid handle and for a null text with a nonzero length. */
bool tsvt_search_start(tsvt_terminal terminal, const uint8_t *text, size_t length);

/* Ends the search and frees its results. Returns false for an invalid handle. */
bool tsvt_search_stop(tsvt_terminal terminal);

/* Brings the results up to date with the screen. Call it after tsvt_write and tsvt_resize. Returns
 * false for an invalid handle or when no search is running. */
bool tsvt_search_update(tsvt_terminal terminal);

/* Searches up to `rows` further rows of the scrollback, newest first, so that a long one does not
 * block. Returns true while there are rows left, and false for an invalid handle or when no search
 * is running. */
bool tsvt_search_step(tsvt_terminal terminal, uint64_t rows);

/* How many matches were found so far. SIZE_MAX for an invalid handle. */
size_t tsvt_search_count(tsvt_terminal terminal);

/* Writes match `index`, counted from the oldest. Returns false past the last one and for an invalid
 * handle. */
bool tsvt_search_match(tsvt_terminal terminal, size_t index, tsvt_selection *match);

/* Goes to the next match, toward older text, or to the previous one; both start again at the other
 * end. Writes the match. Returns false when there is none, and for an invalid handle. */
bool tsvt_search_next(tsvt_terminal terminal, tsvt_selection *match);
bool tsvt_search_previous(tsvt_terminal terminal, tsvt_selection *match);

/* --- Images (Kitty graphics protocol and Sixel) --- */

/* Changes whenever the images, their places or their pixels do. While it stays the same and the
 * screen did not change, there is nothing to draw anew. Returns zero for an invalid handle. */
uint64_t tsvt_images_revision(tsvt_terminal terminal);

/* Writes the placements that can be seen, lowest z first, and returns how many there are; writes
 * nothing when `placements` holds fewer. Set the size of a cell first (tsvt_set_cell_size): without it
 * only images whose size the program gave in cells are listed, and `width` and `height` are zero.
 * A Sixel image has one placement for each rectangle of cells that still shows a part of it.
 * Returns SIZE_MAX for an invalid handle and when memory ran out. */
size_t tsvt_images(tsvt_terminal terminal, tsvt_image_placement *placements, size_t capacity);

/* Describes an image. Returns false when it is not stored and for an invalid handle. */
bool tsvt_image_info(tsvt_terminal terminal, uint32_t image_id, tsvt_image *image);

/* Writes the pixels that an image shows now, row by row without padding, and returns their length.
 * Returns zero when the image is not stored and SIZE_MAX for an invalid handle. */
size_t tsvt_image_pixels(tsvt_terminal terminal, uint32_t image_id, uint8_t *out, size_t capacity);

/* Moves animations on to `now_ms`, a clock of the caller. Returns whether an image changed. Writes
 * after how many milliseconds to call it again, or UINT64_MAX when nothing moves; an animation
 * moves only while one of its images is placed on the screen. Returns false, and writes UINT64_MAX
 * when `next_ms` is not null, for an invalid handle. */
bool tsvt_images_tick(tsvt_terminal terminal, uint64_t now_ms, uint64_t *next_ms);

/* Writes what the placeholder cells of screen row `row` show, as placements to draw like those of
 * tsvt_images, and returns how many there are; writes nothing when `placements` holds fewer. An image
 * keeps its proportions and stands in the middle of the cells that the program chose for it. A row
 * beyond the screen has none. Returns SIZE_MAX for an invalid handle and when memory ran out. */
size_t tsvt_placeholder_images(tsvt_terminal terminal, uint64_t row, tsvt_image_placement *placements, size_t capacity);

/* Answers TSVT_EVENT_IMAGE_FILE with the bytes that it asks for. A null `data` with a zero `length` refuses,
 * and so does a tsvt_write without an answer; the program can not tell that from a file that holds no image.
 * Returns false when no request waits, for a null `data` with another length and for an invalid handle. */
bool tsvt_answer_image_file(tsvt_terminal terminal, const uint8_t *data, size_t length);

/* --- Notifications --- */

/* Takes TSVT_EVENT_KITTY_NOTIFICATION and TSVT_EVENT_CLOSE_NOTIFICATION, with the TSVT_NOTIFY_* bits of what
 * you can do; zero, as in a new terminal, turns them off. Returns false for other bits and for an invalid
 * handle. */
bool tsvt_set_notifications(tsvt_terminal terminal, uint32_t support);

/* Tells the program that the user clicked on its notification, when the event asks for it. `button` is the
 * number of the button, from 1 on, or zero for the notification itself. Pass the id of the event; nothing is
 * sent for one with other characters than an id can have. Do not call it when the program has ended: the shell
 * would take the answer as typed. Returns false for a null `id` with a length and for an invalid handle. */
bool tsvt_notification_activated(tsvt_terminal terminal, const uint8_t *id, size_t length, uint32_t button);

/* Tells the program that its notification is gone, for whatever reason, when the event asks for it. One that
 * another with the same id replaced is not gone. Do not call it when the program has ended. Returns what
 * tsvt_notification_activated does. */
bool tsvt_notification_closed(tsvt_terminal terminal, const uint8_t *id, size_t length);

/* Takes TSVT_EVENT_UNKNOWN_SEQUENCE, with at most `max_bytes` bytes of each sequence; zero, as in a new
 * terminal, turns it off. Returns false for an invalid handle. */
bool tsvt_set_unknown_sequences(tsvt_terminal terminal, size_t max_bytes);

/* --- Clipboard, and drag and drop --- */

/* Answers TSVT_EVENT_CLIPBOARD_QUERY, once for each query. Pass the text as it is on the clipboard,
 * the library encodes it in base64. Pass an empty text to refuse. The library does not track which
 * queries are open: a second answer to the same query is sent again.
 * `clipboard` is the byte of the event: visible ASCII (0x21 to 0x7E) other than ';'. `end` is 0 for BEL and 1 for
 * ST. Returns false for an invalid handle, for a `clipboard` or `end` that is not allowed, and for a
 * null text with a nonzero length; nothing is sent then. */
bool tsvt_answer_clipboard(tsvt_terminal terminal, uint8_t clipboard, uint8_t end, const uint8_t *text,
                           size_t length);

/* Answers TSVT_EVENT_CLIPBOARD_WRITE with a TSVT_CLIPBOARD_*. `remember` lets the program do the
 * same again without a question. Returns false for a request that is not open, for a result out of
 * range and for an invalid handle. At most 16 requests are open at a time: when there are more, the
 * oldest is answered with TSVT_CLIPBOARD_BUSY. */
bool tsvt_finish_clipboard_write(tsvt_terminal terminal, uint32_t request, uint32_t result, bool remember);

/* Adds one type to the answer of an open read request. With no data, the type is only listed. Returns
 * false for an invalid handle, a request that is not open, a null MIME type, and a null data pointer
 * with a nonzero length. */
bool tsvt_add_clipboard_data(tsvt_terminal terminal, uint32_t request, const uint8_t *mime, size_t mime_length,
                             const uint8_t *data, size_t length);

/* Answers TSVT_EVENT_CLIPBOARD_READ with what tsvt_add_clipboard_data collected, or with why there
 * is nothing. Returns false for an invalid handle, a request that is not open, and a result out of
 * range. */
bool tsvt_finish_clipboard_read(tsvt_terminal terminal, uint32_t request, uint32_t result, bool remember);

/* Something is dragged over the terminal. `mime_types` lists the types it has, one per line; those
 * with other characters than visible ASCII are left out. Returns false when the program does not
 * take drops, for an invalid handle, and for a null list with a nonzero length; handle the drop
 * yourself then. */
bool tsvt_drag_move(tsvt_terminal terminal, const tsvt_drag *drag, const uint8_t *mime_types, size_t length);

/* The drag left the terminal. Drops the data that tsvt_drag_add collected for it, whatever the result.
 * Returns false for an invalid handle and when the program takes no drops. */
bool tsvt_drag_leave(tsvt_terminal terminal);

/* What the program would do with a drop here: 0 nothing, 1 copy, 2 move. Zero for an invalid
 * handle. */
uint32_t tsvt_drag_accepted(tsvt_terminal terminal);

/* Adds one type of the dropped data, then tsvt_drag_drop drops it. The data is kept until the drop or
 * tsvt_drag_leave. At most TSVT_MAX_DRAG_ITEMS items wait for a drop. Returns false for an invalid
 * handle, a null MIME type, a null data pointer with a nonzero length, and when the items are full. */
bool tsvt_drag_add(tsvt_terminal terminal, const uint8_t *mime, size_t mime_length, const uint8_t *data,
                   size_t length);
/* Drops at `drag` the items that tsvt_drag_add collected, and clears them. Returns false for an
 * invalid handle, a null drag, and when the program takes no drops. */
bool tsvt_drag_drop(tsvt_terminal terminal, const tsvt_drag *drag);

/* --- Snapshots --- */

/* Writes a snapshot of the terminal and returns its length; writes nothing when the buffer is too
 * small. Returns SIZE_MAX for an invalid handle. */
size_t tsvt_snapshot(tsvt_terminal terminal, uint8_t *out, size_t capacity);

/* The same with the images of both screens, uncompressed. Each call writes it anew, so guess the size
 * generously: the length can be up to twice the graphics memory of each screen. */
size_t tsvt_snapshot_with_images(tsvt_terminal terminal, uint8_t *out, size_t capacity);

/* Replaces the terminal with a snapshot. The rows get new numbers, from zero for the oldest saved
 * one, or from more when an image begins above it. Images that do not fit graphics_bytes are dropped,
 * the oldest first. Returns false for an invalid handle, and for data that is not a snapshot, has more
 * than TSVT_MAX_SIDE columns or rows, or has more than 4,194,304 cells on the screen. The terminal is
 * unchanged then. A snapshot has no checksum: one that was altered but still has the right structure is
 * restored as it is. */
bool tsvt_restore(tsvt_terminal terminal, const uint8_t *data, size_t length);

/* --- Unicode --- */

/* Columns that a scalar takes: 0, 1 or 2. Control characters (below 0x20, and 0x7F to 0x9F) and the
 * surrogates 0xD800 to 0xDFFF take 0. Values above 0x10FFFF are not scalars; they take 1. */
uint32_t tsvt_codepoint_width(uint32_t codepoint);

#ifdef __cplusplus
}
#endif

#endif /* TSVT_H */
