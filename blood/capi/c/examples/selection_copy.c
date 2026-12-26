/* Selects a word with the pointer gesture, then writes the selection as plain text and as HTML. */
#include "tsvt.h"

#include <stdio.h>
#include <string.h>

int main(void)
{
    tsvt_config config;
    tsvt_config_init(&config);
    config.cols = 30;
    config.rows = 2;
    tsvt_terminal terminal = tsvt_new(&config);
    if (!terminal) return 1;

    const char *text = "\x1b[31mred\x1b[0m alpha beta\r\nsecond row";
    tsvt_write(terminal, (const uint8_t *)text, strlen(text));

    /* Cells are 10 by 20 pixels; the grid starts at the left edge and is 40 pixels high. */
    tsvt_gesture_options gesture;
    tsvt_gesture_options_init(&gesture);
    gesture.cell_width = 10;
    gesture.height = 40.0;
    tsvt_gesture_set_options(terminal, &gesture);

    /* Two clicks on column 6 (the word "alpha") in quick succession select the word. */
    tsvt_point at = { 0, 6 };
    tsvt_selection selection;
    tsvt_gesture_press(terminal, 0, &at, 65.0, 10.0, &selection);
    if (!tsvt_gesture_press(terminal, 100000000, &at, 65.0, 10.0, &selection)) {
        fprintf(stderr, "no selection\n");
        tsvt_free(terminal);
        return 1;
    }
    tsvt_gesture_release(terminal, &at);

    uint8_t out[512];
    tsvt_format_options options;
    tsvt_format_options_init(&options);
    options.selection = &selection;

    size_t length = tsvt_format(terminal, &options, out, sizeof out);
    if (length <= sizeof out) printf("plain: %.*s\n", (int)length, (const char *)out);

    options.kind = TSVT_FORMAT_HTML;
    length = tsvt_format(terminal, &options, out, sizeof out);
    if (length <= sizeof out) printf("html: %.*s\n", (int)length, (const char *)out);

    tsvt_free(terminal);
    return 0;
}
