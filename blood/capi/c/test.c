/*
 * Tests of the C interface. Each group checks the normal use, the failure values, and the byte
 * layouts of the events and replies. Build and run them with c/build.sh.
 */
#include "tsvt.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static unsigned long checks;
static unsigned long failures;

#define CHECK(cond)                                                                      \
    do {                                                                                 \
        checks++;                                                                        \
        if (!(cond)) {                                                                   \
            failures++;                                                                  \
            fprintf(stderr, "%s:%d: check failed: %s\n", __FILE__, __LINE__, #cond);     \
        }                                                                                \
    } while (0)

static tsvt_terminal make(uint64_t cols, uint64_t rows)
{
    tsvt_config c;
    tsvt_config_init(&c);
    c.cols = cols;
    c.rows = rows;
    return tsvt_new(&c);
}

static void feed(tsvt_terminal t, const char *text)
{
    size_t n = strlen(text);
    CHECK(tsvt_write(t, (const uint8_t *)text, n) == n);
}

/* Takes the next event into `out`, which holds `capacity` bytes. Returns its kind, or 0 when there
 * is none, and writes the payload length to *length. */
static uint32_t next(tsvt_terminal t, uint8_t *out, size_t capacity, size_t *length)
{
    uint32_t kind = 99;
    size_t n = tsvt_next_event(t, &kind, out, capacity);
    if (length) *length = n;
    return kind;
}

/* Takes events until one of `kind` shows up; its payload is left in out. Returns its length, or
 * SIZE_MAX when it did not come. */
static size_t expect_event(tsvt_terminal t, uint32_t kind, uint8_t *out, size_t capacity)
{
    for (int i = 0; i < 64; i++) {
        size_t n = 0;
        uint32_t k = next(t, out, capacity, &n);
        if (k == TSVT_EVENT_NONE) return SIZE_MAX;
        if (k == kind) return n;
    }
    return SIZE_MAX;
}

static uint32_t get_u32(const uint8_t *p)
{
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static uint64_t get_u64(const uint8_t *p)
{
    return (uint64_t)get_u32(p) | ((uint64_t)get_u32(p + 4) << 32);
}

/* --- Version, configuration and handles --- */

static void test_version_and_config(void)
{
    CHECK(tsvt_version() == ((TSVT_VERSION_MAJOR << 16) | (TSVT_VERSION_MINOR << 8) | TSVT_VERSION_PATCH));
    CHECK(tsvt_unicode_version() == (18u << 16));

    tsvt_config c;
    memset(&c, 0xAA, sizeof c);
    tsvt_config_init(&c);
    CHECK(c.size == sizeof c);
    CHECK(c.cols == 80 && c.rows == 24 && c.scrollback_rows == 10000);
    CHECK(c.cursor_shape == 0 && c.cursor_blink == false && c.events == true && c.graphics_bytes == 0);

    tsvt_terminal t = tsvt_new(NULL);
    CHECK(t != 0);
    uint32_t cols = 0, rows = 0;
    CHECK(tsvt_size(t, &cols, &rows));
    CHECK(cols == 80 && rows == 24);
    CHECK(tsvt_free(t));

    c.cols = 0;
    CHECK(tsvt_new(&c) == 0);
    c.cols = TSVT_MAX_SIDE + 1;
    CHECK(tsvt_new(&c) == 0);
    c.cols = 10;
    c.rows = 3;
    c.scrollback_rows = TSVT_MAX_SCROLLBACK + 1;
    CHECK(tsvt_new(&c) == 0);
    c.scrollback_rows = 5;
    c.cursor_shape = 3;
    CHECK(tsvt_new(&c) == 0);
    c.cursor_shape = 2;
    t = tsvt_new(&c);
    CHECK(t != 0);
    CHECK(tsvt_free(t));

    /* A struct from an older build: only its fields count, the rest keep their defaults. */
    struct {
        size_t size;
        uint64_t cols, rows, scrollback_rows, scrollback_bytes, graphics_bytes;
        uint32_t cursor_shape;
        bool cursor_blink, events;
    } old;
    memset(&old, 0, sizeof old);
    old.size = offsetof(tsvt_config, events) + sizeof(bool);
    old.cols = 12;
    old.rows = 4;
    old.events = true;
    t = tsvt_new((const tsvt_config *)&old);
    CHECK(t != 0);
    CHECK(tsvt_size(t, &cols, &rows) && cols == 12 && rows == 4);
    CHECK(tsvt_free(t));

    /* A struct smaller than its first version is refused. */
    old.size = offsetof(tsvt_config, events) - 1;
    CHECK(tsvt_new((const tsvt_config *)&old) == 0);

    /* A later struct with more fields is read up to the size of this header. */
    uint8_t big[sizeof(tsvt_config) + 16];
    memset(big, 0, sizeof big);
    tsvt_config_init((tsvt_config *)big);
    ((tsvt_config *)big)->size = sizeof big;
    ((tsvt_config *)big)->cols = 7;
    ((tsvt_config *)big)->rows = 2;
    t = tsvt_new((const tsvt_config *)big);
    CHECK(t != 0);
    CHECK(tsvt_size(t, &cols, &rows) && cols == 7 && rows == 2);
    CHECK(tsvt_free(t));
}

static void test_handles(void)
{
    CHECK(tsvt_free(0) == false);
    CHECK(tsvt_write(0, (const uint8_t *)"x", 1) == SIZE_MAX);
    CHECK(tsvt_size(0, NULL, NULL) == false);
    {
        tsvt_terminal t = make(4, 2);
        CHECK(tsvt_write(t, NULL, 5) == SIZE_MAX);
        CHECK(tsvt_write(t, NULL, 0) == 0);
        CHECK(tsvt_free(t));
    }
    CHECK(tsvt_update(0) == TSVT_DAMAGE_NONE);
    CHECK(tsvt_first_row(0) == UINT64_MAX);
    CHECK(tsvt_resizes(0) == UINT64_MAX);
    CHECK(tsvt_row_revision(0, 0) == UINT64_MAX);
    CHECK(tsvt_images_revision(0) == 0);

    tsvt_terminal t = make(4, 2);
    CHECK(t != 0);
    CHECK(tsvt_free(t));
    CHECK(tsvt_free(t) == false);
    CHECK(tsvt_write(t, (const uint8_t *)"x", 1) == SIZE_MAX);
    CHECK(tsvt_scrollback_rows(t) == SIZE_MAX);
    CHECK(tsvt_take_replies(t, NULL, 0) == SIZE_MAX);
    CHECK(tsvt_snapshot(t, NULL, 0) == SIZE_MAX);
    CHECK(tsvt_reset(t) == false);
    CHECK(tsvt_resize(t, 2, 2) == false);
}

static void test_write_and_rows(void)
{
    tsvt_terminal t = make(4, 2);
    CHECK(tsvt_write(t, (const uint8_t *)"a\x1b[1mb", 6) == 6);
    tsvt_cell cells[4 * 2];
    CHECK(tsvt_read_row(t, 0, cells, 4) == 4);
    CHECK(cells[0].codepoint == 'a' && cells[0].width == 0);
    CHECK(cells[0].attributes == 0);
    CHECK(cells[1].codepoint == 'b');
    CHECK(cells[1].attributes & TSVT_ATTR_BOLD);
    CHECK(cells[2].codepoint == 0);

    /* A buffer that is too small gets the length and nothing else. */
    tsvt_cell small[2];
    memset(small, 0x55, sizeof small);
    CHECK(tsvt_read_row(t, 0, small, 2) == 4);
    CHECK(small[0].codepoint == 0x55555555u);
    CHECK(tsvt_read_row(t, 0, NULL, 0) == 4);
    CHECK(tsvt_read_row(t, 9, cells, 4) == SIZE_MAX);
    /* No buffer has room for that many. */
    CHECK(tsvt_read_row(t, 0, cells, SIZE_MAX / 8 + 1) == SIZE_MAX);
    CHECK(tsvt_read_row(t, 0, cells, sizeof cells / sizeof *cells) == 4);

    tsvt_terminal wide = make(4, 2);
    feed(wide, "\xe4\xb8\xad");
    CHECK(tsvt_read_row(wide, 0, cells, 4) == 4);
    CHECK(cells[0].codepoint == 0x4E2D && cells[0].width == 1);
    CHECK(cells[1].width == 2);

    uint32_t scalars[4];
    feed(wide, "e\xcc\x81");
    CHECK(tsvt_row_grapheme(wide, 0, 2, scalars, 4) == 2);
    CHECK(scalars[0] == 'e' && scalars[1] == 0x0301);
    CHECK(tsvt_row_grapheme(wide, 0, 2, NULL, 0) == 2);

    uint32_t flags = 99;
    CHECK(tsvt_row_flags(t, 0, &flags) && flags == 0);
    CHECK(tsvt_row_flags(t, 5, &flags) == false);

    uint32_t column = 0, row = 0, cflags = 0;
    CHECK(tsvt_cursor(t, &column, &row, &cflags));
    CHECK(column == 2 && row == 0);
    CHECK(cflags & TSVT_CURSOR_VISIBLE);
    CHECK(tsvt_cursor(0, &column, &row, &cflags) == false);
    CHECK(tsvt_extra_cursors(t, NULL, 0) == 0);

    CHECK(tsvt_scrollback_rows(t) == 0);
    CHECK(tsvt_first_row(t) == 0);

    /* Output past the bottom scrolls the rows; the absolute number of row 0 moves on. */
    feed(t, "\r\n\r\n\r\n");
    CHECK(tsvt_scrollback_rows(t) >= 1);
    CHECK(tsvt_first_row(t) == 0);
    CHECK(tsvt_free(t));
    CHECK(tsvt_free(wide));
}

/* --- Events and replies --- */

/* A write that stops for its work takes the rest in the next calls, with nothing to drain in between. */
static void test_write_stops_for_work(void)
{
    enum { COUNT = 4000, LENGTH = COUNT * 3 };
    static uint8_t input[LENGTH];
    for (size_t i = 0; i < LENGTH; i += 3) memcpy(input + i, "\x1b#8", 3);
    tsvt_config config;
    tsvt_config_init(&config);
    config.cols = 300;
    config.rows = 100;
    config.events = false;
    tsvt_terminal t = tsvt_new(&config);
    size_t at = 0, calls = 0;
    while (at < LENGTH && calls < LENGTH) {
        size_t used = tsvt_write(t, input + at, LENGTH - at);
        CHECK(used != 0 && used <= LENGTH - at && used % 3 == 0);
        if (used == 0 || used > LENGTH - at) break;
        at += used;
        calls++;
    }
    CHECK(at == LENGTH);
    CHECK(calls > 2 && calls < COUNT / 10);
    tsvt_free(t);
}

static void test_events(void)
{
    tsvt_terminal t = make(20, 4);
    uint8_t p[256];
    size_t n = 0;

    feed(t, "\x07");
    CHECK(next(t, p, sizeof p, &n) == TSVT_EVENT_BELL && n == 0);
    feed(t, "\x1b]0;hi\x07");
    CHECK(next(t, p, sizeof p, &n) == TSVT_EVENT_TITLE && n == 4 + 2);
    CHECK(get_u32(p) == 2 && memcmp(p + 4, "hi", 2) == 0);
    uint8_t title[8];
    CHECK(tsvt_title(t, title, sizeof title) == 2 && title[0] == 'h' && title[1] == 'i');
    CHECK(tsvt_title(t, title, 1) == 2);
    CHECK(tsvt_title(0, title, 8) == SIZE_MAX);

    feed(t, "\x1b]7;file:///tmp\x07");
    CHECK(next(t, p, sizeof p, &n) == TSVT_EVENT_DIRECTORY && n == 4 + 11);
    CHECK(get_u32(p) == 11 && memcmp(p + 4, "file:///tmp", 11) == 0);
    CHECK(tsvt_working_directory(t, NULL, 0) == 11);

    /* Notification: a text title (empty here) and a text body. */
    feed(t, "\x1b]9;Body text\x07");
    CHECK(expect_event(t, TSVT_EVENT_NOTIFICATION, p, sizeof p) == 4 + 0 + 4 + 9);
    CHECK(get_u32(p) == 0 && get_u32(p + 4) == 9 && memcmp(p + 8, "Body text", 9) == 0);

    /* Progress: state 1 with 50 percent. */
    feed(t, "\x1b]9;4;1;50\x07");
    CHECK(expect_event(t, TSVT_EVENT_PROGRESS, p, sizeof p) == 2);
    CHECK(p[0] == 1 && p[1] == 50);

    /* Shell integration: prompt start at row 0 with no exit code and no texts. */
    feed(t, "\x1b]133;A\x07");
    CHECK(expect_event(t, TSVT_EVENT_PROMPT, p, sizeof p) == 28);
    CHECK(p[0] == TSVT_PROMPT_START && p[1] == 0 && p[2] == 0 && p[3] == 0);
    CHECK(get_u64(p + 8) == 0);

    /* Clipboard text (OSC 52 write): the clipboard letter and the decoded text. */
    feed(t, "\x1b]52;c;aGk=\x07");
    CHECK(expect_event(t, TSVT_EVENT_CLIPBOARD_TEXT, p, sizeof p) == 1 + 4 + 2);
    CHECK(p[0] == 'c' && get_u32(p + 1) == 2 && p[5] == 'h' && p[6] == 'i');

    /* Color: the foreground is slot 0; palette entry 1 is slot 257. */
    feed(t, "\x1b]10;#ff0000\x07");
    CHECK(expect_event(t, TSVT_EVENT_COLOR, p, sizeof p) == 4 && get_u32(p) == TSVT_COLOR_FOREGROUND);
    feed(t, "\x1b]4;1;#00ff00\x07");
    CHECK(expect_event(t, TSVT_EVENT_COLOR, p, sizeof p) == 4 && get_u32(p) == TSVT_COLOR_PALETTE + 1);

    /* Reset (RIS). */
    feed(t, "\x1b" "c");
    CHECK(expect_event(t, TSVT_EVENT_RESET, p, sizeof p) == 0);

    /* Nothing is left, and the kind goes out as zero. */
    uint32_t kind = 99;
    CHECK(tsvt_next_event(t, &kind, p, sizeof p) == 0 && kind == TSVT_EVENT_NONE);
    CHECK(tsvt_next_event(0, &kind, p, sizeof p) == SIZE_MAX);

    /* A payload that does not fit stays queued; the next call with room gets the same event. */
    feed(t, "\x1b]9;0123456789abcdef0123456789\x07");
    uint8_t small[4];
    kind = 0;
    size_t length = tsvt_next_event(t, &kind, small, sizeof small);
    CHECK(kind == TSVT_EVENT_NOTIFICATION && length == 4 + 4 + 26);
    kind = 0;
    CHECK(tsvt_next_event(t, &kind, small, 0) == 4 + 4 + 26 && kind == TSVT_EVENT_NOTIFICATION);
    CHECK(tsvt_next_event(t, &kind, p, sizeof p) == 4 + 4 + 26 && kind == TSVT_EVENT_NOTIFICATION);
    CHECK(get_u32(p + 4) == 26 && memcmp(p + 8, "0123456789abcdef0123456789", 26) == 0);
    CHECK(tsvt_free(t));
}

static void test_replies(void)
{
    tsvt_terminal t = make(20, 4);
    feed(t, "\x1b[c");
    uint8_t r[64];
    size_t n = tsvt_take_replies(t, r, 4);
    CHECK(n == 4 && memcmp(r, "\x1b[?6", 4) == 0);
    size_t rest = tsvt_take_replies(t, r, sizeof r);
    CHECK(rest > 0 && r[rest - 1] == 'c');
    CHECK(tsvt_take_replies(t, r, sizeof r) == 0);
    CHECK(tsvt_take_replies(t, NULL, 0) == 0);
    feed(t, "\x1b[5n");
    CHECK(tsvt_take_replies(t, r, 1) == 1);
    feed(t, "\x1b[5n");
    CHECK(tsvt_take_replies(t, r, 7) == 7 && memcmp(r, "[0n\x1b[0n", 7) == 0);

    const uint16_t features[2] = {1, 6};
    uint16_t many[33] = {0};
    CHECK(tsvt_set_device(t, 62, features, 2, 1, 100, 0));
    CHECK(tsvt_set_device(t, 62, many, 33, 1, 100, 0) == false);
    CHECK(tsvt_set_device(0, 62, features, 2, 1, 100, 0) == false);
    feed(t, "\x1b[c");
    size_t answer = tsvt_take_replies(t, r, sizeof r);
    CHECK(answer == 10 && memcmp(r, "\x1b[?62;1;6c", 10) == 0);
    CHECK(tsvt_free(t));
}

/* --- Clipboard, drag and drop, and the embedder's answers --- */

static void test_clipboard(void)
{
    tsvt_terminal t = make(20, 4);
    uint8_t p[256];

    /* Without the capability, a write is refused with ENOSYS and no event is made. */
    feed(t, "\x1b]5522;type=write;Y2xpcA==\x07");
    CHECK(expect_event(t, TSVT_EVENT_CLIPBOARD_WRITE, p, sizeof p) == SIZE_MAX);
    uint8_t reply[128];
    size_t n = tsvt_take_replies(t, reply, sizeof reply);
    static const char refused[] = "\x1b]5522;type=write:status=ENOSYS";
    CHECK(n > strlen(refused) && memcmp(reply, refused, strlen(refused)) == 0);

    CHECK(tsvt_set_capabilities(t, TSVT_CAN_WRITE_CLIPBOARD));
    CHECK(tsvt_set_capabilities(t, 32) == false);
    feed(t, "\x1b]5522;type=write:id=7\x07");
    feed(t, "\x1b]5522;type=wdata:mime=dGV4dC9wbGFpbg==;aGk=\x07");
    feed(t, "\x1b]5522;type=wdata\x07");
    CHECK(expect_event(t, TSVT_EVENT_CLIPBOARD_WRITE, p, sizeof p) == 4 + 1 + 1 + 1 + 4 + 4 + 4 + 10 + 4 + 2);
    CHECK(get_u32(p) == 1 && p[4] == 0 && get_u32(p + 15) == 10 && memcmp(p + 19, "text/plain", 10) == 0);
    /* An OSC 52 answer does not close an open OSC 5522 write: only tsvt_finish_clipboard_write does. */
    CHECK(tsvt_answer_clipboard(t, 'c', 0, (const uint8_t *)"hi", 2));
    n = tsvt_take_replies(t, reply, sizeof reply);
    CHECK(n == strlen("\x1b]52;c;aGk=\x07") && memcmp(reply, "\x1b]52;c;aGk=\x07", n) == 0);
    CHECK(tsvt_finish_clipboard_write(t, 1, TSVT_CLIPBOARD_DONE, false));
    n = tsvt_take_replies(t, reply, sizeof reply);
    static const char done[] = "\x1b]5522;type=write:status=DONE:id=7\x07";
    CHECK(n == strlen(done) && memcmp(reply, done, n) == 0);
    CHECK(tsvt_finish_clipboard_write(t, 1, TSVT_CLIPBOARD_DONE, false) == false);
    CHECK(tsvt_finish_clipboard_write(t, 1, 9, false) == false);
    CHECK(tsvt_finish_clipboard_write(t, 77, TSVT_CLIPBOARD_DENIED, false) == false);
    CHECK(tsvt_free(t));
}

static void test_color_scheme_and_visibility(void)
{
    tsvt_terminal t = make(20, 4);
    uint8_t r[64];
    feed(t, "\x1b[?2031h");
    CHECK(tsvt_set_color_scheme(t, TSVT_COLOR_SCHEME_DARK));
    CHECK(tsvt_take_replies(t, r, sizeof r) > 0);
    CHECK(tsvt_set_color_scheme(t, 7) == false);
    CHECK(tsvt_set_visible(t, false));
    CHECK(tsvt_set_text(t, TSVT_TEXT_VERSION, (const uint8_t *)"tsvt", 4));
    CHECK(tsvt_set_text(t, 9, (const uint8_t *)"x", 1) == false);
    CHECK(tsvt_set_text(t, TSVT_TEXT_ANSWERBACK, NULL, 1) == false);
    CHECK(tsvt_free(t));
}

static void test_modes_links_and_colors(void)
{
    tsvt_terminal t = make(20, 4);
    CHECK(tsvt_mode(t, 25, false) == true);
    CHECK(tsvt_mode(t, 2004, false) == false);
    CHECK(tsvt_mode(t, 4, true) == false);
    CHECK(tsvt_mode(t, 70000, false) == false);
    feed(t, "\x1b[?2004h");
    CHECK(tsvt_mode(t, 2004, false) == true);

    feed(t, "\x1b]8;;http://x\x07L\x1b]8;;\x07");
    tsvt_cell cell[20];
    CHECK(tsvt_read_row(t, 0, cell, 20) == 20);
    CHECK(cell[0].link != 0);
    uint8_t link[16];
    CHECK(tsvt_link(t, cell[0].link, link, sizeof link) == 8 && memcmp(link, "http://x", 8) == 0);
    CHECK(tsvt_link(t, 0, link, sizeof link) == 0);

    uint32_t rgb = 0;
    CHECK(tsvt_replaced_color(t, TSVT_COLOR_FOREGROUND, &rgb) == false);
    CHECK(tsvt_set_default_color(t, TSVT_COLOR_BACKGROUND, 0x102030));
    CHECK(tsvt_color(t, TSVT_COLOR_BACKGROUND, &rgb) && rgb == 0x102030);
    CHECK(tsvt_set_default_color(t, 5, 0) == false);
    CHECK(tsvt_set_default_color(t, TSVT_COLOR_PALETTE + 3, 0x010203));
    CHECK(tsvt_color(t, TSVT_COLOR_PALETTE + 3, &rgb) && rgb == 0x010203);
    CHECK(tsvt_set_default_color(t, TSVT_COLOR_FOREGROUND, 0x1000000) == false);
    CHECK(tsvt_set_default_color(t, TSVT_COLOR_BACKGROUND, TSVT_NO_COLOR));
    CHECK(tsvt_color(t, TSVT_COLOR_BACKGROUND, &rgb) == false);
    CHECK(tsvt_set_default_color(t, TSVT_COLOR_PALETTE + 3, TSVT_NO_COLOR));
    CHECK(tsvt_color(t, TSVT_COLOR_PALETTE + 3, &rgb) && rgb != 0x010203);
    CHECK(tsvt_set_default_color(t, 5, TSVT_NO_COLOR) == false);
    const uint32_t built_in = rgb;
    CHECK(tsvt_set_palette(t, NULL) == false);
    uint32_t palette[TSVT_PALETTE_SIZE];
    for (size_t i = 0; i < TSVT_PALETTE_SIZE; i++) palette[i] = (uint32_t)i * 0x010101;
    CHECK(tsvt_set_palette(t, palette));
    CHECK(tsvt_color(t, TSVT_COLOR_PALETTE + 255, &rgb) && rgb == 255 * 0x010101);
    palette[3] = TSVT_NO_COLOR;
    CHECK(tsvt_set_palette(t, palette));
    CHECK(tsvt_color(t, TSVT_COLOR_PALETTE + 3, &rgb) && rgb == built_in);
    palette[3] = 0x1000000;
    CHECK(tsvt_set_palette(t, palette) == false);
    CHECK(tsvt_color(t, 4000, &rgb) == false);
    CHECK(tsvt_free(t));

    uint32_t parsed = 0;
    CHECK(tsvt_parse_color((const uint8_t *)"#ff0080", 7, &parsed) && parsed == 0xff0080);
    CHECK(tsvt_parse_color((const uint8_t *)"rgb:ff/00/80", 12, &parsed) && parsed == 0xff0080);
    CHECK(tsvt_parse_color((const uint8_t *)"nope!", 5, &parsed) == false);
    CHECK(tsvt_parse_color(NULL, 3, &parsed) == false);
    memcpy(&parsed, "#fff", 4);
    CHECK(tsvt_parse_color((const uint8_t *)&parsed, 4, &parsed) == false && memcmp(&parsed, "#fff", 4) == 0);
    CHECK(tsvt_parse_color((const uint8_t *)"rgbi:nan/0/0", 12, &parsed) == false);
    CHECK(tsvt_parse_color((const uint8_t *)"rgbi:1e0/0/0", 12, &parsed) == false);
    CHECK(tsvt_parse_color((const uint8_t *)"rgbi:inf/0/0", 12, &parsed) == false);
    CHECK(tsvt_parse_color((const uint8_t *)"rgbi:0x1p0/0/0", 14, &parsed) == false);
    CHECK(tsvt_parse_color((const uint8_t *)"rgbi:1/0/0", 10, &parsed) && parsed == 0xff0000);
}

/* A request for another size ends the write right after its sequence, so that the embedder can
 * resize before the rest of the text, which is laid out for the new size, is written. A program
 * that changes columns with DECCOLM asks for 132 or 80 columns and never changes the size. */
static void test_resize_requests(void)
{
    tsvt_terminal t = make(10, 2);
    const char *joined = "\x1b[8;30;100tafter";
    size_t length = strlen(joined);
    CHECK(tsvt_write(t, (const uint8_t *)joined, length) == 11);
    uint8_t p[64];
    CHECK(expect_event(t, TSVT_EVENT_RESIZE_REQUEST, p, sizeof p) == 16);
    CHECK(get_u64(p) == 100 && get_u64(p + 8) == 30);
    uint32_t cols = 0, rows = 0;
    CHECK(tsvt_size(t, &cols, &rows) && cols == 10 && rows == 2);
    CHECK(tsvt_write(t, (const uint8_t *)"after", 5) == 5);
    CHECK(tsvt_resize(t, 100, 30));
    CHECK(tsvt_size(t, &cols, &rows) && cols == 100 && rows == 30);

    feed(t, "\x1b[?40h");
    CHECK(tsvt_write(t, (const uint8_t *)"\x1b[?3h", 5) == 5);
    CHECK(expect_event(t, TSVT_EVENT_RESIZE_REQUEST, p, sizeof p) == 16);
    CHECK(get_u64(p) == 132 && get_u64(p + 8) == 0);
    CHECK(tsvt_size(t, &cols, &rows) && cols == 100 && rows == 30);
    feed(t, "\x1b[?3l");
    CHECK(expect_event(t, TSVT_EVENT_RESIZE_REQUEST, p, sizeof p) == 16);
    CHECK(get_u64(p) == 80 && get_u64(p + 8) == 0);
    CHECK(tsvt_size(t, &cols, &rows) && cols == 100 && rows == 30);

    feed(t, "\x1b[?3h");
    CHECK(expect_event(t, TSVT_EVENT_RESIZE_REQUEST, p, sizeof p) == 16);
    feed(t, "\x1b" "c");
    CHECK(expect_event(t, TSVT_EVENT_RESIZE_REQUEST, p, sizeof p) == 16);
    CHECK(get_u64(p) == 80 && get_u64(p + 8) == 0);
    CHECK(tsvt_free(t));
}

static void test_points_and_prompts(void)
{
    tsvt_terminal t = make(8, 3);
    feed(t, "abcdefg\r\n\x1b]133;A;cl=line\x07> \x1b]133;B\x07xyz");
    tsvt_point at[2] = {{0, 5}, {1, 4}};
    CHECK(tsvt_resize_with_points(t, 4, 3, NULL, 1) == false);
    CHECK(tsvt_resize_with_points(t, 0, 3, at, 2) == false);
    CHECK(tsvt_resize_with_points(0, 4, 3, at, 2) == false);
    CHECK(at[0].row == 0 && at[0].column == 5);
    CHECK(tsvt_resize_with_points(t, 4, 3, at, 1));
    CHECK(at[0].row == 1 && at[0].column == 1 && at[1].row == 1 && at[1].column == 4);

    uint64_t last = tsvt_first_row(t) + tsvt_scrollback_rows(t) + 3;
    uint64_t prompt = tsvt_prompt_above(t, last);
    CHECK(prompt == 2 && tsvt_prompt_below(t, 0) == prompt && tsvt_prompt_above(t, prompt) == UINT64_MAX);
    CHECK(tsvt_prompt_below(t, prompt) == UINT64_MAX && tsvt_prompt_above(0, last) == UINT64_MAX);
    CHECK(tsvt_free(t));

    t = make(8, 3);
    uint8_t out[16];
    feed(t, "\x1b]133;A;cl=line\x07> \x1b]133;B\x07xyz");
    tsvt_point click = {0, 3};
    CHECK(tsvt_prompt_click_encode(t, &click, NULL, 0) == 6);
    CHECK(tsvt_prompt_click_encode(t, &click, out, sizeof out) == 6 && memcmp(out, "\x1b[D\x1b[D", 6) == 0);
    memset(out, 7, sizeof out);
    CHECK(tsvt_prompt_click_encode(t, &click, out, 5) == 6 && out[0] == 7);
    CHECK(tsvt_prompt_click_encode(t, NULL, out, sizeof out) == SIZE_MAX);
    CHECK(tsvt_prompt_click_encode(0, &click, out, sizeof out) == SIZE_MAX);
    CHECK(tsvt_prompt_click_encode(t, &click, (uint8_t *)&click, sizeof click) == SIZE_MAX);
    CHECK(tsvt_free(t));
}

static void test_resize_and_cell_size(void)
{
    tsvt_terminal t = make(10, 3);
    CHECK(tsvt_resize(t, 0, 3) == false);
    CHECK(tsvt_resize(t, TSVT_MAX_SIDE + 1, 3) == false);
    CHECK(tsvt_resize(t, 5, 2));
    uint32_t cols = 0, rows = 0;
    CHECK(tsvt_size(t, &cols, &rows) && cols == 5 && rows == 2);
    CHECK(tsvt_resizes(t) >= 1);
    CHECK(tsvt_set_cell_size(t, 9, 18));
    CHECK(tsvt_is_alternate(t) == false);
    feed(t, "\x1b[?1049h");
    CHECK(tsvt_is_alternate(t) == true);
    feed(t, "\x1b[?1049l");
    CHECK(tsvt_is_alternate(t) == false);
    CHECK(tsvt_free(t));
}

static void test_compact_scrollback(void)
{
    tsvt_terminal t = make(4, 2);
    for (int i = 0; i < 3000; i++) feed(t, "\xe6\xbc\xa2" "a\r\n");
    uint64_t rows = tsvt_scrollback_rows(t);
    CHECK(tsvt_compact_scrollback(t));
    while (tsvt_compact_scrollback(t)) {}
    CHECK(tsvt_scrollback_rows(t) == rows);
    for (uint64_t y = 0; y < rows; y += 100) {
        tsvt_cell cell[4];
        CHECK(tsvt_read_row(t, y, cell, 4) == 4 && cell[0].codepoint == 0x6f22 && cell[2].codepoint == 'a');
    }
    CHECK(tsvt_free(t));
    CHECK(!tsvt_compact_scrollback(t));
}

static void test_reset_and_clear_scrollback(void)
{
    tsvt_terminal t = make(4, 2);
    feed(t, "abc\r\n\r\n\r\nxyz");
    CHECK(tsvt_scrollback_rows(t) >= 1);
    CHECK(tsvt_clear_scrollback(t));
    CHECK(tsvt_scrollback_rows(t) == 0);
    CHECK(tsvt_reset(t));
    tsvt_cell cell[4];
    CHECK(tsvt_read_row(t, 0, cell, 4) == 4 && cell[0].codepoint == 0);
    uint32_t column = 9, row = 9, flags = 0;
    CHECK(tsvt_cursor(t, &column, &row, &flags) && column == 0 && row == 0);
    CHECK(tsvt_free(t));
}

static void test_unicode(void)
{
    CHECK(tsvt_codepoint_width('a') == 1);
    CHECK(tsvt_codepoint_width(0x4E2D) == 2);
    CHECK(tsvt_codepoint_width(0x0301) == 0);
    CHECK(tsvt_codepoint_width(0x07) == 0 && tsvt_codepoint_width(0x7F) == 0 && tsvt_codepoint_width(0x9F) == 0);
    CHECK(tsvt_codepoint_width(0xA0) == 1 && tsvt_codepoint_width(0xFF) == 1);
    bool surrogates_zero = true;
    for (uint32_t cp = 0xD800; cp <= 0xDFFF; cp++) surrogates_zero = surrogates_zero && tsvt_codepoint_width(cp) == 0;
    CHECK(surrogates_zero);
    CHECK(tsvt_codepoint_width(0x110000) == 1);
    CHECK(tsvt_codepoint_width(0x80000000u) == 1);
    CHECK(tsvt_codepoint_width(0xFFFFFFFFu) == 1);
}

/* A character with a combining mark in the last column, widened by the next character in mode 2027, wraps
 * to the next row. */
static void test_cluster_wrap_at_scrollback_edge(void)
{
    tsvt_config config;
    tsvt_config_init(&config);
    config.cols = 3;
    config.rows = 2;
    config.scrollback_rows = 100;
    tsvt_terminal t = tsvt_new(&config);
    CHECK(t != 0);
    feed(t, "\x1b[?2027h");
    const char *unit = "\r\nabe\xcc\x81\xe1\xae\x82";
    size_t length = strlen(unit);
    for (int i = 0; i < 3000; i++) {
        CHECK(tsvt_write(t, (const uint8_t *)unit, length) == length);
    }
    CHECK(tsvt_scrollback_rows(t) == 100);
    size_t last = tsvt_scrollback_rows(t) + 1;
    tsvt_cell cells[3];
    CHECK(tsvt_read_row(t, last, cells, 3) == 3);
    CHECK(cells[0].codepoint == 'e');
    uint32_t scalars[4] = {0, 0, 0, 0};
    CHECK(tsvt_row_grapheme(t, last, 0, scalars, 4) == 3);
    CHECK(scalars[0] == 'e' && scalars[1] == 0x0301 && scalars[2] == 0x1B82);
    CHECK(tsvt_free(t));
}

/* --- Drawing --- */

static void test_drawing(void)
{
    tsvt_terminal t = make(4, 2);
    CHECK(tsvt_update(t) == TSVT_DAMAGE_ALL);
    CHECK(tsvt_mark_drawn(t));
    CHECK(tsvt_update(t) == TSVT_DAMAGE_NONE);
    feed(t, "x");
    CHECK(tsvt_update(t) == TSVT_DAMAGE_ROWS);
    CHECK(tsvt_row_changed(t, 0) == true);
    CHECK(tsvt_row_changed(t, 1) == false);
    CHECK(tsvt_row_changed(t, 7) == false);
    uint64_t before = tsvt_row_revision(t, 0);
    CHECK(before != UINT64_MAX);
    CHECK(tsvt_mark_drawn(t));
    feed(t, "\x1b[2J");
    CHECK(tsvt_update(t) != TSVT_DAMAGE_NONE);
    CHECK(tsvt_row_revision(t, 0) != before);
    before = tsvt_row_revision(t, 0);
    CHECK(tsvt_set_default_color(t, TSVT_COLOR_BACKGROUND, 0xffffff));
    CHECK(tsvt_update(t) != TSVT_DAMAGE_NONE);
    CHECK(tsvt_row_revision(t, 0) != before);
    CHECK(tsvt_row_revision(t, 9) == UINT64_MAX);
    CHECK(tsvt_free(t));

    tsvt_terminal s = make(10, 2);
    feed(s, "abc");
    CHECK(tsvt_update(s) == TSVT_DAMAGE_ALL);
    CHECK(tsvt_mark_drawn(s));
    CHECK(tsvt_rows_moved(s) == false);
    feed(s, "\r\nx\r\ny");
    CHECK(tsvt_update(s) != TSVT_DAMAGE_NONE);
    CHECK(tsvt_mark_drawn(s));
    feed(s, "\r\nz");
    CHECK(tsvt_update(s) == TSVT_DAMAGE_ALL);
    CHECK(tsvt_rows_moved(s) == true);
    CHECK(tsvt_free(s));
    CHECK(tsvt_rows_moved(s) == false);
}

/* --- Windows --- */

static void test_windows(void)
{
    tsvt_terminal t = make(10, 2);
    uint8_t out[64];
    tsvt_key_event e = {0};
    e.action = TSVT_KEY_PRESS;
    e.key = TSVT_KEY_ENTER;
    e.modifiers = TSVT_MOD_CTRL;
    const char press[] = "\x1b[13;28;10;1;8;1_", release[] = "\x1b[13;28;10;0;8;1_";
    CHECK(tsvt_key_encode_win32(0, &e, NULL, out, sizeof out) == SIZE_MAX && tsvt_key_encode_win32(t, NULL, NULL, out, sizeof out) == SIZE_MAX);
    CHECK(tsvt_key_encode_win32(t, &e, NULL, out, sizeof out) == sizeof press - 1 && memcmp(out, press, sizeof press - 1) == 0);
    e.action = TSVT_KEY_RELEASE;
    CHECK(tsvt_key_encode_win32(t, &e, NULL, out, sizeof out) == sizeof release - 1 && memcmp(out, release, sizeof release - 1) == 0);
    /* The other function does not change. */
    CHECK(tsvt_key_encode(t, &e, out, sizeof out) == 0);

    /* The German "#" key, where a US keyboard has the backslash. */
    e = (tsvt_key_event){.action = TSVT_KEY_PRESS, .key = TSVT_KEY_BACKSLASH, .modifiers = TSVT_MOD_CTRL, .unshifted_codepoint = '#'};
    tsvt_win32_key native = {.virtual_key = 0xBF, .scan_code = 0x2B, .has_character = true, .character = 0x1C};
    const char hash[] = "\x1b[191;43;28;1;8;1_";
    CHECK(tsvt_key_encode_win32(t, &e, &native, out, sizeof out) == sizeof hash - 1 && memcmp(out, hash, sizeof hash - 1) == 0);
    /* An extended key. */
    e = (tsvt_key_event){.action = TSVT_KEY_PRESS, .key = TSVT_KEY_CONTROL_RIGHT};
    native = (tsvt_win32_key){.virtual_key = 0x11, .scan_code = 0x1D, .extended = true, .has_character = true};
    const char ctrl[] = "\x1b[17;29;0;1;260;1_";
    CHECK(tsvt_key_encode_win32(t, &e, &native, out, sizeof out) == sizeof ctrl - 1 && memcmp(out, ctrl, sizeof ctrl - 1) == 0);
    native.virtual_key = 0x100;
    CHECK(tsvt_key_encode_win32(t, &e, &native, out, sizeof out) == SIZE_MAX);
    native.virtual_key = 0;
    native.scan_code = 0xE01D;
    CHECK(tsvt_key_encode_win32(t, &e, &native, out, sizeof out) == SIZE_MAX);
    native.scan_code = 0x1D;
    CHECK(tsvt_key_encode_win32(t, &e, &native, (uint8_t *)&native, sizeof native) == SIZE_MAX);

    CHECK(tsvt_set_resize_pulls_scrollback(0, false) == false && tsvt_set_resize_pulls_scrollback(t, false));
    feed(t, "1\r\n2\r\n3\r\n4");
    CHECK(tsvt_scrollback_rows(t) == 2 && tsvt_resize(t, 10, 4) && tsvt_scrollback_rows(t) == 2);
    CHECK(tsvt_set_resize_pulls_scrollback(t, true));
    feed(t, "\x1b[4;1H");
    CHECK(tsvt_resize(t, 10, 5) && tsvt_scrollback_rows(t) == 1);
    CHECK(tsvt_free(t));
}

/* --- Key, mouse, focus and paste input --- */

static void test_keys(void)
{
    tsvt_terminal t = make(10, 2);
    uint8_t out[32];
    tsvt_key_event e;
    memset(&e, 0, sizeof e);
    e.action = TSVT_KEY_PRESS;
    e.key = TSVT_KEY_ENTER;
    CHECK(tsvt_key_encode(t, &e, out, sizeof out) == 1 && out[0] == '\r');
    CHECK(tsvt_key_encode(t, &e, out, 0) == 1);
    CHECK(tsvt_key_encode(t, NULL, out, sizeof out) == SIZE_MAX);
    e.text = NULL;
    e.text_length = 1;
    CHECK(tsvt_key_encode(t, &e, out, sizeof out) == SIZE_MAX);
    CHECK(tsvt_key_encode_with(NULL, &e, out, sizeof out) == SIZE_MAX);
    tsvt_key_options standalone = {0}, fresh = {0};
    tsvt_key_options_init(&standalone);
    tsvt_terminal plain = make(4, 1);
    CHECK(tsvt_key_options_of(plain, &fresh) && memcmp(&standalone, &fresh, sizeof fresh) == 0);
    CHECK(tsvt_free(plain));
    tsvt_key_event over = {0};
    over.key = TSVT_KEY_A;
    CHECK(tsvt_key_encode_with(NULL, &over, (uint8_t *)&over, sizeof over) == SIZE_MAX);
    e.text_length = 0;
    e.key = 999;
    CHECK(tsvt_key_encode(t, &e, out, sizeof out) == SIZE_MAX);
    e.key = TSVT_KEY_ENTER;
    e.action = 7;
    CHECK(tsvt_key_encode(t, &e, out, sizeof out) == SIZE_MAX);

    feed(t, "\x1b[?1h");
    memset(&e, 0, sizeof e);
    e.action = TSVT_KEY_PRESS;
    e.key = TSVT_KEY_ARROW_UP;
    size_t n = tsvt_key_encode(t, &e, out, sizeof out);
    CHECK(n == 3 && memcmp(out, "\x1bOA", 3) == 0);

    tsvt_key_options o;
    memset(&o, 0, sizeof o);
    CHECK(tsvt_key_options_of(t, &o));
    CHECK(o.size == sizeof o);
    CHECK(o.option_as_alt == 0);
    CHECK(tsvt_key_encode_with(&o, &e, out, sizeof out) == 3);
    o.kitty_flags = 32;
    CHECK(tsvt_key_encode_with(&o, &e, out, sizeof out) == SIZE_MAX);
    o.kitty_flags = 0;
    CHECK(tsvt_set_key_platform(t, 4, true) == false);
    CHECK(tsvt_set_key_platform(t, 2, true));

    /* A key without an identity, with text: flags 8 and 16 report the text as codepoints, and
     * without them the text goes out as it is. */
    memset(&e, 0, sizeof e);
    e.action = TSVT_KEY_PRESS;
    e.key = TSVT_KEY_UNIDENTIFIED;
    e.text = (const uint8_t *)"\xe6\x97\xa5";
    e.text_length = 3;
    o.kitty_flags = 24;
    const char want[] = "\x1b[0;;26085u";
    n = tsvt_key_encode_with(&o, &e, out, sizeof out);
    CHECK(n == sizeof want - 1 && memcmp(out, want, n) == 0);
    o.kitty_flags = 0;
    n = tsvt_key_encode_with(&o, &e, out, sizeof out);
    CHECK(n == 3 && memcmp(out, "\xe6\x97\xa5", 3) == 0);
    CHECK(tsvt_free(t));
}

static void test_mouse_focus_paste(void)
{
    tsvt_terminal t = make(10, 4);
    uint8_t out[64];
    tsvt_surface s;
    memset(&s, 0, sizeof s);
    s.width = 100;
    s.height = 80;
    s.cell_width = 10;
    s.cell_height = 20;
    tsvt_mouse_event m;
    memset(&m, 0, sizeof m);
    m.action = TSVT_MOUSE_PRESS;
    m.button = TSVT_BUTTON_LEFT;
    m.x = 5;
    m.y = 5;
    CHECK(tsvt_mouse_events(t) == TSVT_MOUSE_EVENTS_NONE);
    CHECK(tsvt_mouse_encode(t, &m, &s, out, sizeof out) == 0);

    feed(t, "\x1b[?1000h\x1b[?1006h");
    CHECK(tsvt_mouse_events(t) == TSVT_MOUSE_EVENTS_CLICK);
    size_t n = tsvt_mouse_encode(t, &m, &s, out, sizeof out);
    CHECK(n == 9 && memcmp(out, "\x1b[<0;1;1M", 9) == 0);
    m.action = TSVT_MOUSE_RELEASE;
    n = tsvt_mouse_encode(t, &m, &s, out, sizeof out);
    CHECK(n == 9 && memcmp(out, "\x1b[<0;1;1m", 9) == 0);
    m.action = TSVT_MOUSE_PRESS;
    m.button = 99;
    CHECK(tsvt_mouse_encode(t, &m, &s, out, sizeof out) == SIZE_MAX);
    m.button = TSVT_BUTTON_LEFT;
    s.cell_width = 0;
    CHECK(tsvt_mouse_encode(t, &m, &s, out, sizeof out) == SIZE_MAX);
    CHECK(tsvt_mouse_shape(t) == TSVT_MOUSE_SHAPE_TEXT);
    CHECK(tsvt_mouse_shift_capture(t) == -1);

    CHECK(tsvt_focus_encode(t, true, out, sizeof out) == 0);
    feed(t, "\x1b[?1004h");
    CHECK(tsvt_focus_encode(t, true, out, sizeof out) == 3 && memcmp(out, "\x1b[I", 3) == 0);
    CHECK(tsvt_focus_encode(t, false, out, sizeof out) == 3 && memcmp(out, "\x1b[O", 3) == 0);

    CHECK(tsvt_paste_is_safe((const uint8_t *)"ab", 2));
    CHECK(tsvt_paste_is_safe((const uint8_t *)"a\nb", 3) == false);
    CHECK(tsvt_paste_is_safe((const uint8_t *)"a\rb", 3) == false);
    CHECK(tsvt_paste_is_safe((const uint8_t *)"a\x1b[201~", 7) == false);
    CHECK(tsvt_paste_encode(t, (const uint8_t *)"hi\n", 3, out, sizeof out) == 3);
    CHECK(memcmp(out, "hi\r", 3) == 0);
    feed(t, "\x1b[?2004h");
    n = tsvt_paste_encode(t, (const uint8_t *)"hi", 2, out, sizeof out);
    CHECK(n == 14 && memcmp(out, "\x1b[200~hi\x1b[201~", 14) == 0);
    CHECK(tsvt_free(t));
}

/* --- Text, selections, the gesture and the search --- */

static void test_format(void)
{
    tsvt_terminal t = make(8, 3);
    feed(t, "hello  \r\nworld");
    uint8_t out[128];
    size_t n = tsvt_format(t, NULL, out, sizeof out);
    CHECK(n == 11 && memcmp(out, "hello\nworld", 11) == 0);
    CHECK(tsvt_format(t, NULL, NULL, 0) == 11);

    tsvt_format_options o;
    tsvt_format_options_init(&o);
    CHECK(o.kind == TSVT_FORMAT_PLAIN && o.trim && o.foreground == TSVT_NO_COLOR);
    o.trim = false;
    n = tsvt_format(t, &o, out, sizeof out);
    CHECK(n > 11);
    o.kind = 9;
    CHECK(tsvt_format(t, &o, out, sizeof out) == SIZE_MAX);
    o.kind = TSVT_FORMAT_HTML;
    o.extra = 1u << 20;
    CHECK(tsvt_format(t, &o, out, sizeof out) == SIZE_MAX);
    o.extra = 0;
    n = tsvt_format(t, &o, out, sizeof out);
    CHECK(n > 0 && out[0] == '<');
    CHECK(tsvt_free(t));
}

/* A selection whose end lies beyond the last row is refused, the selection is unchanged, and the
 * handle keeps working. */
static void test_selection_adjust_bounds(void)
{
    tsvt_terminal t = make(12, 2);
    feed(t, "foo bar");
    tsvt_selection base;
    CHECK(tsvt_select_word(t, 0, 0, NULL, 0, &base));
    for (uint32_t step = TSVT_STEP_LEFT; step <= TSVT_STEP_LINE_END; step++) {
        tsvt_selection s = base;
        s.end.row = UINT64_MAX;
        CHECK(tsvt_selection_adjust(t, &s, step) == false);
        CHECK(s.end.row == UINT64_MAX && s.start.row == base.start.row);
        s.end.row = UINT64_MAX - 23;
        CHECK(tsvt_selection_adjust(t, &s, step) == false);
        s = base;
        s.end.column = UINT64_MAX;
        CHECK(tsvt_selection_adjust(t, &s, step) == false);
        s.end.column = 12;
        CHECK(tsvt_selection_adjust(t, &s, step) == false);
    }
    uint32_t cols = 0, rows = 0;
    CHECK(tsvt_size(t, &cols, &rows) && cols == 12 && rows == 2);
    CHECK(tsvt_select_word(t, 0, 0, NULL, 0, &base));
    CHECK(tsvt_selection_adjust(t, &base, TSVT_STEP_DOWN));
    CHECK(tsvt_free(t));
}

static void test_selection(void)
{
    tsvt_terminal t = make(12, 2);
    feed(t, "foo bar");
    test_selection_adjust_bounds();
    tsvt_point at = {0, 5};
    tsvt_selection sel;
    CHECK(tsvt_select_word(t, 0, 5, NULL, 0, &sel));
    CHECK(sel.start.row == 0 && sel.start.column == 4 && sel.end.column == 6);
    CHECK(tsvt_select_word(t, 9, 0, NULL, 0, &sel) == false);
    CHECK(tsvt_select_word(t, 0, 5, NULL, 1, &sel) == false);
    CHECK(tsvt_select_word_between(t, &at, &at, NULL, 1, &sel) == false);
    CHECK(tsvt_select_word_between(t, &at, &at, NULL, 0, &sel));
    CHECK(tsvt_select_line(t, 0, 0, true, &sel));
    CHECK(sel.end.column == 6);
    CHECK(tsvt_select_all(t, &sel));
    CHECK(tsvt_select_output(t, 0, 0, &sel) == false);
    CHECK(tsvt_select_word(t, 0, 0, NULL, 0, NULL) == false);

    CHECK(tsvt_select_word(t, 0, 0, NULL, 0, &sel));
    CHECK(tsvt_selection_adjust(t, &sel, TSVT_STEP_RIGHT));
    CHECK(tsvt_selection_adjust(t, &sel, 99) == false);
    CHECK(tsvt_selection_order(&sel) == TSVT_ORDER_FORWARD);
    uint64_t first = 0, last = 0;
    CHECK(tsvt_selection_columns(t, &sel, 0, &first, &last) && first == 0 && last >= 2);
    CHECK(tsvt_selection_columns(t, &sel, 1, &first, &last) == false);
    CHECK(tsvt_selection_columns(t, NULL, 0, &first, &last) == false);
    CHECK(tsvt_selection_columns(0, &sel, 0, &first, &last) == false);
    CHECK(tsvt_free(t));
}

static void test_gesture(void)
{
    tsvt_terminal t = make(12, 2);
    feed(t, "foo bar");
    tsvt_gesture_options g;
    tsvt_gesture_options_init(&g);
    CHECK(tsvt_gesture_set_options(t, &g) == false);
    g.cell_width = 10;
    g.height = 40;
    CHECK(tsvt_gesture_set_options(t, &g));
    g.granularity[0] = 9;
    CHECK(tsvt_gesture_set_options(t, &g) == false);
    g.granularity[0] = TSVT_SELECT_CELL;
    tsvt_selection sel;
    tsvt_point at = {0, 0};
    CHECK(tsvt_gesture_press(t, 1000, &at, 1.0, 1.0, &sel) == false);
    tsvt_point to = {0, 2};
    CHECK(tsvt_gesture_drag(t, &to, 25.0, 1.0, false, &sel));
    CHECK(tsvt_gesture_release(t, &to));
    CHECK(tsvt_gesture_autoscroll(t) == 0);
    CHECK(tsvt_gesture_reset(t));
    CHECK(tsvt_gesture_drag(t, NULL, 1.0, 1.0, false, &sel) == false);
    CHECK(tsvt_free(t));
    CHECK(tsvt_gesture_autoscroll(0) == INT64_MIN);
    CHECK(tsvt_mouse_shift_capture(0) == -2);
}

static void test_search(void)
{
    tsvt_terminal t = make(12, 2);
    feed(t, "abc abc");
    tsvt_selection m;
    CHECK(tsvt_search_start(t, (const uint8_t *)"ABC", 3));
    CHECK(tsvt_search_update(t));
    CHECK(tsvt_search_count(t) == 2);
    CHECK(tsvt_search_match(t, 0, &m) && m.start.column == 0);
    CHECK(tsvt_search_match(t, 2, &m) == false);
    CHECK(tsvt_search_next(t, &m));
    CHECK(tsvt_search_previous(t, &m));
    CHECK(tsvt_search_stop(t));
    CHECK(tsvt_search_update(t) == false);
    CHECK(tsvt_search_start(t, (const uint8_t *)"", 0));
    CHECK(tsvt_search_update(t));
    CHECK(tsvt_search_count(t) == 0);
    CHECK(tsvt_free(t));
}

/* --- Images --- */

static void test_images_without_graphics(void)
{
    tsvt_terminal t = make(10, 4);
    feed(t, "\x1b_Ga=T,f=24,s=1,v=1,i=1;AAAA\x1b\\");
    CHECK(tsvt_images(t, NULL, 0) == 0);
    CHECK(tsvt_images_tick(t, 0, NULL) == false);
    uint64_t next = 0;
    CHECK(tsvt_images_tick(t, 0, &next) == false && next == UINT64_MAX);
    CHECK(tsvt_placeholder_images(t, 0, NULL, 0) == 0);
    CHECK(tsvt_free(t));
}

static void test_image_files(void)
{
    tsvt_config c;
    tsvt_config_init(&c);
    c.cols = 10;
    c.rows = 4;
    c.graphics_bytes = 1000;
    tsvt_terminal t = tsvt_new(&c);
    char command[] = "\x1b_Ga=t,i=1,t=t,f=24,s=1,v=1,S=3,O=5;L3RtcC9h\x1b\\";
    size_t n = strlen(command);
    uint8_t p[64];
    uint8_t r[64];

    /* Without the capability nobody is asked. */
    feed(t, command);
    CHECK(expect_event(t, TSVT_EVENT_IMAGE_FILE, p, sizeof p) == SIZE_MAX);
    CHECK(tsvt_take_replies(t, r, sizeof r) == strlen("\x1b_Gi=1;EINVAL: unsupported medium\x1b\\"));
    CHECK(tsvt_answer_image_file(t, (const uint8_t *)"abc", 3) == false);

    CHECK(tsvt_set_capabilities(t, TSVT_CAN_READ_IMAGE_FILES));
    CHECK(tsvt_write(t, (const uint8_t *)command, n) == n - 1);
    /* More output waits until the event was read, which needs enough room. */
    uint32_t kind = TSVT_EVENT_NONE;
    CHECK(tsvt_write(t, (const uint8_t *)"\\x", 2) == 0);
    CHECK(tsvt_next_event(t, &kind, p, 26) == 27 && kind == TSVT_EVENT_IMAGE_FILE);
    CHECK(tsvt_write(t, (const uint8_t *)"\\x", 2) == 0);
    CHECK(expect_event(t, TSVT_EVENT_IMAGE_FILE, p, sizeof p) == 27);
    CHECK(p[0] == TSVT_IMAGE_IN_TEMPORARY_FILE && get_u64(p + 1) == 5 && get_u64(p + 9) == 3);
    CHECK(get_u32(p + 17) == 6 && memcmp(p + 21, "/tmp/a", 6) == 0);
    CHECK(tsvt_answer_image_file(t, NULL, 3) == false);
    CHECK(tsvt_answer_image_file(t, (const uint8_t *)"abc", 3));
    CHECK(tsvt_take_replies(t, r, sizeof r) == strlen("\x1b_Gi=1;OK\x1b\\"));
    CHECK(tsvt_image_pixels(t, 1, r, sizeof r) == 3 && memcmp(r, "abc", 3) == 0);
    CHECK(tsvt_answer_image_file(t, NULL, 0) == false && tsvt_answer_image_file(0, NULL, 0) == false);

    /* A null pointer refuses, and so does more output without an answer. */
    const char *failed = "\x1b_Gi=1;EBADF: failed to read image file\x1b\\";
    for (int ignore = 0; ignore < 2; ignore++) {
        feed(t, "\\");
        command[13] = ignore ? 's' : 'f';
        CHECK(tsvt_write(t, (const uint8_t *)command, n) == n - 1);
        CHECK(expect_event(t, TSVT_EVENT_IMAGE_FILE, p, sizeof p) != SIZE_MAX);
        CHECK(p[0] == (ignore ? TSVT_IMAGE_IN_SHARED_MEMORY : TSVT_IMAGE_IN_FILE));
        if (ignore) feed(t, "\\x");
        else CHECK(tsvt_answer_image_file(t, NULL, 0));
        CHECK(tsvt_take_replies(t, r, sizeof r) == strlen(failed) && memcmp(r, failed, strlen(failed)) == 0);
    }
    /* The program can not tell an empty file from a refusal. */
    feed(t, "\\");
    CHECK(tsvt_write(t, (const uint8_t *)command, n) == n - 1);
    CHECK(expect_event(t, TSVT_EVENT_IMAGE_FILE, p, sizeof p) != SIZE_MAX);
    CHECK(tsvt_answer_image_file(t, (const uint8_t *)"", 0));
    CHECK(tsvt_take_replies(t, r, sizeof r) == strlen(failed) && memcmp(r, failed, strlen(failed)) == 0);
    CHECK(tsvt_free(t));
}

static bool replied(tsvt_terminal t, const char *text)
{
    uint8_t r[256];
    size_t n = tsvt_take_replies(t, r, sizeof r);
    return n == strlen(text) && memcmp(r, text, n) == 0;
}

static void test_notifications(void)
{
    tsvt_terminal t = make(10, 2);
    uint8_t p[256];
    feed(t, "\x1b]99;;a\x07\x1b]99;p=?;\x07");
    CHECK(tsvt_take_replies(t, p, sizeof p) == 0);
    CHECK(tsvt_set_notifications(t, 256) == false && tsvt_set_notifications(0, 1) == false);
    CHECK(tsvt_set_notifications(t, TSVT_NOTIFY_SHOW | TSVT_NOTIFY_CLOSE_EVENTS));
    feed(t, "\x1b]99;i=7:p=?;\x07");
    CHECK(replied(t, "\x1b]99;i=7:p=?;p=title,body,close,?:o=always:c=1\x07"));

    feed(t, "\x1b]99;i=7:d=0:a=report:c=1:o=invisible:u=2:w=300:f=Zg==:t=dA==:n=bg==;Hi\x1b\\"
            "\x1b]99;i=7:p=buttons;y\xe2\x80\xa8n\x1b\\");
    static const uint8_t wanted[] = "\x02\x02\x07\x2c\x01\0\0" "\x01\0\0\0" "7" "\x02\0\0\0" "Hi" "\0\0\0\0"
                                    "\x01\0\0\0" "f" "\x06\0\0\0" "system" "\x02\0\0\0" "\x01\0\0\0" "y"
                                    "\x01\0\0\0" "n" "\x01\0\0\0" "\x01\0\0\0" "t" "\x01\0\0\0" "\x01\0\0\0" "n";
    size_t n = expect_event(t, TSVT_EVENT_KITTY_NOTIFICATION, p, sizeof p);
    CHECK(n == sizeof wanted - 1 && memcmp(p, wanted, n) == 0);

    feed(t, "\x1b]99;i=7:p=close;\x1b\\\x1b]99;;a\x1b\\");
    CHECK(expect_event(t, TSVT_EVENT_CLOSE_NOTIFICATION, p, sizeof p) == 5 && p[4] == '7');
    CHECK(expect_event(t, TSVT_EVENT_KITTY_NOTIFICATION, p, sizeof p) != SIZE_MAX && get_u32(p + 3) == UINT32_MAX);

    CHECK(tsvt_notification_activated(t, (const uint8_t *)"7", 1, 2) && replied(t, "\x1b]99;i=7;2\x1b\\"));
    CHECK(tsvt_notification_activated(t, NULL, 0, 0) && replied(t, "\x1b]99;i=0;\x1b\\"));
    CHECK(tsvt_notification_closed(t, (const uint8_t *)"7", 1) && replied(t, "\x1b]99;i=7:p=close;\x1b\\"));
    CHECK(tsvt_notification_closed(t, (const uint8_t *)"\r", 1) && replied(t, ""));
    CHECK(!tsvt_notification_activated(t, NULL, 1, 0) && !tsvt_notification_closed(t, NULL, 1));
    CHECK(!tsvt_notification_activated(0, NULL, 0, 0) && !tsvt_notification_closed(0, NULL, 0));
    CHECK(tsvt_free(t));
}

static void test_unknown_sequences(void)
{
    tsvt_terminal t = make(10, 2);
    uint8_t p[64];
    feed(t, "\x1b]7400;a\x07");
    CHECK(tsvt_set_unknown_sequences(t, 6) && tsvt_set_unknown_sequences(0, 6) == false);
    feed(t, "\x1b]7400;ab\x07\x1b_hello\x1b\\");
    CHECK(expect_event(t, TSVT_EVENT_UNKNOWN_SEQUENCE, p, sizeof p) == 13 && memcmp(p, "\0\1\0\6\0\0\0" "7400;a", 13) == 0);
    CHECK(expect_event(t, TSVT_EVENT_UNKNOWN_SEQUENCE, p, sizeof p) == 12 && memcmp(p, "\1\0\1\5\0\0\0" "hello", 12) == 0);
    CHECK(tsvt_free(t));
}

static void test_images(void)
{
    tsvt_config c;
    tsvt_config_init(&c);
    c.cols = 10;
    c.rows = 4;
    c.graphics_bytes = 1 << 20;
    tsvt_terminal t = tsvt_new(&c);
    CHECK(tsvt_set_cell_size(t, 9, 18));
    feed(t, "\x1b_Ga=T,f=24,s=1,v=1,i=1;AAAA\x1b\\");
    tsvt_image_placement placed[2];
    CHECK(tsvt_images(t, placed, 2) == 1);
    CHECK(placed[0].image_id == 1 && placed[0].by_placeholders == false);
    CHECK(placed[0].source_width == 1 && placed[0].source_height == 1);
    CHECK(placed[0].columns == 1 && placed[0].rows == 1 && placed[0].width == 1 && placed[0].height == 1);
    tsvt_image info;
    CHECK(tsvt_image_info(t, 1, &info));
    CHECK(info.width == 1 && info.height == 1 && info.channels == 3);
    uint8_t pixels[8];
    CHECK(tsvt_image_pixels(t, 1, pixels, sizeof pixels) == 3);
    CHECK(tsvt_image_pixels(t, 1, pixels, 1) == 3);
    CHECK(tsvt_image_pixels(t, 99, pixels, sizeof pixels) == 0);
    CHECK(tsvt_image_info(t, 99, &info) == false);
    CHECK(tsvt_images_revision(t) != 0);
    CHECK(tsvt_images(t, placed, 0) == 1);
    /* A Sixel image, of which a character covers the first of two cells. */
    feed(t, "\x1b[3;2H\x1bPq#1;2;100;0;0#1!18~\x1b\\x");
    CHECK(tsvt_images(t, placed, 2) == 2);
    CHECK(placed[0].z < 0 && placed[0].column == 2 && placed[0].row == 2 && placed[0].columns == 1);
    CHECK(placed[0].source_x == 9 && placed[0].source_width == 9 && placed[0].source_height == 6);
    CHECK(tsvt_image_info(t, placed[0].image_id, &info) && info.channels == 4);
    CHECK(tsvt_free(t));
}

/* --- Snapshots --- */

static void test_snapshot(void)
{
    tsvt_terminal t = make(6, 2);
    feed(t, "snap\x1b[1m");
    size_t need = tsvt_snapshot(t, NULL, 0);
    CHECK(need > 0 && need != SIZE_MAX);
    uint8_t *data = malloc(need);
    CHECK(data != NULL);
    CHECK(tsvt_snapshot(t, data, need) == need);
    tsvt_cell cell[6];
    feed(t, "\r\nXXXX");
    CHECK(tsvt_restore(t, data, need));
    CHECK(tsvt_read_row(t, 0, cell, 6) == 6 && cell[0].codepoint == 's' && cell[3].codepoint == 'p');
    CHECK(tsvt_restore(t, (const uint8_t *)"junk", 4) == false);
    CHECK(tsvt_restore(t, NULL, 3) == false);

    /* "TSVT", the version, then the columns as LEB128: the 6 becomes 10,001. */
    CHECK(data[5] == 6);
    uint8_t *wide = malloc(need + 1);
    CHECK(wide != NULL);
    memcpy(wide, data, 5);
    wide[5] = 0x91;
    wide[6] = 0x4E;
    memcpy(wide + 7, data + 6, need - 6);
    uint32_t cols = 0;
    CHECK(tsvt_restore(t, wide, need + 1) == false);
    CHECK(tsvt_size(t, &cols, NULL) && cols == 6);
    wide[5] = 0x90;
    CHECK(tsvt_restore(t, wide, need + 1));
    CHECK(tsvt_size(t, &cols, NULL) && cols == 10000);
    free(wide);
    free(data);
    CHECK(tsvt_free(t));
}

static void test_snapshot_with_images(void)
{
    tsvt_config c;
    tsvt_config_init(&c);
    c.cols = 10;
    c.rows = 4;
    c.graphics_bytes = 1 << 20;
    tsvt_terminal t = tsvt_new(&c);
    CHECK(tsvt_set_cell_size(t, 9, 18));
    size_t plain = tsvt_snapshot_with_images(t, NULL, 0);
    CHECK(plain == tsvt_snapshot(t, NULL, 0));
    feed(t, "\x1b_Ga=T,i=7,f=24,s=1,v=1;AAAA\x1b\\");
    CHECK(tsvt_images(t, NULL, 0) == 1);
    size_t need = tsvt_snapshot_with_images(t, NULL, 0);
    CHECK(need > tsvt_snapshot(t, NULL, 0) && need != SIZE_MAX);
    uint8_t *data = malloc(need);
    CHECK(data != NULL);
    CHECK(tsvt_snapshot_with_images(t, data, need) == need);
    feed(t, "\x1b_Ga=d,d=A\x1b\\");
    CHECK(tsvt_images(t, NULL, 0) == 0);
    CHECK(tsvt_restore(t, data, need));
    CHECK(tsvt_images(t, NULL, 0) == 1);
    free(data);
    CHECK(tsvt_free(t));
    CHECK(tsvt_snapshot_with_images(t, NULL, 0) == SIZE_MAX);
}

/* --- Event payloads, byte by byte --- */

static void test_event_payloads(void)
{
    tsvt_terminal t = make(20, 4);
    uint8_t p[512];
    size_t n = 0;

    /* A title that is not UTF-8 is ignored: no event, and the title stays. The notification and the
     * directory keep their bytes as they came. An empty title is a zero length. */
    feed(t, "\x1b]0;keep\x07");
    CHECK(expect_event(t, TSVT_EVENT_TITLE, p, sizeof p) == 4 + 4);
    feed(t, "\x1b]0;\xff\xfe\x07");
    CHECK(expect_event(t, TSVT_EVENT_TITLE, p, sizeof p) == SIZE_MAX);
    CHECK(tsvt_title(t, p, sizeof p) == 4 && memcmp(p, "keep", 4) == 0);
    feed(t, "\x1b]9;\xff\xfe\x07");
    CHECK(expect_event(t, TSVT_EVENT_NOTIFICATION, p, sizeof p) == 4 + 4 + 2);
    CHECK(get_u32(p + 4) == 2 && p[8] == 0xff && p[9] == 0xfe);
    feed(t, "\x1b]7;file:///\xff\x07");
    CHECK(expect_event(t, TSVT_EVENT_DIRECTORY, p, sizeof p) == 4 + 9);
    CHECK(get_u32(p) == 9 && p[4 + 8] == 0xff);
    feed(t, "\x1b]0;\x07");
    CHECK(expect_event(t, TSVT_EVENT_TITLE, p, sizeof p) == 4 && get_u32(p) == 0);

    /* Two titles in one write come out one by one, in order. */
    feed(t, "\x1b]0;one\x07\x1b]0;two\x07");
    CHECK(next(t, p, sizeof p, &n) == TSVT_EVENT_TITLE && n == 4 + 3 && memcmp(p + 4, "one", 3) == 0);
    CHECK(next(t, p, sizeof p, &n) == TSVT_EVENT_TITLE && n == 4 + 3 && memcmp(p + 4, "two", 3) == 0);

    /* Clipboard query, only with the read capability: the clipboard letter, then 0 for BEL or 1 for
     * ST. Without it the program gets no answer. */
    feed(t, "\x1b]52;c;?\x07");
    CHECK(expect_event(t, TSVT_EVENT_CLIPBOARD_QUERY, p, sizeof p) == SIZE_MAX);
    CHECK(tsvt_take_replies(t, NULL, 0) == 0);
    CHECK(tsvt_set_capabilities(t, TSVT_CAN_READ_CLIPBOARD));
    feed(t, "\x1b]52;c;?\x07");
    CHECK(expect_event(t, TSVT_EVENT_CLIPBOARD_QUERY, p, sizeof p) == 2 && p[0] == 'c' && p[1] == 0);
    feed(t, "\x1b]52;p;?\x1b\\");
    CHECK(expect_event(t, TSVT_EVENT_CLIPBOARD_QUERY, p, sizeof p) == 2 && p[0] == 'p' && p[1] == 1);
    CHECK(tsvt_set_capabilities(t, 0));

    /* Resize request (XTWINOPS 8: rows first, then columns): two u64 values, columns first. */
    feed(t, "\x1b[8;30;100t");
    CHECK(expect_event(t, TSVT_EVENT_RESIZE_REQUEST, p, sizeof p) == 16);
    CHECK(get_u64(p) == 100 && get_u64(p + 8) == 30);

    /* Command end (OSC 133 D) with an exit code and an application id: the row is absolute. */
    feed(t, "\x1b]133;D;42;aid=x\x07");
    CHECK(expect_event(t, TSVT_EVENT_PROMPT, p, sizeof p) == 16 + 4 + 4 + 1 + 4);
    CHECK(p[0] == TSVT_PROMPT_END && p[1] == 0 && p[2] == 0 && p[3] == 1);
    CHECK(get_u32(p + 4) == 42 && get_u64(p + 8) == 0);
    CHECK(get_u32(p + 16) == 0 && get_u32(p + 20) == 1 && p[24] == 'x' && get_u32(p + 25) == 0);
    feed(t, "\x1b]133;D;1;err=CANCEL\x07");
    CHECK(expect_event(t, TSVT_EVENT_PROMPT, p, sizeof p) == 16 + 4 + 4 + 4 + 6);
    CHECK(get_u32(p + 24) == 6 && memcmp(p + 28, "CANCEL", 6) == 0);

    /* The cursor is at a prompt until the command runs. */
    CHECK(tsvt_cursor_at_prompt(t) == false);
    feed(t, "\r\n\x1b]133;A\x07> \x1b]133;B\x07ls");
    CHECK(expect_event(t, TSVT_EVENT_PROMPT, p, sizeof p) != SIZE_MAX && expect_event(t, TSVT_EVENT_PROMPT, p, sizeof p) != SIZE_MAX);
    CHECK(tsvt_cursor_at_prompt(t));
    feed(t, "\r\n\x1b]133;C\x07");
    CHECK(expect_event(t, TSVT_EVENT_PROMPT, p, sizeof p) != SIZE_MAX);
    CHECK(tsvt_cursor_at_prompt(t) == false && tsvt_cursor_at_prompt(0) == false);

    /* Long texts: a title keeps its first 1024 bytes; a sequence longer than 2048 bytes is ignored. */
    {
        size_t big = 5000;
        uint8_t *osc = malloc(big + 16);
        CHECK(osc != NULL);
        memcpy(osc, "\x1b]0;", 4);
        memset(osc + 4, 'a', big);
        osc[4 + big] = 0x07;
        CHECK(tsvt_write(t, osc, 4 + big + 1) == 4 + big + 1);
        CHECK(expect_event(t, TSVT_EVENT_TITLE, p, sizeof p) == SIZE_MAX);
        {
            uint8_t *title = malloc(1500 + 16);
            CHECK(title != NULL);
            memcpy(title, "\x1b]0;", 4);
            memset(title + 4, 'b', 1500);
            title[4 + 1500] = 0x07;
            CHECK(tsvt_write(t, title, 4 + 1500 + 1) == 4 + 1500 + 1);
            uint8_t wide[2048];
            CHECK(expect_event(t, TSVT_EVENT_TITLE, wide, sizeof wide) == 4 + 1024 && get_u32(wide) == 1024);
            CHECK(tsvt_title(t, NULL, 0) == 1024);
            free(title);
        }
        memcpy(osc, "\x1b]7;", 4);
        CHECK(tsvt_write(t, osc, 4 + big + 1) == 4 + big + 1);
        CHECK(expect_event(t, TSVT_EVENT_DIRECTORY, p, sizeof p) == SIZE_MAX);
        free(osc);
    }

    /* The body after `OSC 7 ;` may hold 2047 bytes; 2048 are ignored whole. A title body has the same limit,
     * and it keeps its first 1024 bytes. */
    {
        uint8_t body[2048 + 8];
        uint8_t wide[4096];
        memcpy(body, "\x1b]7;", 4);
        memset(body + 4, 'd', 2047);
        body[4 + 2047] = 0x07;
        CHECK(tsvt_write(t, body, 4 + 2047 + 1) == 4 + 2047 + 1);
        CHECK(expect_event(t, TSVT_EVENT_DIRECTORY, wide, sizeof wide) == 4 + 2047 && get_u32(wide) == 2047);
        memset(body + 4, 'd', 2048);
        body[4 + 2048] = 0x07;
        CHECK(tsvt_write(t, body, 4 + 2048 + 1) == 4 + 2048 + 1);
        CHECK(expect_event(t, TSVT_EVENT_DIRECTORY, wide, sizeof wide) == SIZE_MAX);
        memcpy(body, "\x1b]0;", 4);
        memset(body + 4, 't', 2047);
        body[4 + 2047] = 0x07;
        CHECK(tsvt_write(t, body, 4 + 2047 + 1) == 4 + 2047 + 1);
        CHECK(expect_event(t, TSVT_EVENT_TITLE, wide, sizeof wide) == 4 + 1024 && get_u32(wide) == 1024);
        memset(body + 4, 't', 2048);
        body[4 + 2048] = 0x07;
        CHECK(tsvt_write(t, body, 4 + 2048 + 1) == 4 + 2048 + 1);
        CHECK(expect_event(t, TSVT_EVENT_TITLE, wide, sizeof wide) == SIZE_MAX);
    }

    /* Drag and drop registration: kind 0 is a registration. */
    CHECK(tsvt_set_capabilities(t, TSVT_CAN_DRAG_AND_DROP));
    feed(t, "\x1b]72;t=a:i=3;text/plain\x1b\\");
    CHECK(expect_event(t, TSVT_EVENT_DRAG_AND_DROP, p, sizeof p) == 1 && p[0] == 0);

    /* Program status needs the capability; with it, all four texts follow the state bytes. */
    feed(t, "\x1b]7501;state=blocked:kind=permission:progress=42:id=tf/plan:app=terraform:title=UGxhbg==:msg=aGk=\x07");
    CHECK(expect_event(t, TSVT_EVENT_PROGRAM_STATUS, p, sizeof p) == SIZE_MAX);
    CHECK(tsvt_set_capabilities(t, TSVT_CAN_PROGRAM_STATUS));
    feed(t, "\x1b]7501;state=blocked:kind=permission:progress=42:id=tf/plan:app=terraform:title=UGxhbg==:msg=aGk=\x07");
    n = expect_event(t, TSVT_EVENT_PROGRAM_STATUS, p, sizeof p);
    CHECK(n == 4 + (4 + 7) + (4 + 9) + (4 + 4) + (4 + 2));
    CHECK(p[0] == 3 && p[1] == 1 && p[2] == 42 && p[3] == 15);
    CHECK(get_u32(p + 4) == 7 && memcmp(p + 8, "tf/plan", 7) == 0);
    CHECK(get_u32(p + 15) == 9 && memcmp(p + 19, "terraform", 9) == 0);
    CHECK(get_u32(p + 28) == 4 && memcmp(p + 32, "Plan", 4) == 0);
    CHECK(get_u32(p + 36) == 2 && memcmp(p + 40, "hi", 2) == 0);

    /* A report with only a state has no texts and no progress. */
    feed(t, "\x1b]7501;state=idle\x07");
    CHECK(expect_event(t, TSVT_EVENT_PROGRAM_STATUS, p, sizeof p) == 4);
    CHECK(p[0] == 0 && p[1] == 0 && p[2] == 0xff && p[3] == 0);

    /* A write event that does not fit stays queued with its request number, so a retry gets it
     * whole. */
    CHECK(tsvt_set_capabilities(t, TSVT_CAN_WRITE_CLIPBOARD));
    feed(t, "\x1b]5522;type=write:id=9\x07");
    feed(t, "\x1b]5522;type=wdata:mime=dGV4dC9wbGFpbg==;aGk=\x07");
    feed(t, "\x1b]5522;type=wdata\x07");
    uint8_t small[8];
    uint32_t kind = 0;
    size_t length = tsvt_next_event(t, &kind, small, sizeof small);
    CHECK(kind == TSVT_EVENT_CLIPBOARD_WRITE && length > sizeof small);
    kind = 0;
    CHECK(tsvt_next_event(t, &kind, small, 0) == length && kind == TSVT_EVENT_CLIPBOARD_WRITE);
    CHECK(tsvt_next_event(t, &kind, p, sizeof p) == length && get_u32(p) == 1);
    CHECK(tsvt_finish_clipboard_write(t, 1, TSVT_CLIPBOARD_DONE, false));

    /* An event that still waits for a larger buffer is no request yet: a reset leaves it, and it can be
     * answered afterwards. */
    feed(t, "\x1b]5522;type=write:id=9\x07");
    feed(t, "\x1b]5522;type=wdata:mime=dGV4dC9wbGFpbg==;aGk=\x07");
    feed(t, "\x1b]5522;type=wdata\x07");
    CHECK(tsvt_next_event(t, &kind, small, 0) == length && kind == TSVT_EVENT_CLIPBOARD_WRITE);
    CHECK(tsvt_reset(t));
    CHECK(tsvt_next_event(t, &kind, p, sizeof p) == length && get_u32(p) == 2);
    CHECK(tsvt_finish_clipboard_write(t, 2, TSVT_CLIPBOARD_DONE, false));

    /* Asking for the size of an event does not open its request, so with 16 open none is ended by it. */
    uint8_t replies[2048];
    while (tsvt_take_replies(t, replies, sizeof replies) != 0) {
    }
    for (int i = 0; i < 17; i++) {
        feed(t, "\x1b]5522;type=write:id=9\x07\x1b]5522;type=wdata\x07");
    }
    for (uint32_t id = 3; id < 19; id++) {
        CHECK(tsvt_next_event(t, &kind, p, sizeof p) != 0 && get_u32(p) == id);
    }
    CHECK(tsvt_next_event(t, &kind, NULL, 0) != 0 && kind == TSVT_EVENT_CLIPBOARD_WRITE);
    CHECK(tsvt_take_replies(t, replies, sizeof replies) == 0);
    CHECK(tsvt_finish_clipboard_write(t, 19, TSVT_CLIPBOARD_DONE, false) == false);
    CHECK(tsvt_finish_clipboard_write(t, 3, TSVT_CLIPBOARD_DONE, false));

    CHECK(tsvt_free(t));
}

/* --- Drag and drop as a program sees it --- */

/* True when `needle` occurs in the first `length` bytes of `haystack`. */
static bool contains(const uint8_t *haystack, size_t length, const char *needle)
{
    size_t n = strlen(needle);
    for (size_t i = 0; i + n <= length; i++) {
        if (memcmp(haystack + i, needle, n) == 0) return true;
    }
    return false;
}

/* Data added for a drag that was left must not reach the next drop. */
static void test_drag_items_cleared(void)
{
    tsvt_terminal t = make(20, 5);
    uint8_t p[64];
    uint8_t r[512];
    tsvt_drag drag = { 4, 2, 40, 20, true, true };
    CHECK(tsvt_set_capabilities(t, TSVT_CAN_DRAG_AND_DROP));
    feed(t, "\x1b]72;t=a:i=3;text/plain\x1b\\");
    CHECK(expect_event(t, TSVT_EVENT_DRAG_AND_DROP, p, sizeof p) == 1);
    CHECK(tsvt_drag_move(t, &drag, (const uint8_t *)"text/plain", 10));
    feed(t, "\x1b]72;t=m:o=1:i=3;text/plain\x1b\\");
    CHECK(expect_event(t, TSVT_EVENT_DRAG_AND_DROP, p, sizeof p) == 1 && p[0] == 1);
    CHECK(tsvt_drag_add(t, (const uint8_t *)"text/plain", 10, (const uint8_t *)"AAAA", 4));
    CHECK(tsvt_drag_leave(t));
    CHECK(tsvt_drag_move(t, &drag, (const uint8_t *)"text/plain", 10));
    CHECK(tsvt_drag_add(t, (const uint8_t *)"text/plain", 10, (const uint8_t *)"BBBB", 4));
    CHECK(tsvt_drag_drop(t, &drag));
    (void)tsvt_take_replies(t, r, sizeof r);
    feed(t, "\x1b]72;t=r:x=1\x1b\\");
    size_t n = tsvt_take_replies(t, r, sizeof r);
    CHECK(contains(r, n, "QkJCQg==") && !contains(r, n, "QUFBQQ=="));
    CHECK(tsvt_free(t));
}

/* Items wait for a drop, so their number is bounded: the next one is refused, and the program is
 * offered every item that was taken. */
static void test_drag_items_bounded(void)
{
    tsvt_terminal t = make(20, 5);
    uint8_t p[64];
    tsvt_drag drag = { 4, 2, 40, 20, true, true };
    CHECK(tsvt_set_capabilities(t, TSVT_CAN_DRAG_AND_DROP));
    feed(t, "\x1b]72;t=a:i=3;text/plain\x1b\\");
    CHECK(expect_event(t, TSVT_EVENT_DRAG_AND_DROP, p, sizeof p) == 1);
    CHECK(tsvt_drag_move(t, &drag, (const uint8_t *)"text/plain", 10));
    char mime[16];
    for (unsigned i = 0; i < TSVT_MAX_DRAG_ITEMS; i++) {
        snprintf(mime, sizeof mime, "text/x%02u", i);
        CHECK(tsvt_drag_add(t, (const uint8_t *)mime, strlen(mime), (const uint8_t *)"x", 1));
    }
    CHECK(tsvt_drag_add(t, (const uint8_t *)"text/plain", 10, (const uint8_t *)"x", 1) == false);
    uint8_t r[1024];
    (void)tsvt_take_replies(t, r, sizeof r);
    CHECK(tsvt_drag_drop(t, &drag));
    size_t n = tsvt_take_replies(t, r, sizeof r);
    CHECK(contains(r, n, "text/x00") && contains(r, n, mime));
    CHECK(tsvt_free(t));
}

static void test_drag_and_drop(void)
{
    tsvt_terminal t = make(20, 5);
    uint8_t p[64];
    uint8_t r[512];
    tsvt_drag drag = { 4, 2, 40, 20, true, true };

    /* A drag is refused until the program registers for drops. */
    CHECK(tsvt_drag_move(t, &drag, (const uint8_t *)"text/plain", 10) == false);
    CHECK(tsvt_drag_accepted(t) == 0);
    CHECK(tsvt_drag_move(t, NULL, (const uint8_t *)"text/plain", 10) == false);
    CHECK(tsvt_drag_move(0, &drag, (const uint8_t *)"text/plain", 10) == false);
    /* Without a registered program, leaving and dropping report that no program takes drops. */
    CHECK(tsvt_drag_leave(t) == false);
    CHECK(tsvt_drag_drop(t, &drag) == false);

    /* An embedder that takes no part leaves every command unanswered. */
    feed(t, "\x1b]72;t=q\x1b\\\x1b]72;t=a:i=3;text/plain\x1b\\");
    CHECK(expect_event(t, TSVT_EVENT_DRAG_AND_DROP, p, sizeof p) == SIZE_MAX);
    CHECK(tsvt_take_replies(t, r, sizeof r) == 0);
    CHECK(tsvt_drag_move(t, &drag, (const uint8_t *)"text/plain", 10) == false);
    CHECK(tsvt_set_capabilities(t, 32) == false);
    CHECK(tsvt_set_capabilities(t, TSVT_CAN_DRAG_AND_DROP));

    feed(t, "\x1b]72;t=a:i=3;text/plain\x1b\\");
    CHECK(expect_event(t, TSVT_EVENT_DRAG_AND_DROP, p, sizeof p) == 1 && p[0] == 0);
    CHECK(tsvt_drag_move(t, &drag, (const uint8_t *)"text/plain", 10));
    size_t n = tsvt_take_replies(t, r, sizeof r);
    static const char offer[] = "\x1b]72;t=m:x=4:y=2:X=40:Y=20:o=3:i=3:m=0;text/plain \x1b\\";
    CHECK(n == strlen(offer) && memcmp(r, offer, strlen(offer)) == 0);

    /* The program accepts with copy: the event is an acceptance and the answer is copy. */
    feed(t, "\x1b]72;t=m:o=1:i=3;text/plain\x1b\\");
    CHECK(expect_event(t, TSVT_EVENT_DRAG_AND_DROP, p, sizeof p) == 1 && p[0] == 1);
    CHECK(tsvt_drag_accepted(t) == 1);

    /* Add the data and drop it. */
    CHECK(tsvt_drag_add(t, (const uint8_t *)"text/plain", 10, (const uint8_t *)"hello", 5));
    CHECK(tsvt_drag_drop(t, &drag));
    CHECK(tsvt_drag_drop(t, NULL) == false);
    CHECK(tsvt_drag_add(0, (const uint8_t *)"text/plain", 10, NULL, 0) == false);

    /* Leaving ends the drag: nothing more is sent for it. */
    CHECK(tsvt_drag_leave(t));
    CHECK(expect_event(t, TSVT_EVENT_DRAG_AND_DROP, p, sizeof p) == SIZE_MAX);
    /* Another drag ends a drop that the program did not finish. */
    CHECK(tsvt_drag_move(t, &drag, (const uint8_t *)"text/plain", 10));
    CHECK(expect_event(t, TSVT_EVENT_DRAG_AND_DROP, p, sizeof p) == 1 && p[0] == 2);
    CHECK(tsvt_drag_leave(0) == false);
    CHECK(tsvt_drag_accepted(0) == 0);
    CHECK(tsvt_free(t));
    test_drag_items_cleared();
    test_drag_items_bounded();
}

/* --- Clipboard read: request, data and answer --- */

static void test_clipboard_read(void)
{
    tsvt_terminal t = make(20, 4);
    uint8_t p[256];
    uint8_t r[512];

    /* A read is refused without the capability, with EPERM... */
    feed(t, "\x1b]5522;type=read:id=4;Lg==\x07");
    CHECK(expect_event(t, TSVT_EVENT_CLIPBOARD_READ, p, sizeof p) == SIZE_MAX);
    size_t n = tsvt_take_replies(t, r, sizeof r);
    CHECK(n > 0 && strstr((const char *)r, "status=EPERM:id=4") != NULL);

    CHECK(tsvt_set_capabilities(t, TSVT_CAN_READ_CLIPBOARD));
    feed(t, "\x1b]5522;type=read:id=7;dGV4dC9wbGFpbiAu\x07");
    CHECK(expect_event(t, TSVT_EVENT_CLIPBOARD_READ, p, sizeof p) != SIZE_MAX && get_u32(p) == 1);
    CHECK(tsvt_add_clipboard_data(t, 1, (const uint8_t *)"text/plain", 10, (const uint8_t *)"hi", 2));
    CHECK(tsvt_finish_clipboard_read(t, 1, TSVT_CLIPBOARD_DONE, false));
    CHECK(tsvt_finish_clipboard_read(t, 1, TSVT_CLIPBOARD_DONE, false) == false);
    CHECK(tsvt_finish_clipboard_read(t, 99, TSVT_CLIPBOARD_DENIED, false) == false);
    n = tsvt_take_replies(t, r, sizeof r);
    CHECK(n > strlen("\x1b]5522;type=read:status=OK") && memcmp(r, "\x1b]5522;type=read:status=OK", strlen("\x1b]5522;type=read:status=OK")) == 0);

    /* A denied read says so and carries no data. */
    feed(t, "\x1b]5522;type=read:id=8;dGV4dC9wbGFpbiAu\x07");
    CHECK(expect_event(t, TSVT_EVENT_CLIPBOARD_READ, p, sizeof p) != SIZE_MAX);
    CHECK(tsvt_finish_clipboard_read(t, 2, TSVT_CLIPBOARD_DENIED, false));
    n = tsvt_take_replies(t, r, sizeof r);
    CHECK(n > 0 && strstr((const char *)r, "EPERM") != NULL);
    CHECK(tsvt_free(t));
}

/* --- Clipboard query answer --- */

static void test_clipboard_query_answer(void)
{
    tsvt_terminal t = make(20, 4);
    uint8_t r[256];
    CHECK(tsvt_set_capabilities(t, TSVT_CAN_READ_CLIPBOARD));
    feed(t, "\x1b]52;c;?\x07");
    CHECK(tsvt_answer_clipboard(t, 'c', 0, (const uint8_t *)"hi", 2));
    size_t n = tsvt_take_replies(t, r, sizeof r);
    CHECK(n == strlen("\x1b]52;c;aGk=\x07") && memcmp(r, "\x1b]52;c;aGk=\x07", n) == 0);
    feed(t, "\x1b]52;c;?\x1b\\");
    CHECK(tsvt_answer_clipboard(t, 'c', 1, NULL, 0));
    n = tsvt_take_replies(t, r, sizeof r);
    CHECK(n == strlen("\x1b]52;c;\x1b\\") && memcmp(r, "\x1b]52;c;\x1b\\", n) == 0);
    CHECK(tsvt_answer_clipboard(0, 'c', 0, NULL, 0) == false);
    CHECK(tsvt_answer_clipboard(t, 255, 0, (const uint8_t *)"hi", 2) == false);
    CHECK(tsvt_answer_clipboard(t, ';', 0, (const uint8_t *)"hi", 2) == false);
    CHECK(tsvt_answer_clipboard(t, 0x1b, 0, (const uint8_t *)"hi", 2) == false);
    CHECK(tsvt_take_replies(t, r, sizeof r) == 0);
    CHECK(tsvt_free(t));
}

/* --- Gesture: the cases of the engine's gesture tests, through the C interface --- */

static tsvt_gesture_options gesture_options(void)
{
    tsvt_gesture_options o;
    tsvt_gesture_options_init(&o);
    o.cell_width = 10;
    o.padding_left = 0;
    o.height = 100.0;
    return o;
}

/* A terminal with the gesture options of a 10 pixel cell and a 100 pixel grid. */
static tsvt_terminal make_gesture(uint64_t cols, uint64_t rows, const char *text)
{
    tsvt_terminal t = make(cols, rows);
    tsvt_gesture_options o = gesture_options();
    CHECK(tsvt_gesture_set_options(t, &o));
    feed(t, text);
    return t;
}

static tsvt_point at(uint64_t row, uint64_t column)
{
    tsvt_point p = { row, column };
    return p;
}

static void test_gesture_cases(void)
{
    tsvt_selection sel;
    tsvt_gesture_options o;

    /* A single click selects nothing until the pointer moves. */
    tsvt_terminal t = make_gesture(10, 2, "abcdef");
    tsvt_point p = at(0, 1);
    CHECK(tsvt_gesture_press(t, 0, &p, 12.0, 5.0, &sel) == false);
    p = at(0, 4);
    CHECK(tsvt_gesture_drag(t, &p, 45.0, 5.0, false, &sel));
    CHECK(sel.start.row == 0 && sel.start.column == 1 && sel.end.column == 3);

    /* A drag that stays in the press cell selects nothing. */
    CHECK(tsvt_free(t));
    t = make_gesture(10, 2, "abcdef");
    p = at(0, 1);
    CHECK(tsvt_gesture_press(t, 0, &p, 12.0, 5.0, &sel) == false);
    p = at(0, 1);
    CHECK(tsvt_gesture_drag(t, &p, 13.0, 5.0, false, &sel) == false);
    CHECK(tsvt_free(t));

    /* A double click and a drag select whole words. */
    t = make_gesture(20, 2, "foo bar baz");
    p = at(0, 1);
    CHECK(tsvt_gesture_press(t, 0, &p, 12.0, 5.0, &sel) == false);
    CHECK(tsvt_gesture_press(t, 100, &p, 12.0, 5.0, &sel));
    CHECK(sel.start.column == 0 && sel.end.column == 2);
    p = at(0, 9);
    CHECK(tsvt_gesture_drag(t, &p, 95.0, 5.0, false, &sel));
    CHECK(sel.start.column == 0 && sel.end.column == 10);
    CHECK(tsvt_free(t));

    /* A triple click selects the line, and a drag in both directions extends it by lines. */
    t = make_gesture(10, 3, "ab\r\ncd\r\nef");
    p = at(1, 0);
    CHECK(tsvt_gesture_press(t, 0, &p, 2.0, 5.0, &sel) == false);
    CHECK(tsvt_gesture_press(t, 100, &p, 2.0, 5.0, &sel));
    CHECK(sel.start.row == 1 && sel.start.column == 0 && sel.end.row == 1 && sel.end.column == 1);
    CHECK(tsvt_gesture_press(t, 200, &p, 2.0, 5.0, &sel));
    p = at(2, 1);
    CHECK(tsvt_gesture_drag(t, &p, 15.0, 5.0, false, &sel));
    CHECK(sel.start.row == 1 && sel.start.column == 0 && sel.end.row == 2 && sel.end.column == 9);
    p = at(0, 0);
    CHECK(tsvt_gesture_drag(t, &p, 2.0, 5.0, false, &sel));
    CHECK(sel.start.row == 0 && sel.start.column == 0 && sel.end.row == 1 && sel.end.column == 9);
    CHECK(tsvt_free(t));

    /* A click after the repeat interval, or farther than the distance limit, starts a new sequence. */
    t = make_gesture(10, 2, "foo bar");
    p = at(0, 1);
    CHECK(tsvt_gesture_press(t, 0, &p, 12.0, 5.0, &sel) == false);
    CHECK(tsvt_gesture_press(t, 500000001, &p, 12.0, 5.0, &sel) == false);
    CHECK(tsvt_gesture_press(t, 500000002 + 100, &p, 30.0, 5.0, &sel) == false);
    /* A click before the previous one does not repeat. */
    CHECK(tsvt_gesture_press(t, 50, &p, 12.0, 5.0, &sel) == false);
    CHECK(tsvt_free(t));

    /* A release on the press cell is a click, on another cell or off the grid a drag. */
    t = make_gesture(10, 2, "abcdef");
    p = at(0, 1);
    CHECK(tsvt_gesture_press(t, 0, &p, 12.0, 5.0, &sel) == false);
    CHECK(tsvt_gesture_release(t, &p) == false);
    CHECK(tsvt_free(t));
    t = make_gesture(10, 2, "abcdef");
    p = at(0, 1);
    CHECK(tsvt_gesture_press(t, 0, &p, 12.0, 5.0, &sel) == false);
    p = at(0, 3);
    CHECK(tsvt_gesture_release(t, &p));
    CHECK(tsvt_free(t));
    t = make_gesture(10, 2, "abcdef");
    p = at(0, 1);
    CHECK(tsvt_gesture_press(t, 0, &p, 12.0, 5.0, &sel) == false);
    CHECK(tsvt_gesture_release(t, NULL));
    CHECK(tsvt_free(t));

    /* A rectangle drag selects a block. */
    t = make_gesture(10, 3, "abcdef\r\nghijkl");
    p = at(0, 1);
    CHECK(tsvt_gesture_press(t, 0, &p, 12.0, 5.0, &sel) == false);
    p = at(1, 3);
    CHECK(tsvt_gesture_drag(t, &p, 35.0, 15.0, true, &sel));
    CHECK(sel.rectangle && sel.start.row == 0 && sel.start.column == 1 && sel.end.row == 1 && sel.end.column == 2);
    CHECK(tsvt_free(t));

    /* Below the grid the autoscroll asks for one row down, above it one row up; a release stops it. */
    t = make_gesture(10, 2, "abcdef");
    p = at(0, 1);
    CHECK(tsvt_gesture_press(t, 0, &p, 12.0, 5.0, &sel) == false);
    p = at(0, 1);
    CHECK(tsvt_gesture_drag(t, &p, 12.0, 150.0, false, &sel) == false);
    CHECK(tsvt_gesture_autoscroll(t) == 1);
    p = at(0, 1);
    CHECK(tsvt_gesture_drag(t, &p, 12.0, 0.5, false, &sel) == false);
    CHECK(tsvt_gesture_autoscroll(t) == -1);
    CHECK(tsvt_gesture_release(t, NULL) == true);
    CHECK(tsvt_gesture_autoscroll(t) == 0);
    CHECK(tsvt_free(t));

    /* A drag after a scroll: the anchor row has left the scrollback, so the drag ends. */
    tsvt_config c;
    tsvt_config_init(&c);
    c.cols = 10;
    c.rows = 2;
    c.scrollback_rows = 1;
    t = tsvt_new(&c);
    feed(t, "a\r\nb\r\nc\r\nd\r\ne");
    o = gesture_options();
    CHECK(tsvt_gesture_set_options(t, &o));
    p = at(0, 1);
    CHECK(tsvt_gesture_press(t, 0, &p, 12.0, 5.0, &sel) == false);
    p = at(3, 1);
    CHECK(tsvt_gesture_drag(t, &p, 45.0, 150.0, false, &sel) == false);
    CHECK(tsvt_gesture_autoscroll(t) == 0);
    CHECK(tsvt_free(t));

    /* A resize between press and drag ends the drag. */
    t = make_gesture(10, 2, "abcdef");
    p = at(0, 0);
    CHECK(tsvt_gesture_press(t, 0, &p, 1.0, 5.0, &sel) == false);
    p = at(0, 3);
    CHECK(tsvt_gesture_drag(t, &p, 39.0, 15.0, false, &sel));
    CHECK(tsvt_resize(t, 9, 2));
    CHECK(tsvt_gesture_drag(t, &p, 39.0, 15.0, false, &sel) == false);
    CHECK(tsvt_free(t));

    /* Options: a zero cell width is refused, and a granularity out of range too. */
    t = make(10, 2);
    o = gesture_options();
    o.cell_width = 0;
    CHECK(tsvt_gesture_set_options(t, &o) == false);
    o = gesture_options();
    o.granularity[0] = 7;
    CHECK(tsvt_gesture_set_options(t, &o) == false);
    CHECK(tsvt_gesture_reset(t));
    CHECK(tsvt_free(t));
}

/* --- Search --- */

static void test_search_cycle(void)
{
    tsvt_terminal t = make(20, 2);
    tsvt_selection m[4];
    feed(t, "abc abc abc");
    CHECK(tsvt_search_start(t, (const uint8_t *)"ABC", 3));
    CHECK(tsvt_search_update(t));
    CHECK(tsvt_search_count(t) == 3);
    CHECK(tsvt_search_match(t, 0, &m[0]) && m[0].start.column == 0 && m[0].end.column == 2);
    CHECK(tsvt_search_match(t, 2, &m[0]) && m[0].start.column == 8 && m[0].end.column == 10);
    CHECK(tsvt_search_match(t, 3, &m[0]) == false);

    /* Next and previous walk the matches and wrap around. */
    CHECK(tsvt_search_next(t, &m[0]));
    CHECK(tsvt_search_next(t, &m[1]));
    CHECK(tsvt_search_next(t, &m[2]));
    CHECK(tsvt_search_next(t, &m[3]));
    CHECK(m[3].start.column == m[0].start.column && m[3].start.column != m[1].start.column);
    CHECK(m[3].start.column == m[0].start.column);
    CHECK(m[0].start.column != m[1].start.column && m[1].start.column != m[2].start.column);
    CHECK(m[0].start.column != m[2].start.column);
    CHECK(tsvt_search_previous(t, &m[3]) && m[3].start.column != m[0].start.column);
    CHECK(tsvt_search_stop(t));
    CHECK(tsvt_search_count(t) == 0);
    CHECK(tsvt_search_next(t, &m[0]) == false);

    CHECK(tsvt_search_start(t, (const uint8_t *)"", 0));
    CHECK(tsvt_search_update(t));
    CHECK(tsvt_search_count(t) == 0);
    CHECK(tsvt_search_start(0, (const uint8_t *)"a", 1) == false);
    CHECK(tsvt_free(t));
}

/* --- Mouse shape, visibility and capabilities --- */

static void test_search_step(void)
{
    tsvt_config config;
    tsvt_config_init(&config);
    config.cols = 10;
    config.rows = 2;
    config.scrollback_rows = 50;
    tsvt_terminal t = tsvt_new(&config);
    CHECK(t != 0);
    for (int i = 0; i < 40; i++) {
        char line[32];
        snprintf(line, sizeof line, "abc%02d\r\n", i);
        feed(t, line);
    }
    CHECK(tsvt_search_start(t, (const uint8_t *)"abc", 3));
    CHECK(tsvt_search_update(t));
    CHECK(tsvt_search_step(t, 8));
    CHECK(tsvt_search_count(t) == 9);
    for (int i = 0; i < 100 && tsvt_search_step(t, 8); i++) {}
    CHECK(tsvt_search_step(t, 8) == false);
    CHECK(tsvt_search_count(t) == 40);
    CHECK(tsvt_search_step(0, 8) == false);
    CHECK(tsvt_free(t));
}

static void test_shape_and_visibility(void)
{
    tsvt_terminal t = make(20, 4);
    /* A fresh terminal shows the text pointer until the program asks for another shape. */
    CHECK(tsvt_mouse_shape(t) == TSVT_MOUSE_SHAPE_TEXT);
    feed(t, "\x1b]22;pointer\x07");
    CHECK(tsvt_mouse_shape(t) == TSVT_MOUSE_SHAPE_POINTER);
    feed(t, "\x1b]22;no-such-shape\x07");
    CHECK(tsvt_mouse_shape(t) == TSVT_MOUSE_SHAPE_POINTER);
    CHECK(tsvt_mouse_shape(0) == TSVT_MOUSE_SHAPE_DEFAULT);
    CHECK(tsvt_set_visible(t, true));
    CHECK(tsvt_set_visible(t, false));
    CHECK(tsvt_set_visible(0, false) == false);
    CHECK(tsvt_set_color_scheme(0, TSVT_COLOR_SCHEME_DARK) == false);
    CHECK(tsvt_set_capabilities(0, 0) == false);
    CHECK(tsvt_set_capabilities(t, 0));
    CHECK(tsvt_free(t));
}

/* --- Multiple cursors (Kitty protocol) --- */

static void test_extra_cursors(void)
{
    tsvt_terminal t = make(10, 4);
    tsvt_extra_cursor cursors[4];
    /* Block cursor at one-based row 2, column 3, set by the group 1:2:2:3. */
    feed(t, "\x1b[>1:2:2:3 q");
    CHECK(tsvt_extra_cursors(t, cursors, 4) == 1);
    CHECK(cursors[0].column == 2 && cursors[0].row == 1 && cursors[0].shape == 0);
    CHECK(tsvt_extra_cursors(t, cursors, 0) == 1);
    CHECK(tsvt_extra_cursors(t, cursors, SIZE_MAX / 3 + 1) == SIZE_MAX);
    CHECK(tsvt_extra_cursors(0, cursors, 4) == SIZE_MAX);
    CHECK(tsvt_reset(t));
    CHECK(tsvt_extra_cursors(t, NULL, 0) == 0);
    CHECK(tsvt_free(t));
}

static void test_extra_cursor_colors(void)
{
    tsvt_terminal t = make(8, 4);
    tsvt_extra_cursor_color text;
    tsvt_extra_cursor_color cursor;
    CHECK(tsvt_extra_cursor_colors(t, &text, &cursor));
    CHECK(text.kind == TSVT_EXTRA_COLOR_UNSET && cursor.kind == TSVT_EXTRA_COLOR_UNSET);
    feed(t, "\x1b[>2;2:3:5 q\x1b[>30;2:1:2:3 q\x1b[>40;5:7 q");
    CHECK(tsvt_extra_cursor_colors(t, &text, &cursor));
    CHECK(text.kind == TSVT_EXTRA_COLOR_RGB && text.value == 0x010203);
    CHECK(cursor.kind == TSVT_EXTRA_COLOR_INDEXED && cursor.value == 7);
    feed(t, "\x1b[>30;1 q");
    CHECK(tsvt_extra_cursor_colors(t, &text, NULL));
    CHECK(text.kind == TSVT_EXTRA_COLOR_REVERSE && text.value == 0);
    CHECK(tsvt_extra_cursor_colors(t, NULL, NULL));
    CHECK(tsvt_extra_cursor_colors(0, &text, &cursor) == false);
    CHECK(tsvt_free(t));
}

/* --- Images: animation and placeholders --- */

static void test_animation_and_placeholders(void)
{
    tsvt_config c;
    tsvt_config_init(&c);
    c.cols = 10;
    c.rows = 4;
    c.graphics_bytes = 1 << 20;
    tsvt_terminal t = tsvt_new(&c);
    CHECK(tsvt_set_cell_size(t, 9, 18));
    feed(t, "\x1b_Ga=t,i=1,f=32,s=1,v=1;AQIDBA==\x1b\\");
    feed(t, "\x1b_Ga=f,i=1,f=32,s=1,v=1;AQIDBA==\x1b\\");
    feed(t, "\x1b_Ga=p,i=1,c=1,r=1\x1b\\");
    feed(t, "\x1b_Ga=a,i=1,s=3\x1b\\");
    uint64_t revision = tsvt_images_revision(t);
    uint64_t next = 0;
    (void)tsvt_images_tick(t, 0, &next);
    CHECK(next != UINT64_MAX);
    CHECK(tsvt_images_tick(t, 1000, &next));
    CHECK(tsvt_images_revision(t) != revision);
    CHECK(tsvt_images_tick(0, 0, &next) == false && next == UINT64_MAX);
    CHECK(tsvt_image_pixels(t, 1, NULL, 0) == 4);

    /* A virtual placement is drawn by placeholder cells of its image id. */
    feed(t, "\x1b_Ga=T,U=1,i=42,f=24,s=1,v=1,c=2,r=1;AAAA\x1b\\");
    feed(t, "\x1b[1;1H\x1b[38;5;42m\xf4\x8e\xbb\xae\xcc\x85\xcc\x85\xf4\x8e\xbb\xae\xcc\x85\xcc\x8d");
    tsvt_image_placement ph[4];
    CHECK(tsvt_images(t, ph, 4) == 2);
    CHECK(ph[0].image_id == 42 && ph[0].by_placeholders && ph[0].columns == 2 && ph[0].width == 0);
    CHECK(tsvt_placeholder_images(t, 0, ph, 4) == 1);
    /* The square image stands in the middle of two cells of 9x18 pixels. */
    CHECK(ph[0].image_id == 42 && ph[0].column == 0 && ph[0].columns == 2 && !ph[0].by_placeholders);
    CHECK(ph[0].x_offset == 0 && ph[0].y_offset == 0 && ph[0].width == 18 && ph[0].height == 18);
    CHECK(tsvt_placeholder_images(t, 0, ph, 0) == 1);
    CHECK(tsvt_placeholder_images(t, 99, ph, 4) == 0);
    CHECK(tsvt_placeholder_images(0, 0, ph, 4) == SIZE_MAX);
    CHECK(tsvt_free(t));
}

/* --- Rows and cells out of range --- */

static void test_out_of_range(void)
{
    tsvt_terminal t = make(10, 2);
    feed(t, "abc");
    tsvt_cell cells[10];
    uint32_t scalars[4];
    uint32_t flags = 0;
    CHECK(tsvt_read_row(t, 2, cells, 10) == SIZE_MAX);
    CHECK(tsvt_row_flags(t, 2, &flags) == false);
    CHECK(tsvt_row_grapheme(t, 2, 0, scalars, 4) == SIZE_MAX);
    CHECK(tsvt_row_grapheme(t, 0, 10, scalars, 4) == SIZE_MAX);
    CHECK(tsvt_row_grapheme(t, 0, 99, scalars, 4) == SIZE_MAX);
    CHECK(tsvt_row_grapheme(t, 0, 0, scalars, 4) == 1 && scalars[0] == 'a');
    CHECK(tsvt_row_revision(t, 2) == UINT64_MAX);
    CHECK(tsvt_row_changed(t, 2) == false);
    CHECK(tsvt_placeholder_images(t, 99, NULL, 0) == 0);
    /* The handle stays usable after every refusal. */
    CHECK(tsvt_read_row(t, 0, cells, 10) == 10 && cells[0].codepoint == 'a');
    CHECK(tsvt_free(t));
}

/* --- Threads --- */

typedef struct {
    tsvt_terminal shared;
    unsigned index;
    unsigned accepted;
    unsigned refused;
    int created_ok;
} worker;

static void *churn(void *arg)
{
    worker *w = arg;
    tsvt_config c;
    tsvt_config_init(&c);
    c.cols = 40;
    c.rows = 4;
    c.events = false;
    w->created_ok = 1;
    for (int i = 0; i < 200; i++) {
        tsvt_terminal t = tsvt_new(&c);
        if (t == 0) { w->created_ok = 0; break; }
        if (tsvt_write(t, (const uint8_t *)"thread text\r\n", 13) != 13) w->created_ok = 0;
        if (!tsvt_free(t)) w->created_ok = 0;
    }
    return NULL;
}

static void *share(void *arg)
{
    worker *w = arg;
    for (int i = 0; i < 300; i++) {
        size_t n = tsvt_write(w->shared, (const uint8_t *)"x", 1);
        if (n == 1) w->accepted++;
        else w->refused++;
        uint32_t cols = 0, rows = 0;
        (void)tsvt_size(w->shared, &cols, &rows);
        uint32_t column = 0, row = 0, flags = 0;
        (void)tsvt_cursor(w->shared, &column, &row, &flags);
        (void)tsvt_update(w->shared);
        (void)tsvt_mark_drawn(w->shared);
    }
    return NULL;
}

static void test_threads(void)
{
    enum { CHURN = 6, SHARE = 4 };
    pthread_t threads[CHURN + SHARE];
    worker work[CHURN + SHARE];
    tsvt_config c;
    tsvt_config_init(&c);
    c.cols = 2000;
    c.rows = 1;
    c.events = false;
    tsvt_terminal shared = tsvt_new(&c);
    CHECK(shared != 0);
    for (unsigned i = 0; i < CHURN + SHARE; i++) {
        memset(&work[i], 0, sizeof work[i]);
        work[i].index = i;
        work[i].shared = shared;
    }
    for (unsigned i = 0; i < CHURN; i++) CHECK(pthread_create(&threads[i], NULL, churn, &work[i]) == 0);
    for (unsigned i = CHURN; i < CHURN + SHARE; i++) CHECK(pthread_create(&threads[i], NULL, share, &work[i]) == 0);
    for (unsigned i = 0; i < CHURN + SHARE; i++) pthread_join(threads[i], NULL);

    for (unsigned i = 0; i < CHURN; i++) CHECK(work[i].created_ok);
    unsigned accepted = 0;
    for (unsigned i = CHURN; i < CHURN + SHARE; i++) accepted += work[i].accepted;
    /* Every accepted byte is in the row, and the handle is still live after the contention. */
    tsvt_cell cells[2000];
    CHECK(tsvt_read_row(shared, 0, cells, 2000) == 2000);
    unsigned found = 0;
    for (unsigned i = 0; i < 2000; i++) if (cells[i].codepoint == 'x') found++;
    CHECK(found == accepted);
    uint32_t cols = 0, rows = 0;
    CHECK(tsvt_size(shared, &cols, &rows) && cols == 2000);
    CHECK(tsvt_free(shared));
}

/* An output buffer that overlaps the input gets the failure value, not a trap. */
static void test_overlapping_buffers(void)
{
    tsvt_terminal t = make(20, 4);
    uint8_t buf[64];
    memcpy(buf, "hi\n", 3);
    CHECK(tsvt_paste_encode(t, buf, 3, buf, sizeof buf) == SIZE_MAX);
    CHECK(tsvt_paste_encode(t, buf, 3, buf, SIZE_MAX) == SIZE_MAX);
    CHECK(tsvt_paste_encode(t, buf, 3, buf + 1, sizeof buf - 1) == SIZE_MAX);
    CHECK(tsvt_paste_encode(t, buf, 3, buf + 3, sizeof buf - 3) == 3);
    CHECK(tsvt_paste_encode(0, buf, 3, buf, sizeof buf) == SIZE_MAX);
    tsvt_key_event k;
    memset(&k, 0, sizeof k);
    k.action = TSVT_KEY_PRESS;
    k.key = TSVT_KEY_A;
    k.text = buf;
    k.text_length = 1;
    memcpy(buf, "a", 1);
    CHECK(tsvt_key_encode(t, &k, buf, sizeof buf) == SIZE_MAX);
    CHECK(tsvt_key_encode_with(NULL, &k, buf, sizeof buf) == SIZE_MAX);
    CHECK(tsvt_key_encode(t, &k, buf + 1, sizeof buf - 1) == 1 && buf[1] == 'a');
    CHECK(tsvt_free(t));
}

/* A terminal that was never given gesture options uses the defaults of tsvt_gesture_options_init,
 * so a double click selects the word and stops at the blank after it. */
static void test_default_gesture_words(void)
{
    tsvt_terminal t = make(20, 4);
    feed(t, "hello world");
    tsvt_point p = { 0, 1 };
    tsvt_selection s;
    memset(&s, 0, sizeof s);
    CHECK(tsvt_gesture_press(t, 1000000, &p, 10, 10, &s) == false);
    CHECK(tsvt_gesture_release(t, &p) == false);
    CHECK(tsvt_gesture_press(t, 2000000, &p, 10, 10, &s));
    CHECK(s.start.row == 0 && s.start.column == 0 && s.end.row == 0 && s.end.column == 4);
    CHECK(tsvt_gesture_release(t, &p) == false);
    CHECK(tsvt_free(t));
}

/* tsvt_free while other threads write to the handle: a free that finds the handle busy returns false
 * and leaves the terminal alive, so a retry after the writers are done succeeds. */
static void *writer(void *arg)
{
    tsvt_terminal t = *(tsvt_terminal *)arg;
    static uint8_t block[65536];
    memset(block, 'w', sizeof block);
    for (int i = 0; i < 40; i++) (void)tsvt_write(t, block, sizeof block);
    return NULL;
}

static void test_free_under_contention(void)
{
    tsvt_terminal t = make(80, 24);
    CHECK(t != 0);
    pthread_t threads[4];
    for (unsigned i = 0; i < 4; i++) CHECK(pthread_create(&threads[i], NULL, writer, &t) == 0);
    bool freed = false;
    for (long i = 0; i < 2000000 && !freed; i++) freed = tsvt_free(t);
    for (unsigned i = 0; i < 4; i++) pthread_join(threads[i], NULL);
    CHECK(freed || tsvt_free(t));
    CHECK(tsvt_free(t) == false);
}

int main(void)
{
    test_version_and_config();
    test_handles();
    test_write_and_rows();
    test_write_stops_for_work();
    test_events();
    test_replies();
    test_clipboard();
    test_color_scheme_and_visibility();
    test_modes_links_and_colors();
    test_points_and_prompts();
    test_resize_and_cell_size();
    test_resize_requests();
    test_reset_and_clear_scrollback();
    test_compact_scrollback();
    test_unicode();
    test_cluster_wrap_at_scrollback_edge();
    test_drawing();
    test_keys();
    test_mouse_focus_paste();
    test_format();
    test_selection();
    test_gesture();
    test_search();
    test_images_without_graphics();
    test_image_files();
    test_notifications();
    test_unknown_sequences();
    test_windows();
    test_images();
    test_snapshot();
    test_snapshot_with_images();
    test_event_payloads();
    test_drag_and_drop();
    test_clipboard_read();
    test_clipboard_query_answer();
    test_gesture_cases();
    test_search_cycle();
    test_search_step();
    test_shape_and_visibility();
    test_extra_cursors();
    test_extra_cursor_colors();
    test_animation_and_placeholders();
    test_threads();
    test_free_under_contention();
    test_default_gesture_words();
    test_overlapping_buffers();
    test_out_of_range();
    printf("tsvt_test: %lu checks, %lu failures\n", checks, failures);
    return failures == 0 ? 0 : 1;
}
