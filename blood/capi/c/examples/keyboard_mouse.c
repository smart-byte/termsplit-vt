/* Encodes key presses and mouse events the way the terminal's modes ask for them. */
#include "tsvt.h"

#include <stdio.h>
#include <string.h>

static void show(const char *label, tsvt_terminal terminal, const tsvt_key_event *event)
{
    uint8_t out[32];
    size_t length = tsvt_key_encode(terminal, event, out, sizeof out);
    printf("%-22s", label);
    for (size_t i = 0; i < length; i++) printf(" %02x", out[i]);
    printf("%s\n", length == 0 ? " (nothing)" : "");
}

int main(void)
{
    tsvt_config config;
    tsvt_config_init(&config);
    config.cols = 40;
    config.rows = 4;
    tsvt_terminal terminal = tsvt_new(&config);
    if (!terminal) return 1;

    tsvt_key_event up;
    memset(&up, 0, sizeof up);
    up.action = TSVT_KEY_PRESS;
    up.key = TSVT_KEY_ARROW_UP;
    show("arrow up", terminal, &up);

    /* DECCKM: the program asks for application cursor keys. */
    tsvt_write(terminal, (const uint8_t *)"\x1b[?1h", strlen("\x1b[?1h"));
    show("arrow up, DECCKM", terminal, &up);
    tsvt_write(terminal, (const uint8_t *)"\x1b[?1l", strlen("\x1b[?1l"));

    tsvt_key_event c;
    memset(&c, 0, sizeof c);
    c.action = TSVT_KEY_PRESS;
    c.key = TSVT_KEY_C;
    c.modifiers = TSVT_MOD_CTRL;
    c.unshifted_codepoint = 'c';
    show("ctrl+c", terminal, &c);

    /* Mouse: the program asks for presses and releases in the SGR format. */
    tsvt_write(terminal, (const uint8_t *)"\x1b[?1000h\x1b[?1006h", strlen("\x1b[?1000h\x1b[?1006h"));
    printf("mouse events: %u\n", tsvt_mouse_events(terminal));

    tsvt_surface surface;
    memset(&surface, 0, sizeof surface);
    surface.width = 400;
    surface.height = 80;
    surface.cell_width = 10;
    surface.cell_height = 20;

    tsvt_mouse_event press;
    memset(&press, 0, sizeof press);
    press.action = TSVT_MOUSE_PRESS;
    press.button = TSVT_BUTTON_LEFT;
    press.x = 35.0f;
    press.y = 25.0f;
    uint8_t out[32];
    size_t length = tsvt_mouse_encode(terminal, &press, &surface, out, sizeof out);
    printf("left press at column 3, row 1: %.*s\n", (int)length, (const char *)out);

    tsvt_mouse_event release = press;
    release.action = TSVT_MOUSE_RELEASE;
    length = tsvt_mouse_encode(terminal, &release, &surface, out, sizeof out);
    printf("left release: %.*s\n", (int)length, (const char *)out);

    tsvt_free(terminal);
    return 0;
}
