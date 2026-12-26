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
