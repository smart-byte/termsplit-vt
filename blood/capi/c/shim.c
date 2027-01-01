/*
 * The public tsvt_* functions. Each one checks its arguments (structs by their size field, enums,
 * ranges, null pointers), packs them into the flat arguments of the tsvtb_* entry points in the
 * Blood part, and maps the results onto the failure values of tsvt.h.
 */
#include "tsvt.h"
#include "blood_gen.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>

#if defined(__APPLE__)
#define TSVT_MACOS_DEFAULT true
#else
#define TSVT_MACOS_DEFAULT false
#endif

#define TSVT_FAILED_COUNT SIZE_MAX
#define TSVT_FAILED_INDEX UINT64_MAX

_Static_assert(sizeof(tsvt_cell) == 32, "tsvt_cell is eight 32-bit words");
_Static_assert(sizeof(tsvt_extra_cursor) == 12, "tsvt_extra_cursor is three 32-bit words");
_Static_assert(SIZE_MAX == UINT64_MAX, "tsvt needs a 64-bit size_t");

/* Whether two byte ranges share a byte. The engine refuses an output buffer that overlaps an input
 * by trapping, and a trap comes back as zero instead of the failure value, so the shim refuses it
 * first. */
static bool ranges_overlap(const uint8_t *a, size_t a_length, const uint8_t *b, size_t b_length)
{
    if (!a || !b || a_length == 0 || b_length == 0) return false;
    uintptr_t from = (uintptr_t)a, to = (uintptr_t)b;
    return from < to ? to - from < a_length : from - to < b_length;
}

/* The end of a struct's first version. A caller may pass a smaller struct down to this size. */
#define FIELD_END(type, field) (offsetof(type, field) + sizeof(((type *)0)->field))

/* Copies a struct that begins with its size from the caller. Only the bytes that both sides know
 * are read; the rest keep the defaults in dst. Returns false for a struct smaller than its first
 * version. */
static bool read_versioned(void *dst, size_t dst_size, const void *src, size_t first_size)
{
    size_t size = *(const size_t *)src;
    if (size < first_size) return false;
    memcpy(dst, src, size < dst_size ? size : dst_size);
    return true;
}

static bool finite(double v)
{
    return isfinite(v) != 0;
}

/* --- Version --- */

uint32_t tsvt_version(void)
{
    return (TSVT_VERSION_MAJOR << 16) | (TSVT_VERSION_MINOR << 8) | TSVT_VERSION_PATCH;
}

uint32_t tsvt_unicode_version(void)
{
    return (18 << 16) | (0 << 8) | 0;
}

/* --- Terminals --- */

void tsvt_config_init(tsvt_config *config)
{
    if (!config) return;
    config->size = sizeof(tsvt_config);
    config->cols = 80;
    config->rows = 24;
    config->scrollback_rows = 10000;
    config->scrollback_bytes = 0;
    config->graphics_bytes = 0;
    config->cursor_shape = 0;
    config->cursor_blink = false;
    config->events = true;
}

tsvt_terminal tsvt_new(const tsvt_config *config)
{
    tsvt_config c;
    tsvt_config_init(&c);
    if (config && !read_versioned(&c, sizeof c, config, FIELD_END(tsvt_config, events))) return 0;
    if (c.cols == 0 || c.rows == 0 || c.cols > TSVT_MAX_SIDE || c.rows > TSVT_MAX_SIDE) return 0;
    if (c.scrollback_rows > TSVT_MAX_SCROLLBACK || c.cursor_shape > 2) return 0;
    uint64_t params[8] = {
        c.cols, c.rows, c.scrollback_rows, c.scrollback_bytes, c.graphics_bytes,
        c.cursor_shape, c.cursor_blink ? 1u : 0u, c.events ? 1u : 0u,
    };
    tsvt_terminal terminal = tsvtb_new(params, 8);
    if (terminal) tsvtb_set_key_platform(terminal, 0, TSVT_MACOS_DEFAULT);
    return terminal;
}

bool tsvt_free(tsvt_terminal terminal)
{
    return tsvtb_free(terminal);
}

size_t tsvt_write(tsvt_terminal terminal, const uint8_t *bytes, size_t length)
{
    if (!bytes && length != 0) return TSVT_FAILED_COUNT;
    return tsvtb_write(terminal, bytes, bytes ? length : 0);
}

bool tsvt_reset(tsvt_terminal terminal)
{
    return tsvtb_reset(terminal);
}

bool tsvt_clear_scrollback(tsvt_terminal terminal)
{
    return tsvtb_clear_scrollback(terminal);
}

bool tsvt_compact_scrollback(tsvt_terminal terminal)
{
    return tsvtb_compact_scrollback(terminal);
}

bool tsvt_resize(tsvt_terminal terminal, uint64_t cols, uint64_t rows)
{
    return tsvt_resize_with_points(terminal, cols, rows, NULL, 0);
}

bool tsvt_resize_with_points(tsvt_terminal terminal, uint64_t cols, uint64_t rows, tsvt_point *points, size_t count)
{
    _Static_assert(sizeof(tsvt_point) == 2 * sizeof(uint64_t), "a point is a row and a column");
    if (cols == 0 || rows == 0 || cols > TSVT_MAX_SIDE || rows > TSVT_MAX_SIDE) return false;
    if ((!points && count != 0) || count > SIZE_MAX / sizeof *points) return false;
    return tsvtb_resize(terminal, cols, rows, (uint64_t *)points, count * 2);
}

bool tsvt_set_cell_size(tsvt_terminal terminal, uint32_t width, uint32_t height)
{
    return tsvtb_set_cell_size(terminal, width, height);
}

bool tsvt_size(tsvt_terminal terminal, uint32_t *cols, uint32_t *rows)
{
    uint64_t packed = tsvtb_size(terminal);
    if (packed == TSVT_FAILED_INDEX) return false;
    if (cols) *cols = (uint32_t)(packed & 0xFFFFFFFFu);
    if (rows) *rows = (uint32_t)(packed >> 32);
    return true;
}

uint64_t tsvt_resizes(tsvt_terminal terminal)
{
    return tsvtb_resizes(terminal);
}

bool tsvt_cursor_at_prompt(tsvt_terminal terminal)
{
    return tsvtb_cursor_at_prompt(terminal);
}

bool tsvt_is_alternate(tsvt_terminal terminal)
{
    return tsvtb_is_alternate(terminal);
}

bool tsvt_set_text(tsvt_terminal terminal, uint32_t text, const uint8_t *bytes, size_t length)
{
    if (text > TSVT_TEXT_TERMINAL_NAME) return false;
    if (length > TSVT_MAX_TEXT || (!bytes && length != 0)) return false;
    return tsvtb_set_text(terminal, text, bytes, bytes ? length : 0);
}

bool tsvt_set_color_scheme(tsvt_terminal terminal, uint32_t scheme)
{
    if (scheme > TSVT_COLOR_SCHEME_LIGHT) return false;
    return tsvtb_set_color_scheme(terminal, scheme);
}

bool tsvt_set_visible(tsvt_terminal terminal, bool visible)
{
    return tsvtb_set_visible(terminal, visible);
}

bool tsvt_set_capabilities(tsvt_terminal terminal, uint32_t capabilities)
{
    if (capabilities & ~(uint32_t)(TSVT_CAN_READ_CLIPBOARD | TSVT_CAN_WRITE_CLIPBOARD | TSVT_CAN_PROGRAM_STATUS |
                                   TSVT_CAN_DRAG_AND_DROP | TSVT_CAN_READ_IMAGE_FILES))
        return false;
    return tsvtb_set_capabilities(terminal, capabilities);
}

bool tsvt_set_notifications(tsvt_terminal terminal, uint32_t support)
{
    if (support > 255) return false;
    return tsvtb_set_notifications(terminal, support);
}

bool tsvt_set_resize_pulls_scrollback(tsvt_terminal terminal, bool on)
{
    return tsvtb_set_resize_pulls_scrollback(terminal, on);
}

bool tsvt_set_unknown_sequences(tsvt_terminal terminal, size_t max_bytes)
{
    return tsvtb_set_unknown_sequences(terminal, max_bytes);
}

bool tsvt_set_device(tsvt_terminal terminal, uint16_t conformance, const uint16_t *features,
                     size_t feature_count, uint16_t type, uint16_t firmware, uint32_t unit_id)
{
    if (feature_count > 32 || (!features && feature_count != 0)) return false;
    uint16_t list[32];
    for (size_t i = 0; i < feature_count; i++) list[i] = features[i];
    uint64_t head[4] = {conformance, type, firmware, unit_id};
    return tsvtb_set_device(terminal, head, 4, list, feature_count);
}

/* --- Drawing --- */

uint32_t tsvt_update(tsvt_terminal terminal)
{
    return tsvtb_update(terminal);
}

bool tsvt_mark_drawn(tsvt_terminal terminal)
{
    return tsvtb_mark_drawn(terminal);
}

bool tsvt_row_changed(tsvt_terminal terminal, uint64_t row)
{
    return tsvtb_row_changed(terminal, row);
}

bool tsvt_rows_moved(tsvt_terminal terminal)
{
    return tsvtb_rows_moved(terminal);
}

uint64_t tsvt_row_revision(tsvt_terminal terminal, uint64_t row)
{
    return tsvtb_row_revision(terminal, row);
}

size_t tsvt_read_row(tsvt_terminal terminal, uint64_t index, tsvt_cell *cells, size_t capacity)
{
    if (!cells) return tsvtb_read_row(terminal, index, NULL, 0);
    if (capacity > SIZE_MAX / sizeof *cells) return TSVT_FAILED_COUNT;
    return tsvtb_read_row(terminal, index, (uint32_t *)cells, capacity * 8);
}

bool tsvt_row_flags(tsvt_terminal terminal, uint64_t index, uint32_t *flags)
{
    uint64_t value = tsvtb_row_flags(terminal, index);
    if (value == TSVT_FAILED_INDEX) return false;
    if (flags) *flags = (uint32_t)value;
    return true;
}

size_t tsvt_row_grapheme(tsvt_terminal terminal, uint64_t index, uint64_t column, uint32_t *scalars, size_t capacity)
{
    if (!scalars) return tsvtb_row_grapheme(terminal, index, column, NULL, 0);
    return tsvtb_row_grapheme(terminal, index, column, scalars, capacity);
}

size_t tsvt_scrollback_rows(tsvt_terminal terminal)
{
    return tsvtb_scrollback_rows(terminal);
}

uint64_t tsvt_first_row(tsvt_terminal terminal)
{
    return tsvtb_first_row(terminal);
}

uint64_t tsvt_prompt_above(tsvt_terminal terminal, uint64_t row)
{
    return tsvtb_prompt_row(terminal, row, false);
}

uint64_t tsvt_prompt_below(tsvt_terminal terminal, uint64_t row)
{
    return tsvtb_prompt_row(terminal, row, true);
}

bool tsvt_cursor(tsvt_terminal terminal, uint32_t *column, uint32_t *row, uint32_t *flags)
{
    uint32_t words[3] = {0, 0, 0};
    if (!tsvtb_cursor(terminal, words, 3)) return false;
    if (column) *column = words[0];
    if (row) *row = words[1];
    if (flags) *flags = words[2];
    return true;
}

size_t tsvt_extra_cursors(tsvt_terminal terminal, tsvt_extra_cursor *cursors, size_t capacity)
{
    if (!cursors) return tsvtb_extra_cursors(terminal, NULL, 0);
    if (capacity > SIZE_MAX / sizeof *cursors) return TSVT_FAILED_COUNT;
    return tsvtb_extra_cursors(terminal, (uint32_t *)cursors, capacity * 3);
}

bool tsvt_extra_cursor_colors(tsvt_terminal terminal, tsvt_extra_cursor_color *text, tsvt_extra_cursor_color *cursor)
{
    uint32_t words[4] = {0, 0, 0, 0};
    if (!tsvtb_extra_cursor_colors(terminal, words, 4)) return false;
    if (text) {
        text->kind = words[0];
        text->value = words[1];
    }
    if (cursor) {
        cursor->kind = words[2];
        cursor->value = words[3];
    }
    return true;
}

/* --- Events and replies --- */

size_t tsvt_title(tsvt_terminal terminal, uint8_t *out, size_t capacity)
{
    return tsvtb_title(terminal, out, out ? capacity : 0);
}

size_t tsvt_working_directory(tsvt_terminal terminal, uint8_t *out, size_t capacity)
{
    return tsvtb_working_directory(terminal, out, out ? capacity : 0);
}

size_t tsvt_next_event(tsvt_terminal terminal, uint32_t *kind, uint8_t *out, size_t capacity)
{
    uint32_t taken = TSVT_EVENT_NONE;
    uint64_t length = tsvtb_next_event(terminal, &taken, 1, out, out ? capacity : 0);
    if (kind) *kind = taken;
    return length;
}

size_t tsvt_take_replies(tsvt_terminal terminal, uint8_t *out, size_t capacity)
{
    return tsvtb_take_replies(terminal, out, out ? capacity : 0);
}

/* --- Modes, links and colors --- */

bool tsvt_mode(tsvt_terminal terminal, uint32_t number, bool ansi)
{
    return tsvtb_mode(terminal, number, ansi);
}

size_t tsvt_link(tsvt_terminal terminal, uint32_t link, uint8_t *out, size_t capacity)
{
    return tsvtb_link(terminal, link, out, out ? capacity : 0);
}

bool tsvt_set_default_color(tsvt_terminal terminal, uint32_t slot, uint32_t rgb)
{
    if (rgb > 0xFFFFFFu && rgb != TSVT_NO_COLOR) return false;
    return tsvtb_set_default_color(terminal, slot, rgb);
}

bool tsvt_set_palette(tsvt_terminal terminal, const uint32_t *colors)
{
    if (!colors) return false;
    for (size_t i = 0; i < TSVT_PALETTE_SIZE; i++) {
        if (colors[i] > 0xFFFFFFu && colors[i] != TSVT_NO_COLOR) return false;
    }
    return tsvtb_set_palette(terminal, colors, TSVT_PALETTE_SIZE);
}

bool tsvt_color(tsvt_terminal terminal, uint32_t slot, uint32_t *rgb)
{
    uint32_t value = 0;
    if (!tsvtb_color(terminal, slot, &value, 1)) return false;
    if (rgb) *rgb = value;
    return true;
}

bool tsvt_replaced_color(tsvt_terminal terminal, uint32_t slot, uint32_t *rgb)
{
    uint32_t value = 0;
    if (!tsvtb_replaced_color(terminal, slot, &value, 1)) return false;
    if (rgb) *rgb = value;
    return true;
}

bool tsvt_parse_color(const uint8_t *text, size_t length, uint32_t *rgb)
{
    if (!text && length != 0) return false;
    if (ranges_overlap(text, length, (const uint8_t *)rgb, sizeof *rgb)) return false;
    uint64_t packed = tsvtb_parse_color(text, text ? length : 0);
    if (packed == 0) return false;
    if (rgb) *rgb = (uint32_t)packed;
    return true;
}

/* --- Input --- */

/* Packs a key press into `[action, key, modifiers, consumed, composing, unshifted]`. */
static bool key_event_words(const tsvt_key_event *event, uint32_t words[6])
{
    if (event->action > TSVT_KEY_REPEAT) return false;
    if (event->key > TSVT_KEY_PASTE) return false;
    if (event->modifiers > 1023u || event->consumed_modifiers > 1023u) return false;
    if (event->unshifted_codepoint > 0x10FFFFu) return false;
    words[0] = event->action;
    words[1] = event->key;
    words[2] = event->modifiers;
    words[3] = event->consumed_modifiers;
    words[4] = event->composing ? 1u : 0u;
    words[5] = event->unshifted_codepoint;
    return true;
}

static bool key_options_valid(const tsvt_key_options *o)
{
    return o->kitty_flags <= 31u && o->option_as_alt <= 3u;
}

static void key_options_words(const tsvt_key_options *o, uint32_t words[9])
{
    words[0] = o->kitty_flags;
    words[1] = o->option_as_alt;
    words[2] = o->macos ? 1u : 0u;
    words[3] = o->backspace_sends_bs ? 1u : 0u;
    words[4] = o->application_cursor_keys ? 1u : 0u;
    words[5] = o->application_keypad ? 1u : 0u;
    words[6] = o->ignore_keypad_with_num_lock ? 1u : 0u;
    words[7] = o->alt_sends_escape ? 1u : 0u;
    words[8] = o->modify_other_keys ? 1u : 0u;
}

void tsvt_key_options_init(tsvt_key_options *options)
{
    if (!options) return;
    options->size = sizeof(tsvt_key_options);
    options->kitty_flags = 0;
    options->option_as_alt = 0;
    options->macos = TSVT_MACOS_DEFAULT;
    options->backspace_sends_bs = false;
    options->application_cursor_keys = false;
    options->application_keypad = false;
    options->ignore_keypad_with_num_lock = true;
    options->alt_sends_escape = true;
    options->modify_other_keys = false;
}

bool tsvt_key_options_of(tsvt_terminal terminal, tsvt_key_options *options)
{
    if (!options) return false;
    uint32_t words[9];
    if (!tsvtb_key_options_of(terminal, words, 9)) return false;
    options->size = sizeof(tsvt_key_options);
    options->kitty_flags = words[0];
    options->option_as_alt = words[1];
    options->macos = words[2] != 0;
    options->backspace_sends_bs = words[3] != 0;
    options->application_cursor_keys = words[4] != 0;
    options->application_keypad = words[5] != 0;
    options->ignore_keypad_with_num_lock = words[6] != 0;
    options->alt_sends_escape = words[7] != 0;
    options->modify_other_keys = words[8] != 0;
    return true;
}

static size_t key_encode(tsvt_terminal terminal, const tsvt_key_event *event, const uint32_t *win32, size_t win32_words,
                         uint8_t *out, size_t capacity)
{
    if (!event) return TSVT_FAILED_COUNT;
    uint32_t words[6];
    if (!key_event_words(event, words)) return TSVT_FAILED_COUNT;
    const uint8_t *text = event->text;
    size_t text_length = event->text_length;
    if (!text && text_length != 0) return TSVT_FAILED_COUNT;
    size_t out_length = out ? capacity : 0;
    if (ranges_overlap(text, text_length, out, out_length)) return TSVT_FAILED_COUNT;
    if (ranges_overlap((const uint8_t *)event, sizeof *event, out, out_length)) return TSVT_FAILED_COUNT;
    return tsvtb_key_encode(terminal, words, 6, win32, win32_words, text, text_length, out, out_length);
}

size_t tsvt_key_encode(tsvt_terminal terminal, const tsvt_key_event *event, uint8_t *out, size_t capacity)
{
    return key_encode(terminal, event, NULL, 0, out, capacity);
}

size_t tsvt_key_encode_win32(tsvt_terminal terminal, const tsvt_key_event *event, const tsvt_win32_key *native,
                             uint8_t *out, size_t capacity)
{
    tsvt_win32_key key = {0};
    if (native) {
        if (ranges_overlap((const uint8_t *)native, sizeof *native, out, out ? capacity : 0)) return TSVT_FAILED_COUNT;
        key = *native;
    }
    if (key.virtual_key > 255u || key.scan_code > 255u) return TSVT_FAILED_COUNT;
    uint32_t words[3] = {
        key.virtual_key,
        key.scan_code | (key.extended ? 1u << 16 : 0u),
        key.character | (key.has_character ? 1u << 16 : 0u),
    };
    return key_encode(terminal, event, words, 3, out, capacity);
}

size_t tsvt_key_encode_with(const tsvt_key_options *options, const tsvt_key_event *event, uint8_t *out,
                            size_t capacity)
{
    if (!event) return TSVT_FAILED_COUNT;
    tsvt_key_options o;
    tsvt_key_options_init(&o);
    if (options && !read_versioned(&o, sizeof o, options, FIELD_END(tsvt_key_options, modify_other_keys)))
        return TSVT_FAILED_COUNT;
    if (!key_options_valid(&o)) return TSVT_FAILED_COUNT;
    uint32_t option_words[9];
    uint32_t words[6];
    if (!key_event_words(event, words)) return TSVT_FAILED_COUNT;
    key_options_words(&o, option_words);
    const uint8_t *text = event->text;
    size_t text_length = event->text_length;
    if (!text && text_length != 0) return TSVT_FAILED_COUNT;
    size_t out_length = out ? capacity : 0;
    if (ranges_overlap(text, text_length, out, out_length)) return TSVT_FAILED_COUNT;
    if (ranges_overlap((const uint8_t *)event, sizeof *event, out, out_length)) return TSVT_FAILED_COUNT;
    if (options && ranges_overlap((const uint8_t *)options, options->size, out, out_length)) return TSVT_FAILED_COUNT;
    return tsvtb_key_encode_with(option_words, 9, words, 6, text, text_length, out, out_length);
}

bool tsvt_set_key_platform(tsvt_terminal terminal, uint32_t option_as_alt, bool macos)
{
    if (option_as_alt > 3u) return false;
    return tsvtb_set_key_platform(terminal, option_as_alt, macos);
}

uint32_t tsvt_mouse_events(tsvt_terminal terminal)
{
    uint64_t value = tsvtb_mouse_events(terminal);
    return value == TSVT_FAILED_INDEX ? TSVT_MOUSE_EVENTS_NONE : (uint32_t)value;
}

int32_t tsvt_mouse_shift_capture(tsvt_terminal terminal)
{
    int64_t value = tsvtb_mouse_shift_capture(terminal);
    return (int32_t)value;
}

uint32_t tsvt_mouse_shape(tsvt_terminal terminal)
{
    uint64_t value = tsvtb_mouse_shape(terminal);
    return value == TSVT_FAILED_INDEX ? TSVT_MOUSE_SHAPE_DEFAULT : (uint32_t)value;
}

size_t tsvt_mouse_encode(tsvt_terminal terminal, const tsvt_mouse_event *event, const tsvt_surface *surface,
                         uint8_t *out, size_t capacity)
{
    if (!event || !surface) return TSVT_FAILED_COUNT;
    if (surface->cell_width == 0 || surface->cell_height == 0) return TSVT_FAILED_COUNT;
    if (event->action > TSVT_MOUSE_LEAVE || event->button > TSVT_BUTTON_ELEVEN) return TSVT_FAILED_COUNT;
    if (event->modifiers > 7u || !finite(event->x) || !finite(event->y)) return TSVT_FAILED_COUNT;
    uint32_t words[4] = {event->action, event->button, event->modifiers, event->pressed ? 1u : 0u};
    double position[2] = {event->x, event->y};
    uint32_t size[8] = {
        surface->width, surface->height, surface->cell_width, surface->cell_height,
        surface->padding_top, surface->padding_right, surface->padding_bottom, surface->padding_left,
    };
    size_t out_length = out ? capacity : 0;
    if (ranges_overlap((const uint8_t *)event, sizeof *event, out, out_length)) return TSVT_FAILED_COUNT;
    if (ranges_overlap((const uint8_t *)surface, sizeof *surface, out, out_length)) return TSVT_FAILED_COUNT;
    return tsvtb_mouse_encode(terminal, words, 4, position, 2, size, 8, out, out_length);
}

size_t tsvt_focus_encode(tsvt_terminal terminal, bool gained, uint8_t *out, size_t capacity)
{
    return tsvtb_focus_encode(terminal, gained, out, out ? capacity : 0);
}

size_t tsvt_prompt_click_encode(tsvt_terminal terminal, const tsvt_point *at, uint8_t *out, size_t capacity)
{
    if (!at) return TSVT_FAILED_COUNT;
    size_t out_length = out ? capacity : 0;
    if (ranges_overlap((const uint8_t *)at, sizeof *at, out, out_length)) return TSVT_FAILED_COUNT;
    return tsvtb_prompt_click_encode(terminal, at->row, at->column, out, out_length);
}

size_t tsvt_paste_encode(tsvt_terminal terminal, const uint8_t *text, size_t length, uint8_t *out, size_t capacity)
{
    if (!text && length != 0) return TSVT_FAILED_COUNT;
    size_t out_length = out ? capacity : 0;
    if (ranges_overlap(text, text ? length : 0, out, out_length)) return TSVT_FAILED_COUNT;
    return tsvtb_paste_encode(terminal, text, text ? length : 0, out, out_length);
}

bool tsvt_paste_is_safe(const uint8_t *text, size_t length)
{
    if (!text && length != 0) return false;
    return tsvtb_paste_is_safe(text, text ? length : 0);
}

/* --- Text and selections --- */

void tsvt_format_options_init(tsvt_format_options *options)
{
    if (!options) return;
    options->size = sizeof(tsvt_format_options);
    options->kind = TSVT_FORMAT_PLAIN;
    options->extra = 0;
    options->unwrap = false;
    options->trim = true;
    options->selection = NULL;
    options->foreground = TSVT_NO_COLOR;
    options->background = TSVT_NO_COLOR;
}

size_t tsvt_format(tsvt_terminal terminal, const tsvt_format_options *options, uint8_t *out, size_t capacity)
{
    tsvt_format_options o;
    tsvt_format_options_init(&o);
    if (options && !read_versioned(&o, sizeof o, options, FIELD_END(tsvt_format_options, background)))
        return TSVT_FAILED_COUNT;
    if (o.kind > TSVT_FORMAT_HTML || (o.extra & ~(uint32_t)TSVT_FORMAT_EVERYTHING)) return TSVT_FAILED_COUNT;
    if (o.foreground != TSVT_NO_COLOR && o.foreground > 0xFFFFFFu) return TSVT_FAILED_COUNT;
    if (o.background != TSVT_NO_COLOR && o.background > 0xFFFFFFu) return TSVT_FAILED_COUNT;
    uint64_t params[14] = {0};
    params[0] = o.kind;
    params[1] = o.unwrap ? 1u : 0u;
    params[2] = o.trim ? 1u : 0u;
    if (o.selection) {
        params[3] = 1;
        params[4] = o.selection->start.row;
        params[5] = o.selection->start.column;
        params[6] = o.selection->end.row;
        params[7] = o.selection->end.column;
        params[8] = o.selection->rectangle ? 1u : 0u;
    }
    params[9] = o.extra;
    if (o.foreground != TSVT_NO_COLOR) {
        params[10] = 1;
        params[11] = o.foreground;
    }
    if (o.background != TSVT_NO_COLOR) {
        params[12] = 1;
        params[13] = o.background;
    }
    return tsvtb_format(terminal, params, 14, out, out ? capacity : 0);
}

/* Packs `[start_row, start_column, end_row, end_column, rectangle]` of a selection. */
static void selection_words(const tsvt_selection *s, uint64_t words[5])
{
    words[0] = s->start.row;
    words[1] = s->start.column;
    words[2] = s->end.row;
    words[3] = s->end.column;
    words[4] = s->rectangle ? 1u : 0u;
}

static void selection_from_words(const uint64_t words[5], tsvt_selection *s)
{
    s->start.row = words[0];
    s->start.column = words[1];
    s->end.row = words[2];
    s->end.column = words[3];
    s->rectangle = words[4] != 0;
}

bool tsvt_select_word(tsvt_terminal terminal, uint64_t row, uint64_t column, const uint32_t *boundaries,
                      size_t boundary_count, tsvt_selection *selection)
{
    if (!selection || (!boundaries && boundary_count != 0)) return false;
    uint64_t at[2] = {row, column};
    uint64_t words[5] = {0};
    bool use_default = boundaries == NULL;
    if (!tsvtb_select_word(terminal, at, 2, boundaries, boundary_count, use_default, words, 5))
        return false;
    selection_from_words(words, selection);
    return true;
}

bool tsvt_select_word_between(tsvt_terminal terminal, const tsvt_point *from, const tsvt_point *to,
                              const uint32_t *boundaries, size_t boundary_count, tsvt_selection *selection)
{
    if (!from || !to || !selection || (!boundaries && boundary_count != 0)) return false;
    uint64_t a[2] = {from->row, from->column};
    uint64_t b[2] = {to->row, to->column};
    uint64_t words[5] = {0};
    bool use_default = boundaries == NULL;
    if (!tsvtb_select_word_between(terminal, a, 2, b, 2, boundaries, boundary_count, use_default,
                                   words, 5))
        return false;
    selection_from_words(words, selection);
    return true;
}

bool tsvt_select_line(tsvt_terminal terminal, uint64_t row, uint64_t column, bool trim, tsvt_selection *selection)
{
    if (!selection) return false;
    uint64_t at[3] = {row, column, trim ? 1u : 0u};
    uint64_t words[5] = {0};
    if (!tsvtb_select_line(terminal, at, 3, words, 5)) return false;
    selection_from_words(words, selection);
    return true;
}

bool tsvt_select_output(tsvt_terminal terminal, uint64_t row, uint64_t column, tsvt_selection *selection)
{
    if (!selection) return false;
    uint64_t at[2] = {row, column};
    uint64_t words[5] = {0};
    if (!tsvtb_select_output(terminal, at, 2, words, 5)) return false;
    selection_from_words(words, selection);
    return true;
}

bool tsvt_select_all(tsvt_terminal terminal, tsvt_selection *selection)
{
    if (!selection) return false;
    uint64_t words[5] = {0};
    if (!tsvtb_select_all(terminal, words, 5)) return false;
    selection_from_words(words, selection);
    return true;
}

bool tsvt_selection_adjust(tsvt_terminal terminal, tsvt_selection *selection, uint32_t step)
{
    if (!selection || step > TSVT_STEP_LINE_END) return false;
    uint64_t words[5];
    selection_words(selection, words);
    if (!tsvtb_selection_adjust(terminal, words, 5, step)) return false;
    selection_from_words(words, selection);
    return true;
}

uint32_t tsvt_selection_order(const tsvt_selection *selection)
{
    if (!selection) return TSVT_ORDER_FORWARD;
    uint64_t words[5];
    selection_words(selection, words);
    return tsvtb_selection_order(words, 5);
}

bool tsvt_selection_columns(tsvt_terminal terminal, const tsvt_selection *selection, uint64_t row,
                            uint64_t *first, uint64_t *last)
{
    if (!selection) return false;
    uint64_t words[5];
    selection_words(selection, words);
    uint64_t range[2] = {0, 0};
    if (!tsvtb_selection_columns(terminal, words, 5, row, range, 2)) return false;
    if (first) *first = range[0];
    if (last) *last = range[1];
    return true;
}

void tsvt_gesture_options_init(tsvt_gesture_options *options)
{
    if (!options) return;
    options->size = sizeof(tsvt_gesture_options);
    options->repeat_interval_ns = 500000000u;
    options->repeat_distance = 5.0;
    options->granularity[0] = TSVT_SELECT_CELL;
    options->granularity[1] = TSVT_SELECT_WORD;
    options->granularity[2] = TSVT_SELECT_LINE;
    options->boundaries = NULL;
    options->boundary_count = 0;
    options->cell_width = 0;
    options->padding_left = 0;
    options->height = 0.0;
}

bool tsvt_gesture_set_options(tsvt_terminal terminal, const tsvt_gesture_options *options)
{
    if (!options) return false;
    tsvt_gesture_options o;
    tsvt_gesture_options_init(&o);
    if (!read_versioned(&o, sizeof o, options, FIELD_END(tsvt_gesture_options, height))) return false;
    for (size_t i = 0; i < 3; i++) {
        if (o.granularity[i] > TSVT_SELECT_OUTPUT) return false;
    }
    if (o.boundaries && o.boundary_count > 256) return false;
    if (!o.boundaries && o.boundary_count != 0) return false;
    if (o.cell_width == 0 || !finite(o.repeat_distance) || o.repeat_distance < 0) return false;
    if (!finite(o.height) || o.height < 0) return false;
    uint64_t params[7] = {
        o.repeat_interval_ns, o.granularity[0], o.granularity[1], o.granularity[2],
        o.cell_width, o.padding_left, o.boundaries ? 0u : 1u,
    };
    double sizes[2] = {o.repeat_distance, o.height};
    return tsvtb_gesture_set(terminal, params, 7, o.boundaries, o.boundaries ? o.boundary_count : 0, sizes, 2);
}

bool tsvt_gesture_press(tsvt_terminal terminal, uint64_t time_ns, const tsvt_point *at, double x, double y,
                        tsvt_selection *selection)
{
    if (!at || !selection || !finite(x) || !finite(y)) return false;
    uint64_t where[2] = {at->row, at->column};
    double position[2] = {x, y};
    uint64_t words[5] = {0};
    if (!tsvtb_gesture_press(terminal, time_ns, where, 2, position, 2, words, 5)) return false;
    selection_from_words(words, selection);
    return true;
}

bool tsvt_gesture_drag(tsvt_terminal terminal, const tsvt_point *at, double x, double y, bool rectangle,
                       tsvt_selection *selection)
{
    if (!at || !selection || !finite(x) || !finite(y)) return false;
    uint64_t where[3] = {at->row, at->column, rectangle ? 1u : 0u};
    double position[2] = {x, y};
    uint64_t words[5] = {0};
    if (!tsvtb_gesture_drag(terminal, where, 3, position, 2, words, 5)) return false;
    selection_from_words(words, selection);
    return true;
}

bool tsvt_gesture_release(tsvt_terminal terminal, const tsvt_point *at)
{
    uint64_t where[2] = {at ? at->row : 0, at ? at->column : 0};
    return tsvtb_gesture_release(terminal, at != NULL, where, 2);
}

int64_t tsvt_gesture_autoscroll(tsvt_terminal terminal)
{
    return tsvtb_gesture_autoscroll(terminal);
}

bool tsvt_gesture_reset(tsvt_terminal terminal)
{
    return tsvtb_gesture_reset(terminal);
}

bool tsvt_search_start(tsvt_terminal terminal, const uint8_t *text, size_t length)
{
    if (!text && length != 0) return false;
    return tsvtb_search_start(terminal, text, text ? length : 0);
}

bool tsvt_search_stop(tsvt_terminal terminal)
{
    return tsvtb_search_stop(terminal);
}

bool tsvt_search_update(tsvt_terminal terminal)
{
    return tsvtb_search_update(terminal);
}

bool tsvt_search_step(tsvt_terminal terminal, uint64_t rows)
{
    return tsvtb_search_step(terminal, rows);
}

size_t tsvt_search_count(tsvt_terminal terminal)
{
    return tsvtb_search_count(terminal);
}

/* Writes the start and end of a match from its four words. */
static void match_from_words(const uint64_t words[4], tsvt_selection *match)
{
    match->start.row = words[0];
    match->start.column = words[1];
    match->end.row = words[2];
    match->end.column = words[3];
    match->rectangle = false;
}

bool tsvt_search_match(tsvt_terminal terminal, size_t index, tsvt_selection *match)
{
    uint64_t words[4] = {0};
    if (!tsvtb_search_match(terminal, index, words, 4)) return false;
    if (match) match_from_words(words, match);
    return true;
}

bool tsvt_search_next(tsvt_terminal terminal, tsvt_selection *match)
{
    uint64_t words[4] = {0};
    if (!tsvtb_search_next(terminal, words, 4)) return false;
    if (match) match_from_words(words, match);
    return true;
}

bool tsvt_search_previous(tsvt_terminal terminal, tsvt_selection *match)
{
    uint64_t words[4] = {0};
    if (!tsvtb_search_previous(terminal, words, 4)) return false;
    if (match) match_from_words(words, match);
    return true;
}

/* --- Images --- */

uint64_t tsvt_images_revision(tsvt_terminal terminal)
{
    return tsvtb_images_revision(terminal);
}

/* The placements of the screen, or with `row` what the placeholder cells of that row show. */
static size_t image_words(tsvt_terminal terminal, const uint64_t *row, int64_t *words, size_t count)
{
    return row ? tsvtb_placeholder_images(terminal, *row, words, count) : tsvtb_images(terminal, words, count);
}

static size_t image_placements(tsvt_terminal terminal, const uint64_t *row, tsvt_image_placement *placements, size_t capacity)
{
    size_t count = image_words(terminal, row, NULL, 0);
    if (count == TSVT_FAILED_COUNT || count == 0 || !placements || count > capacity) return count;
    int64_t *words = malloc(count * 16 * sizeof(int64_t));
    if (!words) return TSVT_FAILED_COUNT;
    size_t now = image_words(terminal, row, words, count * 16);
    if (now == TSVT_FAILED_COUNT || now > count) {
        free(words);
        /* Another thread used the handle in between and added images: begin again. */
        return now == TSVT_FAILED_COUNT ? now : image_placements(terminal, row, placements, capacity);
    }
    for (size_t i = 0; i < now; i++) {
        const int64_t *w = words + i * 16;
        tsvt_image_placement *p = placements + i;
        p->image_id = (uint32_t)w[0];
        p->placement_id = (uint32_t)w[1];
        p->column = w[2];
        p->row = w[3];
        p->columns = (uint32_t)w[4];
        p->rows = (uint32_t)w[5];
        p->x_offset = (uint32_t)w[6];
        p->y_offset = (uint32_t)w[7];
        p->width = (uint32_t)w[8];
        p->height = (uint32_t)w[9];
        p->source_x = (uint32_t)w[10];
        p->source_y = (uint32_t)w[11];
        p->source_width = (uint32_t)w[12];
        p->source_height = (uint32_t)w[13];
        p->z = (int32_t)w[14];
        p->by_placeholders = w[15] != 0;
    }
    free(words);
    return now;
}

size_t tsvt_images(tsvt_terminal terminal, tsvt_image_placement *placements, size_t capacity)
{
    return image_placements(terminal, NULL, placements, capacity);
}

size_t tsvt_placeholder_images(tsvt_terminal terminal, uint64_t row, tsvt_image_placement *placements, size_t capacity)
{
    return image_placements(terminal, &row, placements, capacity);
}

bool tsvt_image_info(tsvt_terminal terminal, uint32_t image_id, tsvt_image *image)
{
    uint64_t words[4] = {0};
    if (!tsvtb_image_info(terminal, image_id, words, 4)) return false;
    if (!image) return true;
    image->width = (uint32_t)words[0];
    image->height = (uint32_t)words[1];
    image->channels = (uint32_t)words[2];
    image->revision = words[3];
    return true;
}

size_t tsvt_image_pixels(tsvt_terminal terminal, uint32_t image_id, uint8_t *out, size_t capacity)
{
    return tsvtb_image_pixels(terminal, image_id, out, out ? capacity : 0);
}

bool tsvt_images_tick(tsvt_terminal terminal, uint64_t now_ms, uint64_t *next_ms)
{
    uint64_t next = TSVT_FAILED_INDEX;
    bool changed = tsvtb_tick_images(terminal, now_ms, &next, 1);
    if (next_ms) *next_ms = next;
    return changed;
}

bool tsvt_answer_image_file(tsvt_terminal terminal, const uint8_t *data, size_t length)
{
    if (!data && length != 0) return false;
    return tsvtb_answer_image_file(terminal, data, length, data == NULL);
}

/* --- Notifications --- */

bool tsvt_notification_activated(tsvt_terminal terminal, const uint8_t *id, size_t length, uint32_t button)
{
    if (!id && length != 0) return false;
    return tsvtb_notification_reply(terminal, id, length, button, false);
}

bool tsvt_notification_closed(tsvt_terminal terminal, const uint8_t *id, size_t length)
{
    if (!id && length != 0) return false;
    return tsvtb_notification_reply(terminal, id, length, 0, true);
}

/* --- Clipboard, and drag and drop --- */

bool tsvt_answer_clipboard(tsvt_terminal terminal, uint8_t clipboard, uint8_t end, const uint8_t *text,
                           size_t length)
{
    if (end > 1 || (!text && length != 0)) return false;
    return tsvtb_answer_clipboard(terminal, clipboard, end, text, text ? length : 0);
}

bool tsvt_finish_clipboard_write(tsvt_terminal terminal, uint32_t request, uint32_t result, bool remember)
{
    if (result > TSVT_CLIPBOARD_FAILED) return false;
    return tsvtb_finish_write(terminal, request, result, remember);
}

bool tsvt_add_clipboard_data(tsvt_terminal terminal, uint32_t request, const uint8_t *mime, size_t mime_length,
                             const uint8_t *data, size_t length)
{
    if (!mime || (!data && length != 0)) return false;
    return tsvtb_add_clipboard_data(terminal, request, mime, mime_length, data, data ? length : 0, data != NULL);
}

bool tsvt_finish_clipboard_read(tsvt_terminal terminal, uint32_t request, uint32_t result, bool remember)
{
    if (result > TSVT_CLIPBOARD_FAILED) return false;
    return tsvtb_finish_read(terminal, request, result, remember);
}

bool tsvt_drag_move(tsvt_terminal terminal, const tsvt_drag *drag, const uint8_t *mime_types, size_t length)
{
    if (!drag || (!mime_types && length != 0)) return false;
    int64_t params[6] = {
        drag->column, drag->row, drag->x, drag->y, drag->allow_copy ? 1 : 0, drag->allow_move ? 1 : 0,
    };
    return tsvtb_drag_move(terminal, params, 6, mime_types, mime_types ? length : 0);
}

bool tsvt_drag_leave(tsvt_terminal terminal)
{
    return tsvtb_drag_leave(terminal);
}

uint32_t tsvt_drag_accepted(tsvt_terminal terminal)
{
    uint64_t value = tsvtb_drag_accepted(terminal);
    return value == TSVT_FAILED_INDEX ? 0 : (uint32_t)value;
}

bool tsvt_drag_add(tsvt_terminal terminal, const uint8_t *mime, size_t mime_length, const uint8_t *data,
                   size_t length)
{
    if (!mime || (!data && length != 0)) return false;
    return tsvtb_drag_add(terminal, mime, mime_length, data, data ? length : 0);
}

bool tsvt_drag_drop(tsvt_terminal terminal, const tsvt_drag *drag)
{
    if (!drag) return false;
    int64_t params[6] = {
        drag->column, drag->row, drag->x, drag->y, drag->allow_copy ? 1 : 0, drag->allow_move ? 1 : 0,
    };
    return tsvtb_drag_drop(terminal, params, 6);
}

/* --- Snapshots --- */

size_t tsvt_snapshot(tsvt_terminal terminal, uint8_t *out, size_t capacity)
{
    return tsvtb_snapshot(terminal, false, out, out ? capacity : 0);
}

size_t tsvt_snapshot_with_images(tsvt_terminal terminal, uint8_t *out, size_t capacity)
{
    return tsvtb_snapshot(terminal, true, out, out ? capacity : 0);
}

bool tsvt_restore(tsvt_terminal terminal, const uint8_t *data, size_t length)
{
    if (!data && length != 0) return false;
    return tsvtb_restore(terminal, data, data ? length : 0);
}

/* --- Unicode --- */

uint32_t tsvt_codepoint_width(uint32_t codepoint)
{
    return tsvtb_codepoint_width(codepoint);
}
