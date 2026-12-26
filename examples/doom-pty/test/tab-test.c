// Tests of tab's input and its end of input. tab.c is included whole, so the tests call its
// functions directly. Each case takes its input from a pipe and is run by run.sh, which checks
// the exit status and the message.
// The page's kernel wakes waiters with this builtin; the host has no such thing, and the tests do not wait.
#define __builtin_wasm_memory_atomic_notify(address, count) ((void)(address), (void)(count))
#define MAX_CYCLE_BYTES (1u << 20)
#define MAX_WAITING_BYTES (1u << 18)
#define main tab_main
#include "../tab.c"
#undef main

static int input_end;

// Makes stdin a pipe that holds the bytes. Its write end stays open in input_end unless closed.
static void feed(const void *bytes, size_t size) {
    int pipefd[2];
    if (pipe(pipefd)) fail("pipe: %s", strerror(errno));
    if (size && write(pipefd[1], bytes, size) != (ssize_t)size) fail("pipe write");
    if (dup2(pipefd[0], 0) < 0) fail("dup2: %s", strerror(errno));
    close(pipefd[0]);
    input_end = pipefd[1];
}

// Header of a command with one pixel number and one length or size, then the payload.
static size_t command(uint8_t *out, char letter, unsigned pixel, unsigned length, size_t payload) {
    out[0] = (uint8_t)letter;
    out[1] = pixel & 255;
    out[2] = pixel >> 8;
    out[3] = length & 255;
    out[4] = length >> 8;
    memset(out + 5, 'x', payload);
    return 5 + payload;
}

int main(int argc, char **argv) {
    static uint8_t bytes[65536];
    size_t size;
    if (argc != 2) fail("usage: tab-test <case>");
    if (!strcmp(argv[1], "play-eof")) {
        feed(NULL, 0);
        close(input_end);
        play(10);
    } else if (!strcmp(argv[1], "input-eof")) {
        feed(NULL, 0);
        close(input_end);
        take_input();
    } else if (!strcmp(argv[1], "run-too-long")) {
        feed(NULL, 0);
        size = command(bytes, 'r', 0, 300, 300);
        if (write(input_end, bytes, size) != (ssize_t)size) fail("pipe write");
        take_input();
    } else if (!strcmp(argv[1], "typed-in-two-reads")) {
        grid_w = grid_h = 2;
        open_pixels();
        feed(NULL, 0);
        size = command(bytes, 't', 0, 1200, 1200);
        if (write(input_end, bytes, 1100) != 1100) fail("pipe write");
        take_input();
        if (write(input_end, bytes + 1100, size - 1100) != (ssize_t)(size - 1100)) fail("pipe write");
        take_input();
        printf("ok\n");
    } else if (!strcmp(argv[1], "typed-too-big")) {
        grid_w = grid_h = 2;
        open_pixels();
        feed(NULL, 0);
        size = command(bytes, 't', 0, 9000, 8187);
        if (write(input_end, bytes, size) != (ssize_t)size) fail("pipe write");
        take_input();
    } else if (!strcmp(argv[1], "typed-full")) {
        // A terminal whose program does not read its input takes no more bytes. The commands are
        // still complete for tab, which goes on. The bytes wait, up to a limit; those beyond it are
        // counted, and a new program gets none of them.
        grid_w = grid_h = 1;
        open_pixels();
        size = command(bytes, 't', 0, 1024, 1024);
        for (int i = 0; i < 1024 && !typed_lost; i++)
            if (take_command(bytes, size) != size) fail("a full terminal stopped the command");
        if (!typed_lost) fail("bytes that the full terminal did not take are not counted");
        if (waiting_bytes > MAX_WAITING_BYTES) fail("%zu bytes wait", waiting_bytes);
        run_program(&pixels[0], "true");
        if (waiting_bytes) fail("%zu bytes wait for the next program", waiting_bytes);
        printf("ok\n");
    } else if (!strcmp(argv[1], "typed-burst")) {
        // A paste of more than the terminal holds reaches a slow program whole and in order.
        grid_w = grid_h = 1;
        open_pixels();
        struct termios raw;
        tcgetattr(pixels[0].slave, &raw);
        cfmakeraw(&raw);
        tcsetattr(pixels[0].slave, TCSANOW, &raw);
        fcntl(pixels[0].slave, F_SETFL, fcntl(pixels[0].slave, F_GETFL) | O_NONBLOCK);
        size_t sent = 0, got = 0;
        for (; sent < 200000; sent += 8000) {
            size = command(bytes, 't', 0, 8000, 8000);
            for (size_t i = 0; i < 8000; i++) bytes[5 + i] = (uint8_t)((sent + i) % 251);
            if (take_command(bytes, size) != size) fail("the command is not complete");
        }
        for (int idle = 0; got < sent && idle < 20;) {
            read_watched(idle ? 10 : 0);
            ssize_t n = read(pixels[0].slave, bytes, 1000);
            for (ssize_t i = 0; i < n; i++, got++)
                if (bytes[i] != got % 251) fail("byte %zu is wrong", got);
            idle = n > 0 ? 0 : idle + 1;
        }
        if (got != sent) fail("%zu of %zu bytes arrived", got, sent);
        printf("ok\n");
    } else if (!strcmp(argv[1], "cycle-bound")) {
        // More output waits in the PTYs than one picture may carry: one cycle reads no more than
        // MAX_CYCLE_BYTES, and the rest stays in the PTYs.
        grid_w = 40;
        grid_h = 25;
        open_pixels();
        uint64_t waiting = 0;
        for (int i = 0; i < count; i++) {
            int flags = fcntl(pixels[i].slave, F_GETFL);
            fcntl(pixels[i].slave, F_SETFL, flags | O_NONBLOCK);
            for (int n; (n = (int)write(pixels[i].slave, bytes, sizeof bytes)) > 0;) {}
            int ready = 0;
            ioctl(pixels[i].master, FIONREAD, &ready);
            waiting += (uint64_t)ready;
        }
        if (waiting <= MAX_CYCLE_BYTES) fail("the test writes %llu bytes, which is not more than one cycle", (unsigned long long)waiting);
        clear_outputs();
        for (int i = 0; i < count; i++) read_pixel(&outputs[0], (uint32_t)i);
        if (outputs[0].size > MAX_CYCLE_BYTES) fail("one cycle read %zu bytes", outputs[0].size);
        printf("ok\n");
    } else if (!strcmp(argv[1], "typed-whole")) {
        grid_w = grid_h = 2;
        open_pixels();
        feed(NULL, 0);
        size = command(bytes, 't', 0, 1024, 1024);
        if (write(input_end, bytes, size) != (ssize_t)size) fail("pipe write");
        take_input();
        printf("ok\n");
    } else {
        fail("unknown case %s", argv[1]);
    }
    return 0;
}
