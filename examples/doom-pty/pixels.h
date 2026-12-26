// A PTY for every pixel of Doom. A painter writes each pixel that changed to its own PTY, like a
// program with 64,000 terminals, and reads from the other ends what the PTYs print. The commands
// come from the page that shows the terminals. Included by wall.c, which serves that page, and by
// tab.c, which runs on a Linux inside of it. Linux only.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <spawn.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

#include "frames.h"

// Colors no picture has: a terminal in an unknown state, and one that needs its color again.
#define NOT_SENT 0xffffffffu
#define FADED 0xfffffffeu
#define MAX_LANES 16
// What one PTY may print in one cycle. A length has to fit in 16 bits of the message.
#define MAX_PRINTED 0xffff
// What all PTYs may print in one cycle, so that the message stays far below 4 GB. Output beyond
// it stays in the PTYs and is read in the next cycle. The tests lower it.
#ifndef MAX_CYCLE_BYTES
#define MAX_CYCLE_BYTES (16u << 20)
#endif
#define READ_SIZE 4096
// Typed bytes that may wait for room in the terminals, in all of them together. The tests lower it.
#ifndef MAX_WAITING_BYTES
#define MAX_WAITING_BYTES (4u << 20)
#endif
// Messages that wait for the browser. More would only add delay.
#define IN_FLIGHT 2

// Typed bytes that wait for room in a terminal.
struct typed {
    struct typed *next;
    size_t from, size;
    uint8_t bytes[];
};

struct pixel {
    int master, slave;
    uint32_t number; // in /dev/pts
    // What the terminal shows, unless a program runs in it.
    _Atomic uint32_t color;
    _Atomic int program; // its process, zero for none
    uint32_t printed;    // bytes read in this cycle
    int watched;         // the events the epoll waits for: it can print without the painter
    struct typed *typed, *typed_last;
};

struct chunk {
    uint32_t pixel, length;
};

// What the PTYs printed, in the order it was read.
struct output {
    struct chunk *chunks;
    uint8_t *data;
    size_t chunk_count, chunk_room, size, room;
};

struct message {
    uint32_t length; // of everything after this field
    uint32_t number;
    uint32_t picture; // Doom frame on the terminals
    uint32_t painted; // PTYs the painter wrote to
    uint32_t paint_us; // to write to them and read it back
    uint32_t cpu_us; // of this process since it started
    uint32_t entries;
};

static const char *frames_path;
static struct frames *frames;
// The PTYs stand for tiles of the picture: every row_step-th row of them, from row_first on.
static int grid_w = FRAMES_W, grid_h = FRAMES_H, tile_w = 1, tile_h = 1, row_first, row_step = 1;
static int count, lane_count = 1;
static struct pixel *pixels;
static uint32_t *picture; // one color per PTY
static int watch;         // epoll of the watched PTYs
static _Atomic int paint_all;
static _Atomic uint32_t acked;
// Number of the newest message that was sent; an acknowledgement must not be newer.
static _Atomic uint32_t sent_number;
// Bytes read in this cycle by all PTYs; lanes read in parallel.
static _Atomic uint32_t cycle_bytes;
// Held while commands are carried out and while typed bytes that waited are written.
static pthread_mutex_t commands = PTHREAD_MUTEX_INITIALIZER;
static size_t waiting_bytes;
// Typed bytes that found no room, neither in the terminal nor to wait, since the start.
static uint32_t typed_lost;
// One output for every lane and one for the watched PTYs.
static struct output outputs[MAX_LANES + 1];

static uint64_t now_us(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (uint64_t)t.tv_sec * 1000000u + (uint64_t)t.tv_nsec / 1000u;
}

// The name that the messages of fail start with. A program defines it before the include.
#ifndef PROGRAM_NAME
#define PROGRAM_NAME "wall"
#endif

static void fail(const char *format, ...) {
    va_list args;
    va_start(args, format);
    fputs(PROGRAM_NAME ": ", stderr);
    vfprintf(stderr, format, args);
    fputc('\n', stderr);
    va_end(args);
    exit(1);
}

static void *grow(void *memory, size_t *room, size_t needed, size_t size) {
    if (needed <= *room) return memory;
    size_t next = *room ? *room : 4096;
    while (next < needed) next *= 2;
    memory = realloc(memory, next * size);
    if (!memory) fail("out of memory");
    *room = next;
    return memory;
}

// ---- PTYs ----

static void open_pixel(struct pixel *p) {
    p->master = open("/dev/ptmx", O_RDWR | O_NOCTTY | O_NONBLOCK | O_CLOEXEC);
    int unlocked = 0;
    if (p->master < 0 || ioctl(p->master, TIOCSPTLCK, &unlocked) || ioctl(p->master, TIOCGPTN, &p->number))
        fail("PTY %ld: %s (see kernel.pty.max and ulimit -n)", (long)(p - pixels), strerror(errno));
    p->slave = ioctl(p->master, TIOCGPTPEER, O_RDWR | O_NOCTTY | O_NONBLOCK | O_CLOEXEC);
    if (p->slave < 0) fail("PTY %ld: %s", (long)(p - pixels), strerror(errno));
}

static void watch_pixel(struct pixel *p) {
    struct epoll_event event = {.events = EPOLLIN | (p->typed ? EPOLLOUT : 0), .data.u32 = (uint32_t)(p - pixels)};
    if (p->watched == (int)event.events) return;
    if (epoll_ctl(watch, p->watched ? EPOLL_CTL_MOD : EPOLL_CTL_ADD, p->master, &event)) fail("epoll: %s", strerror(errno));
    p->watched = (int)event.events;
}

static void drop_first_typed(struct pixel *p) {
    struct typed *first = p->typed;
    waiting_bytes -= first->size;
    p->typed = first->next;
    free(first);
}

// Writes the bytes that wait, until the terminal is full again.
static void write_typed(struct pixel *p) {
    while (p->typed) {
        struct typed *first = p->typed;
        ssize_t taken = write(p->master, first->bytes + first->from, first->size - first->from);
        if (taken <= 0) break;
        first->from += (size_t)taken;
        if (first->from == first->size) drop_first_typed(p);
    }
    watch_pixel(p);
}

// A terminal is full while its program does not read. What it does not take waits for room.
static void type_bytes(struct pixel *p, const uint8_t *bytes, size_t size) {
    ssize_t taken = p->typed ? 0 : write(p->master, bytes, size);
    if (taken > 0) {
        bytes += taken;
        size -= (size_t)taken;
    }
    if (!size) return;
    struct typed *rest = waiting_bytes + size > MAX_WAITING_BYTES ? NULL : malloc(sizeof *rest + size);
    if (!rest) {
        typed_lost += (uint32_t)size;
        return;
    }
    *rest = (struct typed){.size = size};
    memcpy(rest->bytes, bytes, size);
    waiting_bytes += size;
    if (p->typed) p->typed_last->next = rest;
    else p->typed = rest;
    p->typed_last = rest;
    watch_pixel(p);
}

// Forgets the bytes that were typed and not read. They are not for the next program.
static void drop_typed(struct pixel *p) {
    while (p->typed) drop_first_typed(p);
    tcflush(p->slave, TCIFLUSH);
}

static void set_size(struct pixel *p, unsigned cols, unsigned rows) {
    struct winsize size = {.ws_row = (unsigned short)rows, .ws_col = (unsigned short)cols};
    ioctl(p->master, TIOCSWINSZ, &size);
    if (atomic_load(&p->color) != NOT_SENT) atomic_store(&p->color, FADED);
}

static void set_cooked(struct pixel *p) {
    struct termios t;
    if (tcgetattr(p->slave, &t)) return;
    t.c_iflag = ICRNL | IXON;
    t.c_oflag = OPOST | ONLCR;
    t.c_lflag = ISIG | ICANON | ECHO | ECHOE | ECHOK | ECHOCTL | ECHOKE | IEXTEN;
    tcsetattr(p->slave, TCSANOW, &t);
}

// Hangs up the program of a terminal, as closing its window would. reap_programs collects it.
static void stop_program(struct pixel *p) {
    int program = atomic_load(&p->program);
    if (program) kill(-program, SIGHUP);
}

// Runs a shell command, or a shell if it is empty, with the terminal as its own.
static void run_program(struct pixel *p, const char *command) {
    if (atomic_load(&p->program)) return;
    char tty[32], path[256];
    snprintf(tty, sizeof tty, "/dev/pts/%u", p->number);
    snprintf(path, sizeof path, "DOOM_FRAMES=%s", frames_path);
    const char *search = getenv("PATH");
    char *search_path = NULL;
    if (asprintf(&search_path, "PATH=%s", search ? search : "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin") < 0) return;
    char *arguments[] = {"sh", *command ? "-c" : NULL, (char *)command, NULL};
    char *environment[] = {search_path, path, "TERM=xterm-256color", "COLORTERM=truecolor", "PS1=\\w \\$ ", "HOME=/root", NULL};
    set_cooked(p);
    drop_typed(p);
    if (write(p->slave, "\x1b" "c", 2) < 0) atomic_store(&p->color, NOT_SENT);
    posix_spawn_file_actions_t files;
    posix_spawnattr_t attributes;
    sigset_t reset;
    sigemptyset(&reset);
    sigaddset(&reset, SIGPIPE);
    posix_spawn_file_actions_init(&files);
    posix_spawnattr_init(&attributes);
    posix_spawnattr_setflags(&attributes, POSIX_SPAWN_SETSID | POSIX_SPAWN_SETSIGDEF);
    posix_spawnattr_setsigdefault(&attributes, &reset);
    // The first terminal that a new session opens becomes its controlling terminal.
    posix_spawn_file_actions_addopen(&files, 0, tty, O_RDWR, 0);
    posix_spawn_file_actions_adddup2(&files, 0, 1);
    posix_spawn_file_actions_adddup2(&files, 0, 2);
    posix_spawn_file_actions_addchdir_np(&files, "/");
    int pid;
    if (!posix_spawn(&pid, "/bin/sh", &files, &attributes, arguments, environment)) atomic_store(&p->program, pid);
    posix_spawnattr_destroy(&attributes);
    posix_spawn_file_actions_destroy(&files);
    free(search_path);
}

static void reap_programs(void) {
    int pid;
    while ((pid = waitpid(-1, NULL, WNOHANG)) > 0)
        for (int i = 0; i < count; i++)
            if (atomic_load(&pixels[i].program) == pid) {
                pthread_mutex_lock(&commands);
                drop_typed(&pixels[i]);
                pthread_mutex_unlock(&commands);
                set_cooked(&pixels[i]);
                atomic_store(&pixels[i].color, NOT_SENT);
                atomic_store(&pixels[i].program, 0);
                break;
            }
}

// ---- Painter and readers ----

static char numbers[256][4];
static uint8_t number_length[256];

static int put_number(char *out, unsigned value) {
    memcpy(out, numbers[value], 3);
    return number_length[value];
}

// Fills a terminal of any size with one color, from the cursor on.
static int put_color(char *out, uint32_t color, int reset) {
    char *at = out;
    if (reset) at = stpcpy(at, "\x1b" "c");
    memcpy(at, "\x1b[48;2;", 7);
    at += 7;
    at += put_number(at, color >> 16 & 255);
    *at++ = ';';
    at += put_number(at, color >> 8 & 255);
    *at++ = ';';
    at += put_number(at, color & 255);
    memcpy(at, "m\x1b[J", 4);
    return (int)(at + 4 - out);
}

// Takes up to want bytes of this cycle's budget, and gives back the bytes it does not use.
static uint32_t reserve_cycle(uint32_t want) {
    uint32_t used = atomic_load(&cycle_bytes), take;
    do {
        take = MAX_CYCLE_BYTES - used < want ? MAX_CYCLE_BYTES - used : want;
        if (!take) return 0;
    } while (!atomic_compare_exchange_weak(&cycle_bytes, &used, used + take));
    return take;
}

// Reads what the kernel has ready, one of its buffers at most. Zero if that is nothing.
static int read_pixel(struct output *output, uint32_t i) {
    struct pixel *p = &pixels[i];
    size_t room = MAX_PRINTED - p->printed;
    uint32_t budget = reserve_cycle(room < READ_SIZE ? (uint32_t)room : READ_SIZE);
    if (!budget) return 0;
    output->data = grow(output->data, &output->room, output->size + READ_SIZE, 1);
    ssize_t n = read(p->master, output->data + output->size, budget);
    atomic_fetch_sub(&cycle_bytes, budget - (n > 0 ? (uint32_t)n : 0));
    if (n <= 0) return 0;
    output->chunks = grow(output->chunks, &output->chunk_room, output->chunk_count + 1, sizeof *output->chunks);
    output->chunks[output->chunk_count++] = (struct chunk){i, (uint32_t)n};
    output->size += (size_t)n;
    p->printed += (uint32_t)n;
    return 1;
}

// Writes the colors of some PTYs that follow each other and gives back which ones took them.
static int write_pixels(int from, int to, uint32_t *written) {
    int all = atomic_load_explicit(&paint_all, memory_order_relaxed), written_count = 0;
    for (int i = from; i < to; i++) {
        struct pixel *p = &pixels[i];
        uint32_t shown = atomic_load_explicit(&p->color, memory_order_relaxed);
        if ((shown == picture[i] && !all) || atomic_load_explicit(&p->program, memory_order_relaxed)) continue;
        char out[64];
        int length = put_color(out, picture[i], shown == NOT_SENT);
        ssize_t taken = write(p->slave, out, (size_t)length);
        // A stopped terminal (^S) takes nothing. Its pixel is tried again with the next picture.
        uint32_t color = taken == length ? picture[i] : taken > 0 || shown == NOT_SENT ? NOT_SENT : FADED;
        atomic_store_explicit(&p->color, color, memory_order_relaxed);
        if (taken > 0) written[written_count++] = (uint32_t)i;
    }
    return written_count;
}

// Reads what echo and programs print, and can wait a moment for it. Writes the typed bytes that a
// terminal has room for again.
static void read_watched(int wait) {
    struct epoll_event events[64];
    int ready = epoll_wait(watch, events, 64, wait);
    for (int e = 0; e < ready; e++) {
        if (events[e].events & EPOLLOUT) {
            pthread_mutex_lock(&commands);
            write_typed(&pixels[events[e].data.u32]);
            pthread_mutex_unlock(&commands);
        }
        while (read_pixel(&outputs[lane_count], events[e].data.u32)) {}
    }
}

// Averages the Doom pixels of every PTY.
static void take_picture(uint64_t seq) {
    const uint32_t *from = frames->pixels[seq & 1];
    for (int i = 0; i < count; i++) {
        const uint32_t *corner = from + (row_first + i / grid_w * row_step) * tile_h * FRAMES_W + i % grid_w * tile_w;
        if (tile_w * tile_h == 1) {
            picture[i] = *corner & 0xffffff;
            continue;
        }
        uint32_t r = 0, g = 0, b = 0, n = (uint32_t)(tile_w * tile_h);
        for (int y = 0; y < tile_h; y++)
            for (int x = 0; x < tile_w; x++) {
                uint32_t c = corner[y * FRAMES_W + x];
                r += c >> 16 & 255;
                g += c >> 8 & 255;
                b += c & 255;
            }
        picture[i] = (r / n) << 16 | (g / n) << 8 | b / n;
    }
}

// ---- Messages to the page ----

static void clear_outputs(void) {
    for (int i = 0; i <= lane_count; i++) outputs[i].chunk_count = outputs[i].size = 0;
    atomic_store(&cycle_bytes, 0);
}

// Puts everything that was read behind a header: which PTYs printed, as number << 16 | length in
// ascending order, and then the bytes of each.
static struct message *pack(struct message head, uint8_t **memory, size_t *room) {
    static size_t *offsets;
    if (!offsets && !(offsets = malloc((size_t)count * sizeof *offsets))) fail("out of memory");
    size_t total = 0;
    head.entries = head.painted = 0;
    for (int o = 0; o < lane_count; o++) head.painted += (uint32_t)outputs[o].chunk_count;
    for (int i = 0; i < count; i++) {
        offsets[i] = total;
        head.entries += pixels[i].printed > 0;
        total += pixels[i].printed;
    }
    head.length = (uint32_t)(sizeof head - 4 + head.entries * 4 + total);
    *memory = grow(*memory, room, head.length + 4, 1);
    memcpy(*memory, &head, sizeof head);
    uint32_t *entry = (uint32_t *)(*memory + sizeof head);
    uint8_t *data = (uint8_t *)(entry + head.entries);
    for (int i = 0; i < count; i++) {
        if (!pixels[i].printed) continue;
        *entry++ = (uint32_t)i << 16 | pixels[i].printed;
        pixels[i].printed = 0;
    }
    // The watched ones were read first.
    for (int o = lane_count; o >= 0; o--) {
        const uint8_t *from = outputs[o].data;
        for (size_t c = 0; c < outputs[o].chunk_count; c++) {
            struct chunk chunk = outputs[o].chunks[c];
            memcpy(data + offsets[chunk.pixel], from, chunk.length);
            offsets[chunk.pixel] += chunk.length;
            from += chunk.length;
        }
    }
    return (struct message *)*memory;
}

// ---- Commands from the page ----

static unsigned take_u16(const uint8_t *at) { return at[0] | (unsigned)at[1] << 8; }

// Returned by take_command for a complete command that is not valid. Zero means incomplete.
#define COMMAND_BAD ((size_t)-1)

// Each is a letter, mostly followed by the number of a PTY. Returns its length, zero for an
// incomplete one, COMMAND_BAD for an unknown one or one that cannot be valid.
static size_t take_command(const uint8_t *at, size_t left) {
    unsigned a = left >= 3 ? take_u16(at + 1) : 0, b = left >= 5 ? take_u16(at + 3) : 0;
    if (*at == 'a') { // a message was drawn: its number as two halves
        if (left < 5) return 0;
        uint32_t number = a | b << 16;
        // Only a newer number that names a sent message counts. Others come from an earlier viewer
        // or are wrong, and a number ahead of the messages would hold the stream back for good.
        if ((int32_t)(number - atomic_load(&acked)) > 0 && (int32_t)(atomic_load(&sent_number) - number) >= 0)
            atomic_store(&acked, number);
        return 5;
    }
    if (*at == 'k' && left >= 3) { // key for Doom: pressed, code
        uint32_t slot = atomic_load(&frames->keys_sent);
        atomic_store_explicit(&frames->keys[slot % FRAMES_KEYS], (uint16_t)(!!at[1] << 8 | at[2]), memory_order_relaxed);
        atomic_store_explicit(&frames->keys_sent, slot + 1, memory_order_release);
        return 3;
    }
    if (*at == 'l' && left >= 3) { // the mouse moved sideways: how far, signed
        atomic_fetch_add_explicit(&frames->turned, (uint32_t)(int16_t)a, memory_order_relaxed);
        return 3;
    }
    if (*at == 'm' && left >= 2) { // paint all PTYs with every picture, or only those that changed
        atomic_store(&paint_all, at[1]);
        return 2;
    }
    if (left < 3) return 0;
    if (!memchr("tsprxf", *at, sizeof "tsprxf" - 1) || a >= (unsigned)count) return COMMAND_BAD;
    struct pixel *p = &pixels[a];
    if (*at == 't') { // typed bytes
        if (left < 5 + (size_t)b) return 0;
        watch_pixel(p);
        type_bytes(p, at + 5, b);
        return 5 + b;
    }
    if (*at == 's') { // size: columns, rows
        if (left < 7) return 0;
        watch_pixel(p);
        set_size(p, b, take_u16(at + 5));
        return 7;
    }
    if (*at == 'p') { // reset the terminal and paint it again
        watch_pixel(p);
        atomic_store(&p->color, NOT_SENT);
        return 3;
    }
    if (*at == 'r') { // run a command
        char command[256] = "";
        if (left < 5) return 0;
        if (b >= sizeof command) return COMMAND_BAD;
        if (left < 5 + (size_t)b) return 0;
        watch_pixel(p);
        memcpy(command, at + 5, b);
        run_program(p, command);
        return 5 + b;
    }
    if (*at == 'x') { // hang up the program
        stop_program(p);
        return 3;
    }
    // 'f': hold the output back, or let it go on
    if (left < 4) return 0;
    watch_pixel(p);
    tcflow(p->slave, at[3] ? TCOOFF : TCOON);
    return 4;
}

// What the kernel knows about a PTY, as JSON.
static int describe(struct pixel *p, char *body, size_t size) {
    struct winsize shape = {0};
    struct termios modes = {0};
    int group = 0;
    char path[32], name[32] = "";
    ioctl(p->slave, TIOCGWINSZ, &shape);
    tcgetattr(p->slave, &modes);
    // Of the process in the foreground. The kernel keeps no name for a PTY without a program.
    if (atomic_load(&p->program) && !ioctl(p->master, TIOCGPGRP, &group) && group > 0) {
        snprintf(path, sizeof path, "/proc/%d/comm", group);
        FILE *file = fopen(path, "re");
        if (file) {
            if (fscanf(file, "%31[a-zA-Z0-9 _.-]", name) != 1) name[0] = 0;
            fclose(file);
        }
    }
    return snprintf(body, size,
                    "{\"cols\":%d,\"rows\":%d,\"program\":%d,\"group\":%d,\"name\":\"%s\",\"canonical\":%s,\"echo\":%s}",
                    shape.ws_col, shape.ws_row, atomic_load(&p->program), group, name,
                    modes.c_lflag & ICANON ? "true" : "false", modes.c_lflag & ECHO ? "true" : "false");
}

// ---- Start ----

static void open_pixels(void) {
    for (int i = 0; i < 256; i++) number_length[i] = (uint8_t)snprintf(numbers[i], 4, "%d", i);
    count = grid_w * grid_h;
    pixels = calloc((size_t)count, sizeof *pixels);
    picture = calloc((size_t)count, sizeof *picture);
    if (!pixels || !picture) fail("out of memory");
    watch = epoll_create1(EPOLL_CLOEXEC);
    uint64_t began = now_us();
    for (int i = 0; i < count; i++) {
        open_pixel(&pixels[i]);
        set_size(&pixels[i], 1, 1);
        atomic_store(&pixels[i].color, NOT_SENT);
    }
    printf("%d PTYs open after %.2f s, /dev/pts/%u to /dev/pts/%u\n", count, (double)(now_us() - began) / 1e6,
           pixels[0].number, pixels[count - 1].number);
}

// Waits for the file Doom publishes its pictures in.
static void open_frames(void) {
    for (int tries = 0;; tries++) {
        int fd = open(frames_path, O_RDWR | O_CLOEXEC);
        struct stat info;
        if (fd >= 0 && fstat(fd, &info) == 0 && info.st_size >= (off_t)sizeof *frames) {
            frames = mmap(NULL, sizeof *frames, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
            close(fd);
            if (frames == MAP_FAILED) fail("%s: %s", frames_path, strerror(errno));
            // Doom sets the header right after it creates the file.
            for (int waits = 0; atomic_load(&frames->magic) != FRAMES_MAGIC; waits++) {
                if (waits == 500) fail("%s: no header from Doom", frames_path);
                usleep(10000);
            }
            return;
        }
        if (fd >= 0) close(fd);
        if (tries == 100) fail("%s: no picture from Doom", frames_path);
        usleep(100000);
    }
}
