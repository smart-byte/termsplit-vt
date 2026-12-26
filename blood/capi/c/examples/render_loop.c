/* A render loop: feeds program output in steps, draws only the rows that changed, and reads the
 * styles of the cells that a renderer needs. */
#include "tsvt.h"

#include <stdio.h>
#include <string.h>

enum { COLS = 32, ROWS = 4 };

/* Draws the rows that changed since the last frame, or every row after a whole-screen change, and
 * returns how many it drew. Screen row `row` is the row `tsvt_scrollback_rows` + `row` of
 * tsvt_read_row, which counts from the oldest kept row. */
static unsigned draw(tsvt_terminal terminal, uint32_t damage)
{
    tsvt_cell cells[COLS];
    unsigned drawn = 0;
    size_t top = tsvt_scrollback_rows(terminal);
    for (uint64_t row = 0; row < ROWS; row++) {
        if (damage != TSVT_DAMAGE_ALL && !tsvt_row_changed(terminal, row)) continue;
        if (tsvt_read_row(terminal, top + row, cells, COLS) != COLS) return drawn;
        printf("  row %llu:", (unsigned long long)row);
        /* A cell without text has the codepoint zero, also between two words. */
        unsigned end = COLS;
        while (end > 0 && cells[end - 1].codepoint == 0) end--;
        for (unsigned x = 0; x < end; x++) {
            /* The character of a wide cell takes both of its columns. */
            if (cells[x].width == 2) continue;
            uint32_t c = cells[x].codepoint;
            putchar(c == 0 ? ' ' : c < 128 ? (char)c : '?');
        }
        putchar('\n');
        drawn++;
    }
    return drawn;
}

int main(void)
{
    tsvt_config config;
    tsvt_config_init(&config);
    config.cols = COLS;
    config.rows = ROWS;
    tsvt_terminal terminal = tsvt_new(&config);
    if (!terminal) return 1;

    static const char *steps[] = {
        "\x1b[1mbold\x1b[0m line one\r\n",
        "\x1b[31mred\x1b[0m line two\x1b[4Cafter a gap\r\n",
    };
    for (unsigned i = 0; i < sizeof steps / sizeof steps[0]; i++) {
        tsvt_write(terminal, (const uint8_t *)steps[i], strlen(steps[i]));
        uint32_t damage = tsvt_update(terminal);
        printf("step %u: damage %u, rows drawn %u\n", i, damage, draw(terminal, damage));
        tsvt_mark_drawn(terminal);
    }

    /* Nothing was written since the last frame, so this one draws nothing. */
    uint32_t damage = tsvt_update(terminal);
    printf("idle: damage %u, rows drawn %u\n", damage, draw(terminal, damage));
    tsvt_mark_drawn(terminal);

    /* The bold attribute is in the cell; the first row starts with the bold word. */
    tsvt_cell cell[COLS];
    if (tsvt_read_row(terminal, tsvt_scrollback_rows(terminal), cell, COLS) == COLS) {
        printf("first cell bold: %s\n", (cell[0].attributes & TSVT_ATTR_BOLD) ? "yes" : "no");
    }

    tsvt_free(terminal);
    return 0;
}
