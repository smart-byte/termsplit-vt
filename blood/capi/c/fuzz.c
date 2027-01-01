/*
 * Random calls into the C interface. Every call gets random arguments, including null pointers,
 * zero and oversized lengths, and invalid handles, so that the sanitizers see the edge cases.
 * Usage: fuzz [SEED [ITERATIONS]]. Exits with 0 when the run ends without a sanitizer report.
 */
#include "tsvt.h"

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum { POOL = 4, BUFFER = 4096 };

static uint64_t state;

static uint64_t rnd(void)
{
    state ^= state << 13;
    state ^= state >> 7;
    state ^= state << 17;
    return state;
}

static uint64_t below(uint64_t n) { return n == 0 ? 0 : rnd() % n; }

/* Fills `buf` with bytes that are often escape sequence parts. */
static size_t fill_text(uint8_t *buf, size_t capacity)
{
    static const uint8_t parts[] = {0x1b, '[', ']', ';', '?', 'P', '\\', '\a', '\r', '\n', '0', '1',
                                    '9', '5', '2', 'c', 'Y', '=', '#', '_', 'G', 'x', 0x9c, 0x90};
    size_t n = (size_t)below(capacity + 1);
    for (size_t i = 0; i < n; i++) {
        buf[i] = below(3) == 0 ? (uint8_t)rnd() : parts[below(sizeof parts)];
    }
    return n;
}

static tsvt_terminal pick(tsvt_terminal *pool)
{
    uint64_t k = below(POOL + 1);
    return k == POOL ? (tsvt_terminal)0 : pool[k];
}

static uint8_t buffer[BUFFER];
static uint8_t out[BUFFER];

/* Calls for the functions that the cases above leave out. */
static void step_rest(tsvt_terminal t, uint64_t op)
{
    uint8_t text[64];
    tsvt_selection sel = {0};
    uint32_t number = (uint32_t)rnd();
    switch (op) {
    case 34:
        tsvt_version();
        tsvt_unicode_version();
        tsvt_codepoint_width(number);
        break;
    case 35:
        tsvt_mode(t, (uint32_t)below(3000), below(2) == 0);
        tsvt_set_visible(t, below(2) == 0);
        tsvt_set_color_scheme(t, (uint32_t)below(4));
        break;
    case 36: {
        uint32_t rgb = 0;
        tsvt_color(t, (uint32_t)below(300), &rgb);
        tsvt_replaced_color(t, (uint32_t)below(300), &rgb);
        tsvt_set_default_color(t, (uint32_t)below(300), below(4) == 0 ? TSVT_NO_COLOR : number);
        break;
    }
    case 37: {
        uint32_t palette[TSVT_PALETTE_SIZE];
        const uint32_t mask = below(10) == 0 ? 0xFFFFFFFFu : 0xFFFFFFu;
        for (unsigned i = 0; i < TSVT_PALETTE_SIZE; i++)
            palette[i] = below(8) == 0 ? TSVT_NO_COLOR : (uint32_t)rnd() & mask;
        tsvt_set_palette(t, below(10) == 0 ? NULL : palette);
        break;
    }
    case 38: {
        size_t n = fill_text(text, sizeof text);
        tsvt_set_text(t, (uint32_t)below(4), text, n);
        break;
    }
    case 39: {
        uint16_t features[40];
        for (unsigned i = 0; i < 40; i++) features[i] = (uint16_t)rnd();
        tsvt_set_device(t, (uint16_t)below(70), features, (size_t)below(40), (uint16_t)rnd(), (uint16_t)rnd(), number);
        break;
    }
    case 40:
        tsvt_mouse_events(t);
        tsvt_mouse_shift_capture(t);
        tsvt_mouse_shape(t);
        break;
    case 41: {
        tsvt_key_options o;
        tsvt_key_options_init(&o);
        o.kitty_flags = (uint32_t)below(40);
        o.option_as_alt = (uint32_t)below(5);
        tsvt_key_options_of(t, &o);
        tsvt_key_event e;
        memset(&e, 0, sizeof e);
        e.key = (uint32_t)below(200);
        e.action = (uint32_t)below(4);
        tsvt_key_encode_with(&o, &e, out, (size_t)below(BUFFER + 1));
        tsvt_key_encode_with(NULL, &e, out, below(16));
        e.modifiers = (uint32_t)below(1024);
        tsvt_win32_key native = {
            .virtual_key = (uint16_t)below(300),
            .scan_code = (uint16_t)below(300),
            .extended = below(2) == 0,
            .has_character = below(2) == 0,
            .character = (uint16_t)below(0x10000),
        };
        tsvt_key_encode_win32(t, &e, below(4) == 0 ? NULL : &native, out, (size_t)below(64));
        tsvt_key_encode(t, &e, out, (size_t)below(64));
        tsvt_set_key_platform(t, (uint32_t)below(5), below(2) == 0);
        break;
    }
    case 42:
        tsvt_scrollback_rows(t);
        tsvt_first_row(t);
        tsvt_resizes(t);
        tsvt_prompt_above(t, below(60));
        tsvt_prompt_below(t, below(60));
        tsvt_prompt_click_encode(t, &(tsvt_point){below(60), below(60)}, out, below(100));
        tsvt_is_alternate(t);
        tsvt_rows_moved(t);
        tsvt_row_changed(t, below(50));
        tsvt_row_flags(t, below(50), (uint32_t *)&number);
        break;
    case 43: {
        tsvt_extra_cursor cursors[4];
        tsvt_extra_cursors(t, cursors, below(5));
        tsvt_extra_cursor_color text;
        tsvt_extra_cursor_color cursor_color;
        tsvt_extra_cursor_colors(t, below(2) ? &text : NULL, below(2) ? &cursor_color : NULL);
        tsvt_gesture_reset(t);
        break;
    }
    case 44:
        tsvt_images_revision(t);
        tsvt_image_info(t, (uint32_t)below(4), &(tsvt_image){0});
        tsvt_image_pixels(t, (uint32_t)below(4), out, below(BUFFER + 1));
        break;
    case 45:
        tsvt_search_stop(t);
        tsvt_search_count(t);
        tsvt_search_match(t, below(4), &sel);
        tsvt_search_next(t, &sel);
        tsvt_search_previous(t, &sel);
        break;
    case 46: {
        tsvt_selection s2 = { { below(40), below(300) }, { below(40), below(300) }, below(2) == 0 };
        tsvt_selection_order(&s2);
        uint64_t first = 0, last = 0;
        tsvt_selection_columns(t, &s2, below(40), &first, &last);
        tsvt_select_output(t, below(40), below(300), &sel);
        break;
    }
    case 47:
        tsvt_set_cell_size(t, (uint32_t)below(40), (uint32_t)below(60));
        break;
    default:
        break;
    }
}

static void step(tsvt_terminal *pool)
{
    tsvt_terminal t = pick(pool);
    uint64_t op = below(34 + 15);
    tsvt_selection gsel = {0};
    switch (op) {
    case 0: {
        size_t n = fill_text(buffer, sizeof buffer);
        tsvt_write(t, below(20) == 0 ? NULL : buffer, n);
        break;
    }
    case 1: {
        uint32_t kind = (uint32_t)rnd();
        tsvt_next_event(t, &kind, out, (size_t)below(BUFFER + 1));
        break;
    }
    case 2:
        tsvt_take_replies(t, out, (size_t)below(BUFFER + 1));
        break;
    case 3: {
        tsvt_cell cells[64];
        tsvt_read_row(t, below(40), cells, below(65));
        break;
    }
    case 4:
        if (below(2)) {
            tsvt_resize(t, below(300), below(100));
        } else {
            tsvt_point points[3] = {{below(100), below(300)}, {below(20), below(10)}, {UINT64_MAX - below(2), UINT64_MAX}};
            tsvt_resize_with_points(t, below(300), below(100), points, (size_t)below(4));
        }
        break;
    case 5: {
        tsvt_key_event e;
        memset(&e, 0, sizeof e);
        e.key = (uint32_t)below(200);
        e.action = (uint32_t)below(4);
        e.modifiers = (uint32_t)rnd();
        tsvt_key_encode(t, &e, out, (size_t)below(BUFFER + 1));
        break;
    }
    case 6: {
        tsvt_mouse_event m;
        memset(&m, 0, sizeof m);
        m.action = (uint32_t)below(5);
        m.button = (uint32_t)below(12);
        m.x = (double)below(2000) - 500.0;
        m.y = (double)below(2000) - 500.0;
        tsvt_surface s;
        memset(&s, 0, sizeof s);
        s.width = (uint32_t)below(3000);
        s.height = (uint32_t)below(3000);
        s.cell_width = (uint32_t)below(40);
        s.cell_height = (uint32_t)below(60);
        tsvt_mouse_encode(t, &m, &s, out, (size_t)below(BUFFER + 1));
        break;
    }
    case 7: {
        tsvt_selection sel = {0};
        if (below(2) == 0) {
            tsvt_select_word(t, below(40), below(300), NULL, 0, &sel);
        } else {
            tsvt_select_all(t, &sel);
            tsvt_selection_adjust(t, &sel, (uint32_t)below(12));
        }
        break;
    }
    case 8: {
        size_t n = fill_text(buffer, 32);
        tsvt_search_start(t, buffer, n);
        tsvt_search_update(t);
        tsvt_search_step(t, below(100));
        tsvt_selection m;
        tsvt_search_match(t, below(10), &m);
        break;
    }
    case 9:
        tsvt_format(t, NULL, out, (size_t)below(BUFFER + 1));
        break;
    case 10: {
        tsvt_format_options o;
        tsvt_format_options_init(&o);
        o.kind = (uint32_t)below(4);
        o.trim = below(2) == 0;
        tsvt_format(t, &o, out, (size_t)below(BUFFER + 1));
        break;
    }
    case 11: {
        size_t n = fill_text(buffer, 64);
        tsvt_paste_encode(t, buffer, n, out, (size_t)below(BUFFER + 1));
        break;
    }
    case 12: {
        size_t n = fill_text(buffer, 64);
        tsvt_answer_clipboard(t, (uint8_t)below(3), (uint8_t)below(3), buffer, n);
        break;
    }
    case 13:
        tsvt_answer_image_file(t, below(4) ? buffer : NULL, (size_t)below(64));
        tsvt_finish_clipboard_write(t, (uint32_t)below(4), (uint32_t)below(6), below(2) == 0);
        tsvt_set_notifications(t, (uint32_t)below(300));
        tsvt_set_unknown_sequences(t, (size_t)below(100));
        tsvt_set_resize_pulls_scrollback(t, below(2) == 0);
        if (below(2)) tsvt_notification_activated(t, below(4) ? buffer : NULL, (size_t)below(9), (uint32_t)below(3));
        else tsvt_notification_closed(t, below(4) ? buffer : NULL, (size_t)below(9));
        break;
    case 14: {
        size_t n = fill_text(buffer, 16);
        tsvt_add_clipboard_data(t, (uint32_t)below(4), buffer, n, buffer, below(20));
        tsvt_finish_clipboard_read(t, (uint32_t)below(4), (uint32_t)below(6), below(2) == 0);
        break;
    }
    case 15: {
        tsvt_drag d;
        memset(&d, 0, sizeof d);
        d.column = (uint32_t)below(40);
        d.row = (uint32_t)below(40);
        d.x = (int32_t)below(400) - 100;
        d.y = (int32_t)below(400) - 100;
        d.allow_copy = below(2) == 0;
        d.allow_move = below(2) == 0;
        size_t n = fill_text(buffer, 40);
        tsvt_drag_move(t, &d, buffer, n);
        tsvt_drag_accepted(t);
        size_t m = fill_text(buffer, 16);
        tsvt_drag_add(t, buffer, m, buffer, below(20));
        tsvt_drag_drop(t, &d);
        tsvt_drag_leave(t);
        break;
    }
    case 16:
        tsvt_gesture_press(t, below(1000), NULL, (double)below(500), (double)below(500), &gsel);
        tsvt_gesture_drag(t, NULL, (double)below(500), (double)below(500), below(2) == 0, NULL);
        tsvt_gesture_release(t, NULL);
        tsvt_gesture_autoscroll(t);
        break;
    case 17: {
        tsvt_gesture_options g;
        tsvt_gesture_options_init(&g);
        g.cell_width = (uint32_t)below(30);
        g.height = (uint32_t)below(60);
        g.granularity[0] = (uint32_t)below(5);
        tsvt_gesture_set_options(t, &g);
        break;
    }
    case 18: {
        size_t n = fill_text(buffer, 32);
        tsvt_parse_color(buffer, n, (uint32_t *)out);
        break;
    }
    case 19:
        tsvt_set_default_color(t, (uint32_t)below(300), (uint32_t)rnd());
        break;
    case 20:
        tsvt_images(t, NULL, 0);
        tsvt_images_tick(t, rnd(), NULL);
        break;
    case 21: {
        tsvt_image_placement pl[4];
        tsvt_images(t, pl, below(5));
        break;
    }
    case 22: {
        size_t n = (size_t)below(BUFFER + 1);
        if (below(2) == 0) tsvt_snapshot(t, out, n);
        else tsvt_snapshot_with_images(t, out, n);
        break;
    }
    case 23: {
        size_t n = fill_text(buffer, BUFFER);
        tsvt_restore(t, buffer, n);
        break;
    }
    case 24:
        if (below(3) == 0) tsvt_clear_scrollback(t);
        else tsvt_compact_scrollback(t);
        break;
    case 25:
        tsvt_reset(t);
        break;
    case 26: {
        tsvt_point at = {below(40), below(300)};
        tsvt_selection sel = {0};
        tsvt_select_word_between(t, &at, &at, NULL, 0, &sel);
        tsvt_select_line(t, below(40), below(300), below(2) == 0, &sel);
        break;
    }
    case 27:
        tsvt_row_grapheme(t, below(40), below(300), (uint32_t *)out, below(16));
        tsvt_working_directory(t, out, below(BUFFER));
        tsvt_title(t, out, below(BUFFER));
        break;
    case 28: {
        tsvt_link(t, (uint32_t)below(10), out, below(BUFFER));
        tsvt_image_placement pl[4];
        tsvt_placeholder_images(t, below(40), pl, below(5));
        break;
    }
    case 29:
        tsvt_set_capabilities(t, (uint32_t)below(32));
        tsvt_set_key_platform(t, (uint32_t)below(4), below(2) == 0);
        break;
    case 30: {
        tsvt_config c;
        tsvt_config_init(&c);
        c.cols = below(200);
        c.rows = below(80);
        c.scrollback_rows = below(2000);
        c.graphics_bytes = below(3) == 0 ? 1 << 16 : 0;
        if (below(4) == 0) {
            uint64_t k = below(POOL);
            tsvt_free(pool[k]);
            pool[k] = tsvt_new(&c);
        }
        break;
    }
    case 31:
        if (below(8) == 0) {
            tsvt_free(t);
            if (t) {
                for (int i = 0; i < POOL; i++) {
                    if (pool[i] == t) pool[i] = (tsvt_terminal)0;
                }
            }
        }
        break;
    case 32:
        tsvt_focus_encode(t, below(2) == 0, out, below(16));
        tsvt_paste_is_safe(buffer, fill_text(buffer, 40));
        break;
    case 33: {
        uint32_t cols = 0, rows = 0;
        tsvt_size(t, &cols, &rows);
        tsvt_update(t);
        tsvt_mark_drawn(t);
        tsvt_row_revision(t, below(50));
        tsvt_cursor(t, &cols, &rows, &rows);
        break;
    }
    default:
        step_rest(t, op);
        break;
    }
}

int main(int argc, char **argv)
{
    uint64_t seed = argc > 1 ? strtoull(argv[1], NULL, 10) : 1;
    unsigned long iterations = argc > 2 ? strtoul(argv[2], NULL, 10) : 100000;
    state = seed * 0x9E3779B97F4A7C15ull + 1;
    tsvt_terminal pool[POOL];
    for (int i = 0; i < POOL; i++) {
        tsvt_config c;
        tsvt_config_init(&c);
        c.cols = 20 + (uint64_t)i * 7;
        c.rows = 5 + (uint64_t)i;
        c.scrollback_rows = 50;
        c.graphics_bytes = i == 0 ? 1 << 16 : 0;
        pool[i] = tsvt_new(&c);
    }
    for (unsigned long i = 0; i < iterations; i++) {
        step(pool);
    }
    for (int i = 0; i < POOL; i++) {
        tsvt_free(pool[i]);
    }
    printf("fuzz: seed %llu, %lu iterations, no sanitizer report\n", (unsigned long long)seed, iterations);
    return 0;
}
