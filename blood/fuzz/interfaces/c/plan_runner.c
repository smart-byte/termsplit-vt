/*
 * Runs the plans of the terminal fuzzer through the C interface of the engine.
 *
 *   plan_runner [--state] PLAN...
 *
 * Without --state every step of a plan runs (except encode and call, which the C fuzzer covers),
 * after each step the public API is checked: the cursor and the cells of every row stay inside
 * the screen, wide characters have their second half, a snapshot restores into a fresh terminal
 * and comes back as the same bytes, damaged snapshots are refused or give a working terminal.
 * Prints "PLAN: ok" or "PLAN: KIND step N: detail" for each plan; exit 0 when all pass, 3 when a
 * check fails, 2 when a plan does not read.
 *
 * With --state only the calls that every interface has take part (write, resize, reset, clear
 * the scrollback), events are off, and the snapshot of the final state is printed in lowercase hex,
 * one line per plan. The fuzzer's `state` command and the browser module print the same line for
 * the same plan. The other steps are ignored, as the fuzzer's `state` command ignores them.
 */
#include "tsvt.h"

#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum { EVENT_QUEUE_CHECK = 1024 + 64, REPLY_LIMIT = (1 << 20) + (1 << 16), MAX_TOKENS = 8 };

typedef struct {
    uint64_t cols, rows, scrollback, graphics;
    int events;
    tsvt_terminal t;
    tsvt_config config;
    int state_mode;
    const char *fail_kind;
    char detail[256];
    unsigned long step;
    unsigned long skipped;
} Run;

static int fail(Run *r, const char *kind, const char *detail)
{
    if (!r->fail_kind) {
        r->fail_kind = kind;
        snprintf(r->detail, sizeof r->detail, "%s", detail);
    }
    return 0;
}

/* Takes every reply that is waiting and returns how many bytes there were. */
static size_t take_replies(Run *r)
{
    uint8_t buf[4096];
    size_t total = 0;
    for (;;) {
        size_t n = tsvt_take_replies(r->t, buf, sizeof buf);
        if (n == SIZE_MAX) { fail(r, "invalid_handle", "take_replies"); return total; }
        if (n == 0) return total;
        total += n;
        if (total > REPLY_LIMIT) { fail(r, "reply_limit", "more replies waiting than the engine keeps"); return total; }
    }
}

/* Drains the events; returns how many there were. Clipboard queries are refused, other events
 * need no answer here. */
static size_t drain_events(Run *r)
{
    static const uint8_t refuse[1] = {0};
    size_t count = 0;
    uint8_t *buf = malloc(4096);
    size_t cap = 4096;
    for (;;) {
        uint32_t kind = 0;
        size_t n = tsvt_next_event(r->t, &kind, buf, cap);
        if (n == SIZE_MAX) { fail(r, "invalid_handle", "next_event"); break; }
        if (kind == TSVT_EVENT_NONE) break;
        if (n > cap) {
            buf = realloc(buf, n);
            cap = n;
            n = tsvt_next_event(r->t, &kind, buf, cap);
            if (kind == TSVT_EVENT_NONE || n > cap) { fail(r, "event_payload", "payload changed size"); break; }
        }
        count++;
        if (kind == TSVT_EVENT_CLIPBOARD_QUERY && n >= 2) {
            static const char names[] = "cps";
            tsvt_answer_clipboard(r->t, (uint8_t)names[buf[0] % 3], buf[1], refuse, 0);
        }
        if (count > EVENT_QUEUE_CHECK) { fail(r, "event_queue_limit", "events waiting"); break; }
    }
    free(buf);
    return count;
}

static int feed(Run *r, const uint8_t *data, size_t n)
{
    size_t at = 0;
    while (at < n) {
        size_t used = tsvt_write(r->t, data + at, n - at);
        if (used == SIZE_MAX || used > n - at) {
            fail(r, "write_overreports", "write returned more than it was given");
            return 0;
        }
        at += used;
        if (r->state_mode) {
            take_replies(r);
            if (!r->fail_kind && used == 0) { fail(r, "write_stalled", "no progress"); return 0; }
            continue;
        }
        size_t events = drain_events(r);
        size_t replies = take_replies(r);
        if (r->fail_kind) return 0;
        if (used == 0 && events == 0 && replies == 0 && at < n) {
            fail(r, "write_stalled", "no progress with nothing to drain");
            return 0;
        }
    }
    return 1;
}

static int snapshot_of(tsvt_terminal t, uint8_t **buf, size_t *len)
{
    size_t cap = 1 << 16;
    uint8_t *b = malloc(cap);
    size_t n = tsvt_snapshot_with_images(t, b, cap);
    if (n == SIZE_MAX) { free(b); return 0; }
    if (n > cap) {
        b = realloc(b, n);
        cap = n;
        n = tsvt_snapshot_with_images(t, b, cap);
        if (n == SIZE_MAX || n > cap) { free(b); return 0; }
    }
    *buf = b;
    *len = n;
    return 1;
}

static int same_bytes(const uint8_t *a, size_t na, const uint8_t *b, size_t nb)
{
    return na == nb && (na == 0 || memcmp(a, b, na) == 0);
}

/* Screen and scrollback: cursor inside the screen, every row inside the width, wide characters
 * paired and not cut at the end of a row. */
static void check_screen(Run *r)
{
    uint32_t cols = 0, rows = 0, cx = 0, cy = 0, flags = 0;
    tsvt_size(r->t, &cols, &rows);
    if (!tsvt_cursor(r->t, &cx, &cy, &flags)) { fail(r, "cursor", "no cursor"); return; }
    if (cx >= cols || cy >= rows) {
        char buf[128];
        snprintf(buf, sizeof buf, "cursor %" PRIu32 ",%" PRIu32 " on a %" PRIu32 "x%" PRIu32 " screen", cx, cy, cols, rows);
        fail(r, "cursor", buf);
        return;
    }
    size_t total = tsvt_scrollback_rows(r->t) + rows;
    tsvt_cell *cells = malloc(sizeof(tsvt_cell) * (cols + 1));
    for (size_t i = 0; i < total && !r->fail_kind; i++) {
        size_t n = tsvt_read_row(r->t, i, cells, cols);
        if (n == SIZE_MAX) { fail(r, "row", "read_row refused"); break; }
        if (n > cols) { fail(r, "row", "row longer than the width"); break; }
        for (size_t x = 0; x < n; x++) {
            if (cells[x].width == 1) {
                if (x + 1 >= n || cells[x + 1].width != 2) { fail(r, "wide_pair", "wide character without its second half"); break; }
            } else if (cells[x].width == 2) {
                if (x == 0 || cells[x - 1].width != 1) { fail(r, "wide_pair", "second half without its character"); break; }
            }
        }
    }
    free(cells);
}

/* Frees nothing: the terminal and its replies are released by the caller. */
static void check_snapshot(Run *r)
{
    uint8_t *a = NULL, *b = NULL;
    size_t na = 0, nb = 0;
    if (!snapshot_of(r->t, &a, &na)) { fail(r, "snapshot", "snapshot refused"); return; }
    tsvt_terminal fresh = tsvt_new(&r->config);
    if (!fresh) { free(a); fail(r, "new", "tsvt_new failed"); return; }
    if (!tsvt_restore(fresh, a, na)) {
        fail(r, "snapshot_restore", "a snapshot of the terminal was refused");
    } else if (!snapshot_of(fresh, &b, &nb) || !same_bytes(a, na, b, nb)) {
        fail(r, "snapshot_round_trip", "restored terminal snapshots to other bytes");
    }
    free(b);
    tsvt_free(fresh);
    free(a);
}

static void check_damage(Run *r, uint64_t how, uint64_t at)
{
    uint8_t *a = NULL;
    size_t na = 0;
    if (!snapshot_of(r->t, &a, &na) || na == 0) { free(a); return; }
    uint8_t *d = malloc(na);
    memcpy(d, a, na);
    size_t len = na;
    switch (how % 3) {
    case 0: len = (size_t)(at % (na + 1)); break;
    case 1: d[at % na] = (uint8_t)(at * 31); break;
    default: d[at % na] = 0xff; break;
    }
    tsvt_terminal fresh = tsvt_new(&r->config);
    if (fresh) {
        if (tsvt_restore(fresh, d, len)) {
            /* Accepted: the terminal must keep working. */
            static const uint8_t text[] = "damaged\r\n";
            if (tsvt_write(fresh, text, sizeof text - 1) == SIZE_MAX) fail(r, "damaged_snapshot", "write refused");
            tsvt_resize(fresh, 7, 3);
            uint8_t *again = NULL;
            size_t na2 = 0;
            if (!snapshot_of(fresh, &again, &na2)) fail(r, "damaged_snapshot", "snapshot refused after a damaged restore");
            free(again);
        } else {
            uint8_t *after = NULL;
            size_t nafter = 0;
            if (snapshot_of(fresh, &after, &nafter)) free(after);
        }
        tsvt_free(fresh);
    }
    free(d);
    free(a);
}

static void check_search(Run *r, const uint8_t *text, size_t n)
{
    if (!tsvt_search_start(r->t, text, n)) return;
    tsvt_search_update(r->t);
    size_t count = tsvt_search_count(r->t);
    uint64_t first = tsvt_first_row(r->t);
    uint32_t cols = 0, rows = 0;
    tsvt_size(r->t, &cols, &rows);
    uint64_t last = first + tsvt_scrollback_rows(r->t) + rows;
    for (size_t i = 0; i < count && i < 64; i++) {
        tsvt_selection m;
        if (!tsvt_search_match(r->t, i, &m)) { fail(r, "search", "match refused"); return; }
        if (m.start.row < first || m.start.row >= last || m.end.row < first || m.end.row >= last) {
            fail(r, "search", "match outside the rows");
            return;
        }
    }
}

static void check_select(Run *r, uint64_t kind, uint64_t x, uint64_t y)
{
    uint32_t cols = 0, rows = 0;
    tsvt_size(r->t, &cols, &rows);
    uint64_t first = tsvt_first_row(r->t);
    uint64_t last = first + tsvt_scrollback_rows(r->t) + rows;
    tsvt_selection s;
    int ok;
    switch (kind % 3) {
    case 0: ok = tsvt_select_word(r->t, first + y % (last - first), x % cols, NULL, 0, &s); break;
    case 1: ok = tsvt_select_line(r->t, first + y % (last - first), x % cols, (x & 1) != 0, &s); break;
    default: ok = tsvt_select_all(r->t, &s); break;
    }
    if (ok && (s.start.row < first || s.start.row >= last || s.end.row < first || s.end.row >= last)) {
        fail(r, "selection", "selection outside the rows");
    }
}

static void check_format(Run *r)
{
    size_t cap = 1 << 16;
    uint8_t *b = malloc(cap);
    size_t n = tsvt_format(r->t, NULL, b, cap);
    if (n == SIZE_MAX) fail(r, "format", "format refused");
    else if (n > cap) {
        b = realloc(b, n);
        cap = n;
        if (tsvt_format(r->t, NULL, b, cap) == SIZE_MAX) fail(r, "format", "format refused");
    }
    free(b);
}

static uint8_t *unhex(const char *s, size_t *n)
{
    size_t len = strlen(s);
    uint8_t *out = malloc(len / 2 + 1);
    size_t k = 0;
    for (size_t i = 0; i + 1 < len; i += 2) {
        char pair[3] = { s[i], s[i + 1], 0 };
        out[k++] = (uint8_t)strtoul(pair, NULL, 16);
    }
    *n = k;
    return out;
}

static unsigned long num(const char *s) { return s ? strtoul(s, NULL, 10) : 0; }

/* Tokenizes one line of the plan into `tok`; returns the number of words. */
static int split_words(char *line, char **tok)
{
    int count = 0;
    char *save = NULL;
    for (char *w = strtok_r(line, " ", &save); w && count < MAX_TOKENS; w = strtok_r(NULL, " ", &save)) tok[count++] = w;
    return count;
}

/* Runs one step of the plan. The state mode runs only the calls that every interface has. */
static void run_step(Run *r, char **tok, int count)
{
    const char *name = tok[0];
    const char *a1 = count > 1 ? tok[1] : "";
    const char *a2 = count > 2 ? tok[2] : "";
    if (!strcmp(name, "write")) {
        size_t n = 0;
        uint8_t *data = unhex(a1, &n);
        feed(r, data, n);
        free(data);
        if (r->state_mode) take_replies(r);
    } else if (!strcmp(name, "resize")) {
        tsvt_resize(r->t, num(a1), num(a2));
        if (r->state_mode) take_replies(r);
    } else if (!strcmp(name, "reset")) {
        tsvt_reset(r->t);
    } else if (!strcmp(name, "clear")) {
        tsvt_clear_scrollback(r->t);
    } else if (r->state_mode) {
        return;
    } else if (!strcmp(name, "update")) {
        tsvt_update(r->t);
        tsvt_mark_drawn(r->t);
    } else if (!strcmp(name, "take")) {
        drain_events(r);
        take_replies(r);
    } else if (!strcmp(name, "search")) {
        size_t n = 0;
        uint8_t *data = unhex(a1, &n);
        check_search(r, data, n);
        free(data);
    } else if (!strcmp(name, "select")) {
        check_select(r, num(a1), num(a2), count > 3 ? num(tok[3]) : 0);
    } else if (!strcmp(name, "format")) {
        check_format(r);
    } else if (!strcmp(name, "tick")) {
        uint64_t next = 0;
        tsvt_images_tick(r->t, num(a1), &next);
    } else if (!strcmp(name, "snapshot")) {
        check_snapshot(r);
    } else if (!strcmp(name, "damage")) {
        check_damage(r, num(a1), num(a2));
    } else if (!strcmp(name, "clipboard")) {
        size_t n = 0;
        uint8_t *data = unhex(a2, &n);
        static const char names[] = "cps";
        tsvt_answer_clipboard(r->t, (uint8_t)names[num(a1) % 3], 0, data, n);
        free(data);
    } else {
        /* encode, call and budget have no counterpart here; the C fuzzer covers the calls. */
        r->skipped++;
    }
}

/* Runs one plan file and prints its result line. Returns 0 when it passed, 1 when a check failed,
 * 2 when the file does not read. */
static int run_file(const char *path, int state_mode)
{
    FILE *f = fopen(path, "rb");
    if (!f) { fprintf(stderr, "cannot open %s\n", path); return 2; }
    fseek(f, 0, SEEK_END);
    long size = ftell(f);
    rewind(f);
    char *text = size < 0 ? NULL : malloc((size_t)size + 1);
    size_t len = text ? fread(text, 1, (size_t)size, f) : 0;
    fclose(f);
    if (!text || len != (size_t)size) { free(text); fprintf(stderr, "cannot read %s\n", path); return 2; }
    text[len] = 0;

    Run r;
    memset(&r, 0, sizeof r);
    r.state_mode = state_mode;
    char *save = NULL;
    char *line = strtok_r(text, "\n", &save);
    if (!line || sscanf(line, "setup %" SCNu64 " %" SCNu64 " %" SCNu64 " %" SCNu64 " %d", &r.cols, &r.rows,
                        &r.scrollback, &r.graphics, &r.events) != 5) {
        free(text);
        fprintf(stderr, "%s: no setup line\n", path);
        return 2;
    }
    tsvt_config_init(&r.config);
    r.config.cols = r.cols;
    r.config.rows = r.rows;
    r.config.scrollback_rows = r.scrollback;
    r.config.graphics_bytes = r.graphics;
    r.config.events = state_mode ? 0 : (r.events != 0);
    r.t = tsvt_new(&r.config);
    if (!r.t) { free(text); fprintf(stderr, "%s: tsvt_new refused the setup\n", path); return 2; }

    unsigned long steps = 0;
    for (char *l = strtok_r(NULL, "\n", &save); l && !r.fail_kind; l = strtok_r(NULL, "\n", &save)) {
        char *tok[MAX_TOKENS];
        int count = split_words(l, tok);
        if (count == 0) continue;
        steps++;
        r.step = steps;
        run_step(&r, tok, count);
        if (!r.fail_kind && !state_mode) check_screen(&r);
    }
    int result = 0;
    if (state_mode) {
        uint8_t *snap = NULL;
        size_t n = 0;
        if (!r.fail_kind && snapshot_of(r.t, &snap, &n)) {
            for (size_t i = 0; i < n; i++) printf("%02x", snap[i]);
        }
        printf("\n");
        if (r.fail_kind) fprintf(stderr, "%s: %s step %lu: %s\n", path, r.fail_kind, r.step, r.detail);
        free(snap);
    } else {
        if (!r.fail_kind) check_snapshot(&r);
        if (r.fail_kind) {
            printf("%s: %s step %lu: %s\n", path, r.fail_kind, r.step, r.detail);
            result = 1;
        } else {
            printf("%s: ok (%lu steps, %lu skipped)\n", path, steps, r.skipped);
        }
    }
    tsvt_free(r.t);
    free(text);
    return result;
}

int main(int argc, char **argv)
{
    int state_mode = 0, first = 1, failed = 0;
    if (argc > 1 && !strcmp(argv[1], "--state")) { state_mode = 1; first = 2; }
    if (first >= argc) {
        fprintf(stderr, "usage: plan_runner [--state] PLAN...\n");
        return 2;
    }
    for (int i = first; i < argc; i++) {
        int rc = run_file(argv[i], state_mode);
        if (rc == 2) return 2;
        failed |= rc;
    }
    return failed ? 3 : 0;
}
