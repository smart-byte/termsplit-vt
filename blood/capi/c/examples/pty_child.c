/* Runs a child program on a pseudo-terminal, feeds its output to a terminal, and answers the
 * program's cursor position request with the terminal's reply. POSIX only. */
#define _XOPEN_SOURCE 700

#include "tsvt.h"

#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

/* The child sets a title, turns off echo, asks for the cursor position, and prints the length of the
 * answer it read. */
static const char *script =
    "stty -echo; printf '\\033]0;child title\\007'; "
    "printf '\\033]9;%s\\007' \"$(head -c 300 /dev/zero | tr '\\0' x)\"; "
    "printf '\\033]0;second title\\007'; printf '\\033[6n'; read answer; "
    "printf 'answer has %s bytes\\n' ${#answer}";

/* Prints the titles that are waiting; the other events are only taken. A payload that does not fit
 * stays queued, so the buffer grows to the length that the call returns. Resize requests are
 * ignored: this example has a window of fixed size. */
static void drain_events(tsvt_terminal terminal)
{
    size_t capacity = 256;
    uint8_t *payload = malloc(capacity);
    if (!payload) return;
    for (;;) {
        uint32_t kind = TSVT_EVENT_NONE;
        size_t length = tsvt_next_event(terminal, &kind, payload, capacity);
        if (kind == TSVT_EVENT_NONE) break;
        if (length > capacity) {
            uint8_t *grown = realloc(payload, length);
            if (!grown) break;
            payload = grown;
            capacity = length;
            continue;
        }
        if (kind == TSVT_EVENT_TITLE) printf("title event: %.*s\n", (int)(length - 4), (const char *)payload + 4);
    }
    free(payload);
}

int main(void)
{
    int master = posix_openpt(O_RDWR | O_NOCTTY);
    if (master < 0 || grantpt(master) < 0 || unlockpt(master) < 0) {
        perror("pty");
        return 1;
    }
    char *name = ptsname(master);
    int slave = name ? open(name, O_RDWR | O_NOCTTY) : -1;
    if (slave < 0) {
        perror("pty slave");
        return 1;
    }

    pid_t pid = fork();
    if (pid < 0) {
        perror("fork");
        return 1;
    }
    if (pid == 0) {
        close(master);
        setsid();
        if (dup2(slave, 0) < 0 || dup2(slave, 1) < 0 || dup2(slave, 2) < 0) _exit(126);
        close(slave);
        execl("/bin/sh", "sh", "-c", script, (char *)NULL);
        _exit(127);
    }
    close(slave);

    tsvt_config config;
    tsvt_config_init(&config);
    config.cols = 40;
    config.rows = 4;
    tsvt_terminal terminal = tsvt_new(&config);
    if (!terminal) return 1;

    unsigned replies = 0;
    for (;;) {
        struct pollfd fd = { master, POLLIN, 0 };
        if (poll(&fd, 1, 2000) <= 0) break;
        uint8_t buffer[256];
        ssize_t n = read(master, buffer, sizeof buffer);
        if (n <= 0) break;

        size_t used = 0;
        while (used < (size_t)n) {
            size_t wrote = tsvt_write(terminal, buffer + used, (size_t)n - used);
            if (wrote == SIZE_MAX) break;
            used += wrote;
            drain_events(terminal);

            uint8_t reply[64];
            size_t length;
            while ((length = tsvt_take_replies(terminal, reply, sizeof reply)) > 0) {
                /* The child's shell reads the report as a line, so it needs the newline. */
                if (write(master, reply, length) < 0 || write(master, "\n", 1) < 0) break;
                replies++;
            }
        }
    }

    uint8_t screen[8192];
    size_t length = tsvt_format(terminal, NULL, screen, sizeof screen);
    printf("replies sent: %u\n", replies);
    if (length <= sizeof screen) printf("screen:\n%.*s\n", (int)length, (const char *)screen);

    close(master);
    int status = 0;
    waitpid(pid, &status, 0);
    tsvt_free(terminal);
    return WIFEXITED(status) && WEXITSTATUS(status) == 0 ? 0 : 1;
}
