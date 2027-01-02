/*
 * Runs the same input through TermSplit VT and libghostty-vt, both through their C libraries, and
 * compares the terminals they end with: the text, width, colors, attributes, link, protection and
 * semantic mark of every cell, the marks of every row, the scrollback, the cursor, the modes, the
 * colors, the title, the working directory and the replies.
 *
 *   compare PLAN...
 *   compare --seeds FUZZ FROM COUNT STEPS
 *   compare --dense FROM COUNT
 *   compare --examples DIFFERENCES.md
 *
 * The first form reads plan files of the fuzzer. The second one asks the fuzzer binary FUZZ for COUNT
 * plans of up to STEPS steps, from seed FROM on, each in a process of its own. Only the steps write,
 * resize, reset and clear take part. Sequences for which blood/DIFFERENCES.md explains a difference
 * are taken out of the input first; see `documented`. A difference that the same file explains by the
 * state of the terminal is named with SHOW_KNOWN=1 and the plan goes on without its cause; see `known`.
 *
 * The third form makes its own plans: edits, movements and short text on a screen of a few cells, where
 * they meet each other far more often. The fourth one runs every example in blood/DIFFERENCES.md as it is,
 * and fails for each one that does not differ.
 *
 * A plan that differs is shortened while it still differs in the same field, and printed in the form
 * of the examples in blood/DIFFERENCES.md. Exit 0 when all plans agree, 3 when one differs, 2 for an
 * error.
 */
#define _GNU_SOURCE
#include "tsvt.h"

#include <ghostty/vt.h>
#include <inttypes.h>
#include <ctype.h>
#include <errno.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

enum { CELL_WIDTH = 8, CELL_HEIGHT = 16, SECONDS = 90, SHORTEN_SECONDS = 30, PIECE = 1 << 20 };

/* One call: a piece of input that is not worth splitting, or a resize. */
typedef struct {
    char kind;
    uint8_t *bytes;
    size_t length;
    unsigned cols, rows;
} Item;

typedef struct {
    unsigned cols, rows, scrollback;
    Item *items;
    size_t capacity;
    size_t count;
    /* Runs the input as it is, with the sequences that are `documented`. */
    bool whole;
} Plan;

typedef struct {
    uint8_t *bytes;
    size_t length, capacity;
} Bytes;

/* The first difference: `field` names what differs, `text` says how. */
typedef struct {
    char field[32];
    char text[512];
} Difference;

static void *need(void *p)
{
    if (!p) { fprintf(stderr, "out of memory\n"); exit(2); }
    return p;
}

static void put(Bytes *b, const void *bytes, size_t n)
{
    if (b->length + n > b->capacity) {
        b->capacity = (b->length + n) * 2 + 64;
        b->bytes = need(realloc(b->bytes, b->capacity));
    }
    if (n) memcpy(b->bytes + b->length, bytes, n);
    b->length += n;
}

/* --- Input --- */

/* Whether a byte inside an escape or control sequence leaves it unfinished: a control that runs at once,
 * or a byte that no state knows. The bytes 0x80 to 0x9f end it, as ESC, CAN and SUB do. */
static bool goes_on(uint8_t c)
{
    return (c < 0x20 && c != 0x18 && c != 0x1a && c != 0x1b) || c == 0x7f || c >= 0xa0;
}

/* Length of the first piece of `s`: a whole sequence, string, character or control. A string runs to
 * the byte that ends it. */
static size_t piece(const uint8_t *s, size_t n)
{
    size_t i = 1;
    uint8_t kind = s[0];
    if (kind >= 0xc0) {
        while (i < n && i < 4 && (s[i] & 0xc0) == 0x80) i++;
        return i;
    }
    if (kind == 0x1b) {
        bool intermediate = false;
        for (; i < n && ((s[i] >= 0x20 && s[i] < 0x30) || goes_on(s[i])); i++) intermediate |= s[i] >= 0x20 && s[i] < 0x30;
        if (i == n || s[i] < 0x20 || s[i] > 0x7e) return i;
        kind = s[i++];
        if (intermediate || kind < 0x40 || kind > 0x5f) return i;
        kind += 0x40;
    }
    if (kind == 0x9b) {
        while (i < n && ((s[i] >= 0x20 && s[i] < 0x40) || goes_on(s[i]))) i++;
        return i < n && s[i] >= 0x40 && s[i] < 0x7f ? i + 1 : i;
    }
    if (kind == 0x90 || kind == 0x98 || (kind >= 0x9d && kind <= 0x9f)) {
        for (; i < n && !(s[i] == 0x07 && kind == 0x9d) && s[i] != 0x18 && s[i] != 0x1a && s[i] != 0x1b && s[i] != 0x9c; i++)
            if (kind == 0x90 && s[i] >= 0x80 && s[i] < 0xa0) return i;
        if (i < n && s[i] == 0x1b && i + 1 < n && s[i + 1] == '\\') return i + 2;
        return i < n && s[i] != 0x1b ? i + 1 : i;
    }
    return i;
}

/* Copies the piece without the bytes that run or are lost on the way, so that only the sequence is left. */
static size_t sequence_of(const uint8_t *s, size_t n, uint8_t out[PIECE])
{
    size_t k = 0;
    for (size_t i = 0; i < n && k < PIECE; i++)
        if (i == 0 || !goes_on(s[i])) out[k++] = s[i];
    return k;
}

/* Whether the piece is the CSI sequence `CSI MARKER ... INTERMEDIATE FINAL`, with one of `finals`. Its
 * parameters go to `params`. An empty marker or intermediate stands for none. */
static bool is_csi(const uint8_t *s, size_t n, const char *marker, const char *intermediate, const char *finals, char params[PIECE])
{
    size_t from = s[0] == 0x9b ? 1 : 2, to, end = n - 1, k = 0;
    if (n <= from || (from == 2 && (s[0] != 0x1b || s[1] != '['))) return false;
    if (s[end] < 0x40 || s[end] > 0x7e || !strchr(finals, s[end])) return false;
    for (to = from; to < end && s[to] >= 0x30; to++) {}
    if (end - to != strlen(intermediate) || memcmp(s + to, intermediate, end - to)) return false;
    bool marked = from < to && s[from] >= '<';
    if (marked != (*marker != 0) || (marked && s[from] != (uint8_t)*marker)) return false;
    for (from += marked; from < to && k < PIECE - 1; from++) params[k++] = (char)s[from];
    params[k] = 0;
    return true;
}

static bool is_string(const uint8_t *s, size_t n, char kind, const char *start)
{
    size_t from = s[0] == (uint8_t)(kind + 0x40) ? 1 : 2, length = strlen(start);
    if (from == 2 && (n < 2 || s[0] != 0x1b || s[1] != (uint8_t)kind)) return false;
    return n >= from + length && !memcmp(s + from, start, length);
}

/* Whether blood/DIFFERENCES.md explains a difference that this piece makes. */
static bool documented(const uint8_t *s, size_t n)
{
    static char params[PIECE];
    static uint8_t clean[PIECE];
    n = sequence_of(s, n, clean);
    s = clean;
    /* Strings that Ghostty runs, and images. */
    if (is_string(s, n, 'X', "") || is_string(s, n, '^', "") || is_string(s, n, '_', "")) return true;
    /* A message that begins with the number of ConEmu's command for a prompt. */
    if (is_string(s, n, ']', "9;12") && !is_string(s, n, ']', "9;12;")) return true;
    /* DECRQSS for what Ghostty doesn't know. */
    if (is_string(s, n, 'P', "") && memmem(s, n, "$q", 2))
        for (const char *const *ask = (const char *const[]){"$qt", "$q\"p", "$q\"q", "$q$}", "$q$~", "$q*x", "$q*|", NULL}; *ask; ask++)
            if (memmem(s, n, *ask, strlen(*ask))) return true;
    /* Rectangles, rows of the window and multiple cursors. */
    if (is_csi(s, n, "", "$", "rtvxz{}|", params) || is_csi(s, n, "", "*", "x|", params) || is_csi(s, n, ">", " ", "q", params)) return true;
    /* All modes at once, and the title stack. */
    if (is_csi(s, n, "?", "", "rs", params) && !*params) return true;
    if (is_csi(s, n, "", "", "t", params)) return true;
    /* SGR: bold and faint alone, a parameter left out at the end, and colons. */
    if (is_csi(s, n, "", "", "m", params))
        return strstr(params, "221") || strstr(params, "222") || strchr(params, ':') || (*params && params[strlen(params) - 1] == ';');
    return false;
}

static void add(Plan *p, Item item)
{
    if (p->count == p->capacity) {
        p->capacity = p->capacity * 2 + 64;
        p->items = need(realloc(p->items, p->capacity * sizeof *p->items));
    }
    p->items[p->count++] = item;
}

static void add_input(Plan *p, const Bytes *b)
{
    for (size_t at = 0; at < b->length;) {
        size_t n = piece(b->bytes + at, b->length - at);
        Item item = {.kind = 'w', .bytes = need(malloc(n)), .length = n};
        memcpy(item.bytes, b->bytes + at, n);
        add(p, item);
        at += n;
    }
}

static int digit(int c) { return c <= '9' ? c - '0' : (c | 0x20) - 'a' + 10; }

/* Whether tsvt_new and tsvt_resize take the size. */
static bool size_taken(unsigned cols, unsigned rows)
{
    return cols != 0 && rows != 0 && cols <= TSVT_MAX_SIDE && rows <= TSVT_MAX_SIDE && (uint64_t)cols * rows <= 4194304;
}

/* Reads the text form of a plan. Writes that follow each other are one input. */
static bool read_plan(FILE *f, Plan *p)
{
    char *line = NULL;
    size_t capacity = 0;
    Bytes input = {0};
    memset(p, 0, sizeof *p);
    if (getline(&line, &capacity, f) < 0 || sscanf(line, "setup %u %u %u", &p->cols, &p->rows, &p->scrollback) != 3) return false;
    while (getline(&line, &capacity, f) >= 0) {
        Item item = {0};
        if (!strncmp(line, "write ", 6)) {
            for (const char *h = line + 6; h[0] > ' ' && h[1] > ' '; h += 2) {
                uint8_t byte = (uint8_t)(digit(h[0]) << 4 | digit(h[1]));
                put(&input, &byte, 1);
            }
            continue;
        }
        if (!strncmp(line, "reset", 5)) { put(&input, "\x1b\\\x1b" "c", 4); continue; }
        if (!strncmp(line, "clear", 5)) { put(&input, "\x1b\\\x1b[3J", 6); continue; }
        if (sscanf(line, "resize %u %u", &item.cols, &item.rows) != 2) continue;
        if (!size_taken(item.cols, item.rows)) continue;
        item.kind = 'r';
        add_input(p, &input);
        input.length = 0;
        add(p, item);
    }
    add_input(p, &input);
    free(input.bytes);
    free(line);
    return true;
}

/* A plan of edits on a small screen, where they meet each other more often than in the plans of the fuzzer. */
static uint32_t pick(uint64_t *state, uint32_t n)
{
    *state = *state * 6364136223846793005u + 1442695040888963407u;
    return (uint32_t)((*state >> 33) % n);
}

static void dense_plan(unsigned long seed, Plan *p)
{
    static const char *const texts[] = {"a", "b", "cd", "efg", "hijkl", " ", "  ", "\xe7\x95\x8c", "\xe7\x95\x8c", "e\xcc\x81", "\xe2\x9d\xa4\xef\xb8\x8f", "\xc3\xa4"};
    /* `%u` is a number from 0 to 7, often left out by the terminal because it is zero. */
    static const char *const edits[] = {"\x1b[%uP", "\x1b[%u@", "\x1b[%uX", "\x1b[%uL", "\x1b[%uM", "\x1b[%uS", "\x1b[%uT", "\x1b[%ub", "\x1b[K", "\x1b[1K",
        "\x1b[2K", "\x1b[J", "\x1b[1J", "\x1b[2J", "\x1b[3J", "\x1b[?K", "\x1b[?1K", "\x1b[?J", "\x1b[%u'}", "\x1b[%u'~", "\x1b" "6", "\x1b" "9", "\x1b#8"};
    static const char *const moves[] = {"\x1b[%uA", "\x1b[%uB", "\x1b[%uC", "\x1b[%uD", "\x1b[%uG", "\x1b[%ud", "\x1b[%uE", "\x1b[%uF", "\x1b[%uI", "\x1b[%uZ",
        "\x1b[H", "\r", "\n", "\r\n", "\b", "\t", "\x1bM", "\x1b" "D", "\x1b" "E", "\x1b" "7", "\x1b" "8", "\x1b[%u;%uH", "\x1b[%u;%uH"};
    static const char *const states[] = {"\x1b[4%um", "\x1b[3%um", "\x1b[1m", "\x1b[m", "\x1b[m", "\x1b[1\"q", "\x1b[0\"q", "\x1b[4h", "\x1b[4l", "\x1b[?7l", "\x1b[?7h", "\x1b[?6h",
        "\x1b[?6l", "\x1b[%u;%ur", "\x1b[r", "\x1b[?69h", "\x1b[?69l", "\x1b[%u;%us", "\x1b[?1049h", "\x1b[?1049l", "\x1b[?2027h", "\x1b[?2027l", "\x1bH",
        "\x1b[%ug", "\x1b]8;;a\x1b\\", "\x1b]8;;\x1b\\", "\x1b[20h", "\x1b[20l", "\x1b(0", "\x1b(B", "\x1b[!p"};
    uint64_t state = seed * 0x9e3779b97f4a7c15u;
    Bytes input = {0};
    memset(p, 0, sizeof *p);
    p->cols = 1 + pick(&state, 12);
    p->rows = 1 + pick(&state, 6);
    p->scrollback = pick(&state, 3) * 50;
    for (unsigned i = 0; i < 60; i++) {
        char text[64];
        unsigned a = pick(&state, 8), b = pick(&state, 8);
        const char *format;
        switch (pick(&state, 16)) {
        case 0: case 1: case 2: case 3: case 4: case 5: format = texts[pick(&state, sizeof texts / sizeof *texts)]; break;
        case 6: case 7: case 8: case 9: format = edits[pick(&state, sizeof edits / sizeof *edits)]; break;
        case 10: case 11: case 12: case 13: format = moves[pick(&state, sizeof moves / sizeof *moves)]; break;
        case 14: format = states[pick(&state, sizeof states / sizeof *states)]; break;
        default:
            if (a) continue;
            add_input(p, &input);
            input.length = 0;
            add(p, (Item){.kind = 'r', .cols = 1 + pick(&state, 12), .rows = 1 + pick(&state, 6)});
            continue;
        }
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wformat-nonliteral"
        int n = snprintf(text, sizeof text, format, a, b);
#pragma clang diagnostic pop
        put(&input, text, (size_t)n);
    }
    add_input(p, &input);
    free(input.bytes);
}

/* --- The two engines --- */

typedef struct {
    GhosttyTerminal terminal;
    GhosttyRenderState render;
    Bytes replies;
} Ghostty;

static void ghostty_reply(GhosttyTerminal t, void *data, const uint8_t *bytes, size_t n)
{
    (void)t;
    put(&((Ghostty *)data)->replies, bytes, n);
}

static bool ghostty_scheme(GhosttyTerminal t, void *data, GhosttyColorScheme *out)
{
    (void)t;
    (void)data;
    *out = GHOSTTY_COLOR_SCHEME_DARK;
    return true;
}

static bool ghostty_device(GhosttyTerminal t, void *data, GhosttyDeviceAttributes *out)
{
    (void)t;
    (void)data;
    memset(out, 0, sizeof *out);
    out->primary.conformance_level = 62;
    out->primary.features[0] = 22;
    out->primary.num_features = 1;
    out->secondary.device_type = 1;
    return true;
}

static bool ghostty_size(GhosttyTerminal t, void *data, GhosttySizeReportSize *out)
{
    (void)data;
    ghostty_terminal_get(t, GHOSTTY_TERMINAL_DATA_ROWS, &out->rows);
    ghostty_terminal_get(t, GHOSTTY_TERMINAL_DATA_COLS, &out->columns);
    out->cell_width = CELL_WIDTH;
    out->cell_height = CELL_HEIGHT;
    return true;
}

static GhosttyString ghostty_enquiry(GhosttyTerminal t, void *data)
{
    (void)t;
    (void)data;
    return (GhosttyString){(const uint8_t *)"ENQ!", 4};
}

static GhosttyString ghostty_version_text(GhosttyTerminal t, void *data)
{
    (void)t;
    (void)data;
    return (GhosttyString){(const uint8_t *)"vt 1", 4};
}

static void must(GhosttyResult r, const char *what)
{
    if (r != GHOSTTY_SUCCESS) { fprintf(stderr, "libghostty-vt: %s failed (%d)\n", what, (int)r); exit(2); }
}

static void ghostty_open(Ghostty *g, const Plan *p)
{
    size_t rows = p->scrollback ? SIZE_MAX : 0;
    GhosttyString name = {(const uint8_t *)"xterm-ghostty", 13};
    memset(g, 0, sizeof *g);
    must(ghostty_terminal_new(NULL, &g->terminal, (uint16_t)p->cols, (uint16_t)p->rows), "new");
    must(ghostty_render_state_new(NULL, &g->render), "render state");
    ghostty_terminal_set(g->terminal, GHOSTTY_TERMINAL_OPT_USERDATA, g);
    ghostty_terminal_set(g->terminal, GHOSTTY_TERMINAL_OPT_WRITE_PTY, (void *)ghostty_reply);
    ghostty_terminal_set(g->terminal, GHOSTTY_TERMINAL_OPT_COLOR_SCHEME, (void *)ghostty_scheme);
    ghostty_terminal_set(g->terminal, GHOSTTY_TERMINAL_OPT_DEVICE_ATTRIBUTES, (void *)ghostty_device);
    ghostty_terminal_set(g->terminal, GHOSTTY_TERMINAL_OPT_SIZE, (void *)ghostty_size);
    ghostty_terminal_set(g->terminal, GHOSTTY_TERMINAL_OPT_ENQUIRY, (void *)ghostty_enquiry);
    ghostty_terminal_set(g->terminal, GHOSTTY_TERMINAL_OPT_XTVERSION, (void *)ghostty_version_text);
    ghostty_terminal_set(g->terminal, GHOSTTY_TERMINAL_OPT_TERMINFO_NAME, &name);
    ghostty_terminal_set(g->terminal, GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_BYTES, &rows);
    ghostty_terminal_set(g->terminal, GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_LINES, &rows);
    must(ghostty_terminal_resize(g->terminal, (uint16_t)p->cols, (uint16_t)p->rows, CELL_WIDTH, CELL_HEIGHT), "resize");
}

static tsvt_terminal tsvt_open(const Plan *p)
{
    tsvt_config c;
    tsvt_config_init(&c);
    c.cols = p->cols;
    c.rows = p->rows;
    c.scrollback_rows = p->scrollback ? TSVT_MAX_SCROLLBACK : 0;
    c.events = false;
    /* Images are not compared. Without them there is no Sixel, and so no trace of it in the replies, either. */
    c.graphics_bytes = p->whole ? 1 << 20 : 0;
    tsvt_terminal t = tsvt_new(&c);
    if (!t) { fprintf(stderr, "tsvt_new failed\n"); exit(2); }
    tsvt_set_cell_size(t, CELL_WIDTH, CELL_HEIGHT);
    tsvt_set_text(t, TSVT_TEXT_ANSWERBACK, (const uint8_t *)"ENQ!", 4);
    tsvt_set_text(t, TSVT_TEXT_VERSION, (const uint8_t *)"vt 1", 4);
    tsvt_set_text(t, TSVT_TEXT_TERMINAL_NAME, (const uint8_t *)"xterm-ghostty", 13);
    tsvt_set_color_scheme(t, TSVT_COLOR_SCHEME_DARK);
    return t;
}

static void tsvt_replies(tsvt_terminal t, Bytes *out)
{
    uint8_t buffer[4096];
    size_t n;
    while ((n = tsvt_take_replies(t, buffer, sizeof buffer)) != 0) put(out, buffer, n);
}

/* Puts a CAN, which ends any sequence and does nothing else, in place of every piece that is `documented`. */
static void leave_out(Bytes *input)
{
    size_t to = 0;
    for (size_t at = 0, n; at < input->length; at += n) {
        n = piece(input->bytes + at, input->length - at);
        if (documented(input->bytes + at, n)) { input->bytes[to++] = 0x18; continue; }
        memmove(input->bytes + to, input->bytes + at, n);
        to += n;
    }
    input->length = to;
}

static void tsvt_feed(tsvt_terminal t, const Bytes *input, Bytes *replies)
{
    for (size_t at = 0; at < input->length;) {
        size_t used = tsvt_write(t, input->bytes + at, input->length - at);
        if (used == 0 || used > input->length - at) { fprintf(stderr, "tsvt_write took %zu bytes\n", used); exit(2); }
        at += used;
        tsvt_replies(t, replies);
    }
}

/* --- Comparison --- */

static bool differs(Difference *d, const char *field, const char *format, ...)
{
    va_list args;
    snprintf(d->field, sizeof d->field, "%s", field);
    va_start(args, format);
    vsnprintf(d->text, sizeof d->text, format, args);
    va_end(args);
    return true;
}

static uint32_t rgb(GhosttyColorRgb c) { return (uint32_t)c.r << 16 | (uint32_t)c.g << 8 | c.b; }

/* A color of a style as the C library of TermSplit VT shows it, or `none`. */
static uint32_t color_of(GhosttyStyleColor c, const GhosttyColorRgb *palette, uint32_t none)
{
    if (c.tag == GHOSTTY_STYLE_COLOR_PALETTE) return rgb(palette[c.value.palette]);
    if (c.tag == GHOSTTY_STYLE_COLOR_RGB) return rgb(c.value.rgb);
    return none;
}

static GhosttyGridRef grid_ref(GhosttyTerminal t, size_t row, unsigned column)
{
    GhosttyGridRef ref;
    GhosttyPoint point;
    memset(&point, 0, sizeof point);
    point.tag = GHOSTTY_POINT_TAG_SCREEN;
    point.value.coordinate.x = (uint16_t)column;
    point.value.coordinate.y = (uint32_t)row;
    must(ghostty_terminal_grid_ref(t, point, &ref), "grid ref");
    return ref;
}

static bool cell_differs(tsvt_terminal t, size_t row, unsigned x, const tsvt_cell *ours, const GhosttyGridRef *ref,
                         const GhosttyColorRgb *palette, bool look, Difference *d)
{
    GhosttyCell cell;
    GhosttyCellContentTag tag = GHOSTTY_CELL_CONTENT_CODEPOINT;
    GhosttyCellWide wide = GHOSTTY_CELL_WIDE_NARROW;
    GhosttyCellSemanticContent semantic = GHOSTTY_CELL_SEMANTIC_OUTPUT;
    GhosttyStyle style;
    uint32_t theirs[256] = {0}, mine[256] = {0};
    size_t n = 0, m;
    bool protected = false, link = false;

    must(ghostty_grid_ref_cell(ref, &cell), "cell");
    must(ghostty_grid_ref_style(ref, &style), "style");
    ghostty_cell_get(cell, GHOSTTY_CELL_DATA_CONTENT_TAG, &tag);
    ghostty_cell_get(cell, GHOSTTY_CELL_DATA_WIDE, &wide);
    ghostty_cell_get(cell, GHOSTTY_CELL_DATA_PROTECTED, &protected);
    ghostty_cell_get(cell, GHOSTTY_CELL_DATA_SEMANTIC_CONTENT, &semantic);
    ghostty_cell_get(cell, GHOSTTY_CELL_DATA_HAS_HYPERLINK, &link);

    uint32_t background = color_of(style.bg_color, palette, TSVT_NO_COLOR);
    if (tag == GHOSTTY_CELL_CONTENT_BG_COLOR_PALETTE) {
        uint8_t index = 0;
        ghostty_cell_get(cell, GHOSTTY_CELL_DATA_COLOR_PALETTE, &index);
        background = rgb(palette[index]);
    } else if (tag == GHOSTTY_CELL_CONTENT_BG_COLOR_RGB) {
        GhosttyColorRgb c = {0, 0, 0};
        ghostty_cell_get(cell, GHOSTTY_CELL_DATA_COLOR_RGB, &c);
        background = rgb(c);
    } else {
        ghostty_cell_get(cell, GHOSTTY_CELL_DATA_CODEPOINT, &theirs[0]);
        n = theirs[0] != 0;
        if (tag == GHOSTTY_CELL_CONTENT_CODEPOINT_GRAPHEME) {
            size_t got = 0;
            if (ghostty_grid_ref_graphemes(ref, theirs, 256, &got) == GHOSTTY_SUCCESS) n = got;
        }
    }
    mine[0] = ours->codepoint;
    m = mine[0] != 0;
    if (ours->flags & TSVT_CELL_CLUSTER) m = tsvt_row_grapheme(t, row, x, mine, 256);
    if (m > 256) m = 256;
    if (m != n || memcmp(mine, theirs, n * sizeof *mine))
        return differs(d, "text", "cell %u of row %zu: U+%04X (%zu scalars) here, U+%04X (%zu) there", x, row, mine[0], m, theirs[0], n);
    if (!look) return false;
    if (ours->width != (uint32_t)wide)
        return differs(d, ours->width == 3 || wide == GHOSTTY_CELL_WIDE_SPACER_HEAD ? "placeholder" : "width", "cell %u of row %zu: width %u here, %d there", x, row, ours->width, (int)wide);

    uint32_t mine_fg = ours->flags & TSVT_CELL_FOREGROUND_DEFAULT ? TSVT_NO_COLOR : ours->foreground;
    uint32_t mine_bg = ours->flags & TSVT_CELL_BACKGROUND_DEFAULT ? TSVT_NO_COLOR : ours->background;
    uint32_t mine_ul = ours->flags & TSVT_CELL_UNDERLINE_COLORED ? ours->underline : TSVT_NO_COLOR;
    uint32_t theirs_fg = color_of(style.fg_color, palette, TSVT_NO_COLOR);
    uint32_t theirs_ul = color_of(style.underline_color, palette, TSVT_NO_COLOR);
    if (mine_fg != theirs_fg) return differs(d, "foreground", "cell %u of row %zu: %06x here, %06x there", x, row, mine_fg, theirs_fg);
    if (mine_bg != background) return differs(d, "background", "cell %u of row %zu: %06x here, %06x there", x, row, mine_bg, background);
    if (mine_ul != theirs_ul) return differs(d, "underline color", "cell %u of row %zu: %06x here, %06x there", x, row, mine_ul, theirs_ul);
    if (ours->attributes != (uint32_t)(style.flags & 0x7ff))
        return differs(d, "attributes", "cell %u of row %zu: %x here, %x there", x, row, ours->attributes, style.flags & 0x7ff);
    if (!!(ours->flags & TSVT_CELL_PROTECTED) != protected)
        return differs(d, "protected", "cell %u of row %zu: %d here, %d there", x, row, !protected, protected);
    if (((ours->flags >> TSVT_CELL_SEMANTIC_SHIFT) & 3) != (uint32_t)semantic)
        return differs(d, "semantic mark", "cell %u of row %zu: %u here, %d there", x, row, (ours->flags >> TSVT_CELL_SEMANTIC_SHIFT) & 3, (int)semantic);
    if ((ours->link != 0) != link) return differs(d, "link", "cell %u of row %zu: %d here, %d there", x, row, !link, link);
    if (link) {
        uint8_t a[4096], b[4096];
        size_t na = tsvt_link(t, ours->link, a, sizeof a), nb = 0;
        if (ghostty_grid_ref_hyperlink_uri(ref, b, sizeof b, &nb) == GHOSTTY_SUCCESS && (na != nb || memcmp(a, b, na)))
            return differs(d, "link target", "cell %u of row %zu", x, row);
    }
    return false;
}

static bool row_differs(tsvt_terminal t, GhosttyTerminal g, size_t row, unsigned cols, const GhosttyColorRgb *palette,
                        tsvt_cell *cells, bool look, Difference *d)
{
    GhosttyGridRef first = grid_ref(g, row, 0);
    GhosttyRow r;
    bool wrap = false, continued = false;
    GhosttyRowSemanticPrompt prompt = GHOSTTY_ROW_SEMANTIC_NONE;
    uint32_t flags = 0;
    must(ghostty_grid_ref_row(&first, &r), "row");
    ghostty_row_get(r, GHOSTTY_ROW_DATA_WRAP, &wrap);
    ghostty_row_get(r, GHOSTTY_ROW_DATA_WRAP_CONTINUATION, &continued);
    ghostty_row_get(r, GHOSTTY_ROW_DATA_SEMANTIC_PROMPT, &prompt);
    if (tsvt_read_row(t, row, cells, cols) != cols || !tsvt_row_flags(t, row, &flags))
        return differs(d, "row", "row %zu cannot be read", row);
    for (unsigned x = 0; x < cols; x++) {
        GhosttyGridRef ref = first;
        ref.x = (uint16_t)x;
        if (cell_differs(t, row, x, &cells[x], &ref, palette, look, d)) return true;
    }
    uint32_t theirs = (wrap ? TSVT_ROW_WRAP : 0u) | (continued ? TSVT_ROW_CONTINUED : 0u) | (uint32_t)prompt << 2;
    if (look && flags != theirs) return differs(d, "row marks", "row %zu: %x here, %x there", row, flags, theirs);
    return false;
}

static bool text_differs(const char *field, const uint8_t *a, size_t na, const uint8_t *b, size_t nb, Difference *d)
{
    size_t at = 0;
    if (na == nb && (na == 0 || !memcmp(a, b, na))) return false;
    while (at < na && at < nb && a[at] == b[at]) at++;
    size_t n = (size_t)snprintf(d->text, sizeof d->text, "from byte %zu on: '", at);
    for (int side = 0; side < 2; side++) {
        const uint8_t *s = side ? b : a;
        size_t end = side ? nb : na;
        for (size_t i = at; i < end && i < at + 40; i++)
            n += (size_t)snprintf(d->text + n, sizeof d->text - n, s[i] < 0x20 || s[i] > 0x7e ? "\\x%02x" : "%c", s[i]);
        n += (size_t)snprintf(d->text + n, sizeof d->text - n, side ? "' there" : "' here, '");
    }
    snprintf(d->field, sizeof d->field, "%s", field);
    return true;
}

static bool state_differs(tsvt_terminal t, const Bytes *replies, Ghostty *g, Difference *d)
{
    static const uint32_t modes[] = {1,    3,    4,    5,    6,    7,    8,    9,    12,   25,   40,   45,   47,   66,   67,
                                     69,   1000, 1002, 1003, 1004, 1005, 1006, 1007, 1015, 1016, 1035, 1036, 1039, 1045, 1047,
                                     1048, 1049, 2004, 2026, 2027, 2031, 2048, 5522, 10002, 10004, 10012, 10020};
    uint32_t cols = 0, rows = 0, x = 0, y = 0, flags = 0;
    uint16_t their_cols = 0, their_rows = 0, their_x = 0, their_y = 0;
    bool wrap = false, visible = false, blinking = false;
    GhosttyCursorStyle shape = GHOSTTY_CURSOR_STYLE_BLOCK;
    GhosttyTerminalScreen screen = GHOSTTY_TERMINAL_SCREEN_PRIMARY;
    size_t history = 0;

    tsvt_size(t, &cols, &rows);
    ghostty_terminal_get(g->terminal, GHOSTTY_TERMINAL_DATA_COLS, &their_cols);
    ghostty_terminal_get(g->terminal, GHOSTTY_TERMINAL_DATA_ROWS, &their_rows);
    if (cols != their_cols || rows != their_rows)
        return differs(d, "size", "%ux%u here, %ux%u there", cols, rows, their_cols, their_rows);
    ghostty_terminal_get(g->terminal, GHOSTTY_TERMINAL_DATA_ACTIVE_SCREEN, &screen);
    if (tsvt_is_alternate(t) != (screen == GHOSTTY_TERMINAL_SCREEN_ALTERNATE)) return differs(d, "screen", "another screen is active");

    tsvt_cursor(t, &x, &y, &flags);
    ghostty_render_state_update(g->render, g->terminal);
    ghostty_terminal_get(g->terminal, GHOSTTY_TERMINAL_DATA_CURSOR_X, &their_x);
    ghostty_terminal_get(g->terminal, GHOSTTY_TERMINAL_DATA_CURSOR_Y, &their_y);
    ghostty_terminal_get(g->terminal, GHOSTTY_TERMINAL_DATA_CURSOR_PENDING_WRAP, &wrap);
    ghostty_render_state_get(g->render, GHOSTTY_RENDER_STATE_DATA_CURSOR_VISIBLE, &visible);
    ghostty_render_state_get(g->render, GHOSTTY_RENDER_STATE_DATA_CURSOR_BLINKING, &blinking);
    ghostty_render_state_get(g->render, GHOSTTY_RENDER_STATE_DATA_CURSOR_VISUAL_STYLE, &shape);
    if (x != their_x || y != their_y) return differs(d, "cursor", "column %u, row %u here, %u, %u there", x, y, their_x, their_y);
    if (!!(flags & TSVT_CURSOR_PENDING_WRAP) != wrap) return differs(d, "pending wrap", "%d here, %d there", !wrap, wrap);
    if (!!(flags & TSVT_CURSOR_VISIBLE) != visible) return differs(d, "cursor visible", "%d here, %d there", !visible, visible);
    if (!!(flags & TSVT_CURSOR_BLINKING) != blinking) return differs(d, "cursor blinking", "%d here, %d there", !blinking, blinking);
    uint32_t their_shape = shape == GHOSTTY_CURSOR_STYLE_UNDERLINE ? 1 : shape == GHOSTTY_CURSOR_STYLE_BAR ? 2 : 0;
    if (((flags >> TSVT_CURSOR_SHAPE_SHIFT) & 3) != their_shape)
        return differs(d, "cursor shape", "%u here, %u there", (flags >> TSVT_CURSOR_SHAPE_SHIFT) & 3, their_shape);

    for (size_t i = 0; i < sizeof modes / sizeof *modes; i++) {
        GhosttyTerminalModeConfig mode;
        bool ansi = modes[i] > 10000;
        uint32_t number = modes[i] % 10000;
        memset(&mode, 0, sizeof mode);
        mode.mode = ghostty_mode_new((uint16_t)number, ansi);
        if (ghostty_terminal_get(g->terminal, GHOSTTY_TERMINAL_DATA_MODE, &mode) != GHOSTTY_SUCCESS) continue;
        if (tsvt_mode(t, number, ansi) != mode.value)
            return differs(d, "mode", "%s%u: %d here, %d there", ansi ? "ANSI " : "", number, !mode.value, mode.value);
    }

    GhosttyColorRgb palette[256], color;
    static const GhosttyTerminalData slots[] = {GHOSTTY_TERMINAL_DATA_COLOR_FOREGROUND, GHOSTTY_TERMINAL_DATA_COLOR_BACKGROUND,
                                                GHOSTTY_TERMINAL_DATA_COLOR_CURSOR};
    for (uint32_t i = 0; i < 3; i++) {
        uint32_t mine = TSVT_NO_COLOR, theirs = TSVT_NO_COLOR;
        if (!tsvt_color(t, i, &mine)) mine = TSVT_NO_COLOR;
        if (ghostty_terminal_get(g->terminal, slots[i], &color) == GHOSTTY_SUCCESS) theirs = rgb(color);
        if (mine != theirs) return differs(d, "color", "slot %u: %06x here, %06x there", i, mine, theirs);
    }
    ghostty_terminal_get(g->terminal, GHOSTTY_TERMINAL_DATA_COLOR_PALETTE, palette);
    for (uint32_t i = 0; i < 256; i++) {
        uint32_t mine = 0;
        tsvt_color(t, TSVT_COLOR_PALETTE + i, &mine);
        if (mine != rgb(palette[i])) return differs(d, "color", "palette %u: %06x here, %06x there", i, mine, rgb(palette[i]));
    }

    static uint8_t text[4096];
    GhosttyString s = {NULL, 0};
    ghostty_terminal_get(g->terminal, GHOSTTY_TERMINAL_DATA_TITLE, &s);
    if (text_differs("title", text, tsvt_title(t, text, sizeof text), s.ptr, s.len, d)) return true;
    s = (GhosttyString){NULL, 0};
    ghostty_terminal_get(g->terminal, GHOSTTY_TERMINAL_DATA_PWD, &s);
    if (text_differs("working directory", text, tsvt_working_directory(t, text, sizeof text), s.ptr, s.len, d)) return true;

    ghostty_terminal_get(g->terminal, GHOSTTY_TERMINAL_DATA_SCROLLBACK_ROWS, &history);
    if (tsvt_scrollback_rows(t) != history)
        return differs(d, "scrollback", "%zu rows here, %zu there", tsvt_scrollback_rows(t), history);
    tsvt_cell *cells = need(calloc(cols, sizeof *cells));
    bool found = false;
    /* All of the text first: where cells moved, it says more than how one of them looks. */
    for (int look = 0; look < 2; look++)
        for (size_t row = 0; row < history + rows && !found; row++)
            found = row_differs(t, g->terminal, row, cols, palette, cells, look, d);
    free(cells);
    return found || text_differs("replies", replies->bytes, replies->length, g->replies.bytes, g->replies.length, d);
}

/* Runs the items of the plan for which `keep` is set (all when it is null) on both engines. */
static bool plan_differs(const Plan *p, const bool *keep, Difference *d)
{
    Ghostty g;
    Bytes input = {0}, replies = {0};
    tsvt_terminal t = tsvt_open(p);
    ghostty_open(&g, p);
    for (size_t i = 0; i <= p->count; i++) {
        const Item *item = i < p->count ? &p->items[i] : NULL;
        if (item && keep && !keep[i]) continue;
        if (item && item->kind == 'w') { put(&input, item->bytes, item->length); continue; }
        if (!p->whole) leave_out(&input);
        tsvt_feed(t, &input, &replies);
        ghostty_terminal_vt_write(g.terminal, input.bytes, input.length);
        input.length = 0;
        if (!item) break;
        if (item->kind == 'r') {
            tsvt_resize(t, item->cols, item->rows);
            ghostty_terminal_resize(g.terminal, (uint16_t)item->cols, (uint16_t)item->rows, CELL_WIDTH, CELL_HEIGHT);
        }
        tsvt_replies(t, &replies);
    }
    bool found = state_differs(t, &replies, &g, d);
    tsvt_free(t);
    ghostty_render_state_free(g.render);
    ghostty_terminal_free(g.terminal);
    free(g.replies.bytes);
    free(replies.bytes);
    free(input.bytes);
    return found;
}

static void print_example(const Plan *p, const bool *keep)
{
    Bytes input = {0};
    printf("%u %u %u", p->cols, p->rows, p->scrollback);
    for (size_t i = 0; i <= p->count; i++) {
        const Item *item = i < p->count ? &p->items[i] : NULL;
        if (item && !keep[i]) continue;
        if (item && item->kind == 'w') { put(&input, item->bytes, item->length); continue; }
        if (!p->whole) leave_out(&input);
        if (input.length) printf(" '");
        for (size_t k = 0; k < input.length; k++) {
            uint8_t c = input.bytes[k];
            if (c == '\r') printf("\\r");
            else if (c == '\n') printf("\\n");
            else printf(c < 0x20 || c > 0x7e || c == '\'' || c == '\\' ? "\\x%02x" : "%c", c);
        }
        if (input.length) printf("'");
        input.length = 0;
        if (item) printf(" r%ux%u", item->cols, item->rows);
    }
    printf("\n");
    free(input.bytes);
}

static bool still(const Plan *p, const bool *keep, Difference *d, time_t until)
{
    Difference now;
    if (time(NULL) > until) return false;
    if (!plan_differs(p, keep, &now) || strcmp(now.field, d->field)) return false;
    *d = now;
    return true;
}

/* Takes out items and lowers sizes while the plan still differs in the same field, for a limited time. */
static void shorten(Plan *p, bool *keep, Difference *d)
{
    size_t n = p->count;
    time_t until = time(NULL) + SHORTEN_SECONDS;
    bool *before = need(malloc(n + 1)), changed = true;
    while (changed) {
        changed = false;
        for (size_t size = n / 2 ? n / 2 : 1; size; size /= 2) {
            for (size_t at = 0; at < n; at += size) {
                size_t part = size < n - at ? size : n - at;
                if (!memchr(keep + at, true, part)) continue;
                memcpy(before, keep + at, part);
                memset(keep + at, false, part);
                if (still(p, keep, d, until)) changed = true;
                else memcpy(keep + at, before, part);
            }
        }
        for (size_t i = 0; i <= n; i++) {
            if (i < n && (!keep[i] || p->items[i].kind != 'r')) continue;
            unsigned *side[2] = {i < n ? &p->items[i].cols : &p->cols, i < n ? &p->items[i].rows : &p->rows};
            for (int k = 0; k < 2; k++) {
                unsigned was = *side[k];
                for (unsigned v = 1; v < was; v++) {
                    *side[k] = v;
                    if (still(p, keep, d, until)) { changed = true; break; }
                    *side[k] = was;
                }
            }
        }
    }
    free(before);
}

/* --- Known differences --- */

enum {
    NO_WRAP = 1,   /* autowrap off */
    CLUSTERS = 2,  /* mode 2027 */
    MARGINS = 4,   /* margins at the top and bottom, or at the sides */
    RESIZED = 8,   /* a resize */
    COLUMNS = 16,  /* DECCOLM */
    RESET = 32,    /* RIS */
    PROMPT = 64,   /* a prompt mark */
    ERASED = 128,  /* a part of a wide character erased */
    WIDE = 256,    /* a character that can be wide */
    REPEAT = 512,  /* REP */
    CLEARED = 1024, /* ED and DECALN */
    LINE = 2048,   /* EL and ED, which clear a row from its start or to its end */
    SHIFTED = 4096, /* cells moved sideways */
    SINGLE = 8192  /* ECH */
};

static bool has_parameter(const char *params, unsigned number)
{
    while (*params) {
        char *end;
        if (strtoul(params, &end, 10) == number && end != params) return true;
        params = *end ? end + 1 : end;
    }
    return false;
}

/* What an item can contribute to a known difference. */
static unsigned traits(const Item *item)
{
    static uint8_t s[PIECE];
    static char params[PIECE];
    if (item->kind == 'r') return RESIZED;
    size_t n = sequence_of(item->bytes, item->length, s);
    if (s[0] >= 0xe1) return WIDE;
    if (is_csi(s, n, "?", "", "h", params))
        return (has_parameter(params, 2027) ? CLUSTERS : 0u) | (has_parameter(params, 69) ? MARGINS : 0u) | (has_parameter(params, 3) ? COLUMNS : 0u);
    if (is_csi(s, n, "?", "", "l", params)) return (has_parameter(params, 7) ? NO_WRAP : 0u) | (has_parameter(params, 3) ? COLUMNS : 0u);
    /* Restoring DECCOLM clears the screen, too, even if it was never saved. */
    if (is_csi(s, n, "?", "", "r", params)) return has_parameter(params, 3) ? COLUMNS : 0u;
    if (is_csi(s, n, "", "", "rs", params)) return MARGINS;
    if (is_csi(s, n, "", "", "J", params) || is_csi(s, n, "?", "", "J", params)) return ERASED | CLEARED | LINE;
    if (is_csi(s, n, "", "", "K", params) || is_csi(s, n, "?", "", "K", params)) return ERASED | LINE;
    if (is_csi(s, n, "", "", "X", params)) return ERASED | SINGLE;
    if (is_csi(s, n, "", "", "P@", params) || is_csi(s, n, "", "'", "}~", params)) return ERASED | SHIFTED;
    if (is_csi(s, n, "", "", "b", params)) return REPEAT;
    if (is_string(s, n, ']', "133;") || is_string(s, n, ']', "9;12")) return PROMPT;
    if (n == 3 && !memcmp(s, "\x1b#8", 3)) return CLEARED;
    /* DECBI and DECFI insert and delete a column at the margins. */
    if (n == 2 && s[0] == 0x1b && (s[1] == '6' || s[1] == '9')) return ERASED | SHIFTED;
    return n == 2 && s[0] == 0x1b && s[1] == 'c' ? RESET : 0;
}

/* The fields that differ when other text stands in the rows. */
#define MOVED "|text|width|placeholder|foreground|background|underline color|attributes|protected|semantic mark|link|row marks|scrollback|cursor|pending wrap|"

/* The sections of blood/DIFFERENCES.md, by what differs and what the input has to contain. */
static const struct {
    const char *fields;
    unsigned needs;
    const char *reason;
} known[] = {
    {"|text|width|", NO_WRAP, "a mark after the last column without autowrap"},
    {"|text|width|scrollback|", CLUSTERS, "a combining mark in one column"},
    {"|foreground|background|underline color|attributes|protected|semantic mark|link|", CLUSTERS, "the second half of a cluster that became wide"},
    {"|row marks|", MARGINS, "a wrapped line cut by margins"},
    {"|row marks|text|background|", COLUMNS, "marks that outlive DECCOLM"},
    {MOVED, RESET | PROMPT | RESIZED, "a prompt after a reset"},
    {MOVED, PROMPT | RESIZED, "a prompt that left the screen"},
    {MOVED, MARGINS | RESIZED, "a line cut by margins, joined again"},
    {MOVED, CLEARED | RESIZED, "a line of the scrollback that a clear ended"},
    {"|text|background|scrollback|cursor|pending wrap|row marks|", RESIZED, "a cursor or a blank row in a reflow"},
    {MOVED, WIDE | RESIZED, "the cell before a wide character that wrapped into the scrollback"},
    {"|row marks|", CLEARED, "a wrapped line cleared from the screen"},
    {"|scrollback|", CLEARED, "ED 22 without scrollback"},
    {MOVED, REPEAT, "a REP that stops after a screen"},
    {"|placeholder|", WIDE, "the placeholder of a wide character that did not fit"},
    {"|protected|foreground|underline color|attributes|semantic mark|link|", ERASED | WIDE, "a wide character erased in part"},
    {"|background|", LINE | SHIFTED | WIDE, "the placeholder of a cleared wide character, moved"},
    {"|background|", LINE | SINGLE | WIDE, "the placeholder of a cleared wide character, in the color of an ECH"},
};

/* The entry of `known` that explains the shortened plan, or -1. */
static int explained(const Plan *p, const bool *keep, const char *field)
{
    unsigned all = 0;
    char name[40];
    snprintf(name, sizeof name, "|%s|", field);
    for (size_t i = 0; i < p->count; i++) all |= keep[i] ? traits(&p->items[i]) : 0;
    for (size_t k = 0; k < sizeof known / sizeof *known; k++)
        if (strstr(known[k].fields, name) && (all & known[k].needs) == known[k].needs) return (int)k;
    return -1;
}

static int compare(FILE *f, unsigned long seed, const char *name)
{
    Plan p;
    if (!f) dense_plan(seed, &p);
    else if (!read_plan(f, &p)) { fprintf(stderr, "%s: no plan\n", name); return 2; }
    if (!size_taken(p.cols, p.rows)) return 0;
    Plan rest = p;
    rest.items = need(malloc((p.count + 1) * sizeof *p.items));
    bool *keep = need(malloc(p.count + 1));
    /* After a known difference the plan goes on without the item that caused it. */
    for (;;) {
        Difference d = {{0}, {0}};
        if (!plan_differs(&p, NULL, &d)) return 0;
        memset(keep, true, p.count + 1);
        memcpy(rest.items, p.items, p.count * sizeof *p.items);
        rest.count = p.count;
        rest.cols = p.cols;
        rest.rows = p.rows;
        shorten(&rest, keep, &d);
        int k = explained(&rest, keep, d.field);
        if (k < 0) {
            printf("%s differs in %s, %s\n    ", name, d.field, d.text);
            print_example(&rest, keep);
            return 3;
        }
        if (getenv("SHOW_KNOWN")) {
            printf("%s: %s (%s)\n    ", name, known[k].reason, d.field);
            print_example(&rest, keep);
        }
        size_t last = p.count;
        while (!keep[--last] || !(traits(&p.items[last]) & known[k].needs)) {}
        memmove(&p.items[last], &p.items[last + 1], (p.count - last - 1) * sizeof *p.items);
        p.count--;
    }
}

/* Compares the plan in `f`, or the dense one of `seed` when it is null, in a process of its own, so that
 * a crash or a loop of one plan ends only that one. */
static int compare_alone(FILE *f, unsigned long seed, const char *name)
{
    int status = 0;
    fflush(stdout);
    pid_t child = fork();
    if (child < 0) { perror("fork"); exit(2); }
    if (child == 0) {
        alarm(SECONDS);
        int result = compare(f, seed, name);
        fflush(stdout);
        _exit(result);
    }
    while (waitpid(child, &status, 0) < 0) {
        if (errno != EINTR) { perror("waitpid"); exit(2); }
    }
    if (WIFEXITED(status)) return WEXITSTATUS(status);
    printf("%s: signal %d\n", name, WTERMSIG(status));
    return 3;
}

/* Reads `COLUMNS ROWS SCROLLBACK 'INPUT' rCOLUMNSxROWS...` up to the closing backtick. */
static bool read_example(const char *s, Plan *p)
{
    int used = 0;
    memset(p, 0, sizeof *p);
    p->whole = true;
    if (sscanf(s, "%u %u %u%n", &p->cols, &p->rows, &p->scrollback, &used) != 3) return false;
    for (s += used; *s && *s != '`';) {
        Item item = {.kind = 'r'};
        Bytes input = {0};
        if (*s == ' ') { s++; continue; }
        if (sscanf(s, "r%ux%u%n", &item.cols, &item.rows, &used) == 2) { add(p, item); s += used; continue; }
        bool quoted = *s == '\'';
        for (s += quoted; *s && (quoted ? *s != '\'' : *s != ' ' && *s != '`'); s++) {
            uint8_t c = (uint8_t)*s;
            if (c == '\\') {
                c = (uint8_t)*++s;
                if (c == 'x' && isxdigit((unsigned char)s[1]) && isxdigit((unsigned char)s[2])) { c = (uint8_t)(digit(s[1]) << 4 | digit(s[2])); s += 2; }
                else if (c == 'r') c = '\r';
                else if (c == 'n') c = '\n';
                else if (c != '\\' && c != '|') { free(input.bytes); return false; }
            }
            put(&input, &c, 1);
        }
        s += quoted && *s == '\'';
        add_input(p, &input);
        free(input.bytes);
    }
    return true;
}

static void free_plan(Plan *p)
{
    for (size_t i = 0; i < p->count; i++) free(p->items[i].bytes);
    free(p->items);
}

static int examples(const char *path)
{
    FILE *f = fopen(path, "r");
    char *line = NULL;
    size_t capacity = 0;
    unsigned count = 0, same = 0, left_out = 0;
    bool in_images = false;
    if (!f) { perror(path); return 2; }
    while (getline(&line, &capacity, f) >= 0) {
        Plan p;
        Difference d;
        if (!strncmp(line, "## ", 3)) in_images = !strcmp(line, "## Images\n");
        if (strncmp(line, "| `", 3) || line[3] < '0' || line[3] > '9') continue;
        /* Images and events are not compared. */
        if (in_images || strstr(line, "`Event.")) { left_out++; continue; }
        count++;
        if (!read_example(line + 3, &p)) { printf("cannot read: %s", line); same++; free_plan(&p); continue; }
        if (!plan_differs(&p, NULL, &d)) { printf("does not differ: %s", line); same++; }
        else if (getenv("SHOW_KNOWN")) printf("%s, %s: %s", d.field, d.text, line);
        free_plan(&p);
    }
    fclose(f);
    free(line);
    printf("examples=%u same=%u left_out=%u\n", count, same, left_out);
    return same || count == 0 ? 3 : 0;
}

int main(int argc, char **argv)
{
    unsigned long plans = 0, different = 0;
    bool seeds = argc == 6 && !strcmp(argv[1], "--seeds"), dense = argc == 4 && !strcmp(argv[1], "--dense");
    if (argc == 3 && !strcmp(argv[1], "--examples")) return examples(argv[2]);
    if (argc < 2 || (argv[1][0] == '-' && !seeds && !dense)) {
        fprintf(stderr, "usage: compare PLAN... | compare --seeds FUZZ FROM COUNT STEPS | compare --dense FROM COUNT | compare --examples FILE\n");
        return 2;
    }
    char **range = seeds ? argv + 3 : argv + 2;
    unsigned long from = seeds || dense ? strtoul(range[0], NULL, 10) : 1;
    unsigned long count = seeds || dense ? strtoul(range[1], NULL, 10) : (unsigned long)argc - 1;
    for (unsigned long i = 0; i < count; i++, plans++) {
        char name[4096], command[8192];
        FILE *f = NULL;
        if (dense) {
            snprintf(name, sizeof name, "dense seed %lu", from + i);
        } else if (seeds) {
            snprintf(name, sizeof name, "seed %lu", from + i);
            snprintf(command, sizeof command, "'%s' gen %lu %s", argv[2], from + i, argv[5]);
            f = popen(command, "r");
        } else {
            snprintf(name, sizeof name, "%s", argv[i + 1]);
            f = fopen(name, "r");
        }
        if (!f && !dense) { perror(name); return 2; }
        int result = compare_alone(f, from + i, name);
        if (seeds && pclose(f) != 0 && result == 0) { fprintf(stderr, "%s: the generator failed\n", name); return 2; }
        if (!seeds && f) fclose(f);
        if (result == 2) return 2;
        different += result != 0;
    }
    printf("plans=%lu different=%lu\n", plans, different);
    return different ? 3 : 0;
}
