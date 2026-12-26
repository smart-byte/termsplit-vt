// First process of a Linux that runs inside the page, on a kernel compiled to WebAssembly. One such
// machine plays Doom, the others have a PTY for each pixel of some rows of the picture. Without an
// MMU an address in this process is a place in the memory of the machine, which the page sees: it
// reads messages and writes pictures there, and sends commands to the console.
// Usage: tab -rows <first> <step> | tab -doom <bytes of the game data>
#define PROGRAM_NAME "tab"
#include "pixels.h"

#include <poll.h>
#include <sched.h>
#include <sys/mount.h>
#include <sys/syscall.h>

#define GAME_DATA "/freedoom1.wad"
#define FRAMES "/frames"
// The page's WAD is 28 MB; a larger size from the command line is an error.
#define MAX_GAME_DATA (64ul << 20)
#define IDLE_WAIT_MS 100

// Its address goes to the page. All addresses are 32 bits wide.
static struct window {
    uint32_t count;               // PTYs
    uint32_t numbers;             // their numbers in /dev/pts
    uint32_t frames;              // struct frames
    uint32_t messages[IN_FLIGHT]; // message n is at n % IN_FLIGHT
    _Atomic uint32_t sent;        // number of the newest message
    _Atomic uint32_t states;      // how many questions were answered
    char state[256];              // the newest answer
} window;

// Wakes the page if it waits for this number to change.
static void publish(_Atomic uint32_t *number, uint32_t value) {
    atomic_store(number, value);
    __builtin_wasm_memory_atomic_notify((int *)number, 1);
}

static void write_file(const char *path, const char *text) {
    int fd = open(path, O_WRONLY | O_CLOEXEC);
    if (fd < 0 || write(fd, text, strlen(text)) < 0) fail("%s: %s", path, strerror(errno));
    close(fd);
}

static void start_linux(void) {
    mount("proc", "/proc", "proc", 0, NULL);
    mount("sys", "/sys", "sysfs", 0, NULL);
    mount("dev", "/dev", "devtmpfs", 0, NULL);
    mkdir("/dev/pts", 0755);
    if (mount("pts", "/dev/pts", "devpts", 0, "mode=620,ptmxmode=666")) fail("devpts: %s", strerror(errno));
    write_file("/proc/sys/kernel/pty/max", "1000000");
    struct rlimit files = {1 << 18, 1 << 18};
    setrlimit(RLIMIT_NOFILE, &files);
    struct termios console;
    tcgetattr(0, &console);
    cfmakeraw(&console);
    console.c_oflag |= OPOST | ONLCR;
    tcsetattr(0, TCSANOW, &console);
    setenv("PATH", "/bin:/sbin:/usr/bin:/usr/sbin", 1);
}

// A file in memory that the page can fill.
static void *shared_file(const char *path, size_t size) {
    int fd = open(path, O_RDWR | O_CREAT | O_CLOEXEC, 0644);
    if (fd < 0 || ftruncate(fd, (off_t)size)) fail("%s: %s", path, strerror(errno));
    void *memory = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (memory == MAP_FAILED) fail("%s: %s", path, strerror(errno));
    close(fd);
    return memory;
}

static void announce(const char *what, const void *address) {
    printf("%s %u\n", what, (unsigned)(uintptr_t)address);
    fflush(stdout);
}

// ---- Doom ----

static void play(size_t size) {
    char *arguments[] = {"doom", "-frames", FRAMES, "-iwad", GAME_DATA, NULL}, *environment[] = {"HOME=/", NULL}, byte;
    announce("data", shared_file(GAME_DATA, size));
    // The page sends a byte once the game data is there.
    ssize_t n;
    while ((n = read(0, &byte, 1)) < 0 && errno == EINTR) {}
    if (n != 1) fail("input %s", n ? strerror(errno) : "ended");
    posix_spawn_file_actions_t files;
    posix_spawn_file_actions_init(&files);
    posix_spawn_file_actions_addopen(&files, 1, "/dev/null", O_WRONLY, 0);
    int pid, status = 0;
    if ((errno = posix_spawn(&pid, "/bin/doom", &files, NULL, arguments, environment))) fail("doom: %s", strerror(errno));
    frames_path = FRAMES;
    open_frames();
    announce("frames", frames);
    waitpid(pid, &status, 0);
    fail("Doom ended with status %d", status);
}

// ---- PTYs ----

// Hands over all complete commands and keeps the beginning of the next one.
static void take_input(void) {
    static uint8_t input[8192];
    static size_t filled;
    ssize_t n = read(0, input + filled, sizeof input - filled);
    if (n < 0 && (errno == EAGAIN || errno == EINTR)) return;
    if (n <= 0) fail("input %s", n ? strerror(errno) : "ended");
    filled += (size_t)n;
    size_t at = 0;
    while (at < filled) {
        size_t left = filled - at, taken = 1;
        if (input[at] == 'q') { // what the kernel knows about a PTY
            if (left < 3) break;
            unsigned pixel = take_u16(input + at + 1);
            if (pixel < (unsigned)count) describe(&pixels[pixel], window.state, sizeof window.state);
            publish(&window.states, window.states + 1);
            taken = 3;
        } else if (input[at] != 'n') { // 'n' only wakes this process
            taken = take_command(input + at, left);
            if (taken == COMMAND_BAD) fail("invalid command %d", input[at]);
            if (!taken) break;
        }
        at += taken;
    }
    // A command that is still incomplete when the buffer is full never completes.
    if (!at && filled == sizeof input) fail("command %d does not fit the input buffer", input[0]);
    memmove(input, input + at, filled -= at);
}

static _Noreturn void paint(void) {
    // Real-time priority keeps the painter on the processor between its writes. Otherwise the kernel
    // switches to the reader that each write wakes.
    struct sched_param first = {.sched_priority = 1};
    if (syscall(SYS_sched_setscheduler, 0, SCHED_FIFO | SCHED_RESET_ON_FORK, &first)) fail("%s", strerror(errno));
    uint32_t *written = malloc((size_t)count * sizeof *written), *pty = malloc((size_t)count * sizeof *pty);
    uint8_t *memory[IN_FLIGHT] = {NULL};
    size_t room[IN_FLIGHT] = {0};
    struct message message = {0};
    struct pollfd wait[] = {{.fd = 0, .events = POLLIN}, {.fd = watch, .events = POLLIN}};
    if (!written || !pty) fail("out of memory");
    for (int i = 0; i < count; i++) pty[i] = pixels[i].number;
    fcntl(0, F_SETFL, O_NONBLOCK);
    window.count = (uint32_t)count;
    window.numbers = (uint32_t)(uintptr_t)pty;
    window.frames = (uint32_t)(uintptr_t)frames;
    announce("window", &window);
    for (;;) {
        take_input();
        int may_send = message.number - atomic_load(&acked) < IN_FLIGHT;
        uint32_t seq = (uint32_t)atomic_load_explicit(&frames->seq, memory_order_acquire);
        int next = may_send && seq != message.picture;
        clear_outputs();
        if (may_send) read_watched(0);
        message.paint_us = 0;
        if (next) {
            reap_programs();
            uint64_t began = now_us();
            take_picture(seq);
            int written_count = write_pixels(0, count, written);
            // The kernel passes everything on while this process waits, in the order it was written.
            struct pollfd last = {.events = POLLIN};
            if (written_count) last.fd = pixels[written[written_count - 1]].master;
            if (written_count) poll(&last, 1, 100);
            for (int i = 0; i < written_count; i++) read_pixel(&outputs[0], written[i]);
            message.picture = seq;
            message.paint_us = (uint32_t)(now_us() - began);
        } else if (!outputs[lane_count].chunk_count) {
            // The page wakes this process with a byte; the timeout also looks at the frame file again.
            poll(wait, may_send ? 2 : 1, IDLE_WAIT_MS);
            continue;
        }
        message.number++;
        atomic_store(&sent_number, message.number);
        int slot = message.number % IN_FLIGHT;
        window.messages[slot] = (uint32_t)(uintptr_t)pack(message, &memory[slot], &room[slot]);
        publish(&window.sent, message.number);
    }
}

int main(int argc, char **argv) {
    start_linux();
    if (argc == 3 && !strcmp(argv[1], "-doom")) {
        unsigned long size = strtoul(argv[2], NULL, 10);
        if (!size || size > MAX_GAME_DATA) fail("game data of %s bytes is out of range", argv[2]);
        play((size_t)size);
    }
    if (argc != 4 || strcmp(argv[1], "-rows")) fail("-rows <first> <step> or -doom <bytes> is required");
    row_first = atoi(argv[2]);
    row_step = atoi(argv[3]);
    if (row_first < 0 || row_step < 1 || row_step > FRAMES_H || row_first >= FRAMES_H) fail("no such rows");
    grid_h = (FRAMES_H - row_first + row_step - 1) / row_step;
    frames_path = FRAMES;
    frames = shared_file(FRAMES, sizeof *frames);
    open_pixels();
    paint();
}
