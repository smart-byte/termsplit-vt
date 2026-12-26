#include "tsvt.h"
#include <stdio.h>
int main(void)
{
    tsvt_config config;
    tsvt_config_init(&config);
    tsvt_terminal terminal = tsvt_new(&config);
    const char output[] = "\x1b[1mhello\x1b[0m\r\nworld";
    tsvt_write(terminal, (const uint8_t *)output, sizeof output - 1);
    uint32_t column = 0, row = 0, flags = 0;
    tsvt_cursor(terminal, &column, &row, &flags);
    printf("cursor at %u,%u\n", column, row);
    tsvt_free(terminal);
}
