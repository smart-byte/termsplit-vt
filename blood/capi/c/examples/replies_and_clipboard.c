/* Shows the events and the replies a program sees: a device attributes query is answered by the
 * embedder, and a clipboard write is answered with a decision. */
#include "tsvt.h"

#include <stdio.h>
#include <string.h>

static void feed(tsvt_terminal terminal, const char *bytes)
{
    tsvt_write(terminal, (const uint8_t *)bytes, strlen(bytes));
}

int main(void)
{
    tsvt_terminal terminal = tsvt_new(NULL);
    if (!terminal) return 1;

    /* The embedder decides which clipboard requests it answers. Without this, writes are refused. */
    tsvt_set_capabilities(terminal, TSVT_CAN_WRITE_CLIPBOARD);

    feed(terminal, "\x1b[c");
    uint8_t reply[128];
    size_t length = tsvt_take_replies(terminal, reply, sizeof reply);
    printf("device attributes reply: %zu bytes\n", length);

    feed(terminal, "\x1b]5522;type=write:id=7\x07");
    feed(terminal, "\x1b]5522;type=wdata:mime=dGV4dC9wbGFpbg==;aGVsbG8=\x07");
    feed(terminal, "\x1b]5522;type=wdata\x07");

    uint32_t kind = TSVT_EVENT_NONE;
    uint8_t payload[256];
    size_t size = tsvt_next_event(terminal, &kind, payload, sizeof payload);
    if (kind == TSVT_EVENT_CLIPBOARD_WRITE) {
        /* The request number comes first, as a little-endian u32. */
        uint32_t request = (uint32_t)payload[0] | ((uint32_t)payload[1] << 8) | ((uint32_t)payload[2] << 16) |
                           ((uint32_t)payload[3] << 24);
        printf("clipboard write request %u, %zu payload bytes\n", request, size);
        tsvt_finish_clipboard_write(terminal, request, TSVT_CLIPBOARD_DONE, false);
    }

    length = tsvt_take_replies(terminal, reply, sizeof reply);
    printf("status reply:");
    for (size_t i = 0; i < length; i++) {
        if (reply[i] == 0x1b) printf("\\e");
        else if (reply[i] < 0x20) printf("\\x%02x", reply[i]);
        else putchar(reply[i]);
    }
    printf("\n");

    tsvt_free(terminal);
    return 0;
}
