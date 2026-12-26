// One tile of the PTY demo. Shows a w x h block of the downscaled Doom image in
// its own terminal, one pixel per cell as a truecolor background, and writes
// only the cells that changed. The terminal title names the frame on screen
// and when it was written, "<seq>:<unix ms>", so a viewer can time the way
// from this PTY to its own screen.
// Usage: relay <frames> <image cols> <image rows> <x> <y> <w> <h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "frames.h"

static uint64_t now_ns(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (uint64_t)t.tv_sec * 1000000000u + (uint64_t)t.tv_nsec;
}

static uint64_t wall_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_REALTIME, &t);
    return (uint64_t)t.tv_sec * 1000u + (uint64_t)t.tv_nsec / 1000000u;
}

static void sleep_ns(uint64_t ns) {
    struct timespec t = {(time_t)(ns / 1000000000u), (long)(ns % 1000000000u)};
    nanosleep(&t, NULL);
}

static void write_all(const char *bytes, size_t len) {
    while (len) {
        ssize_t n = write(STDOUT_FILENO, bytes, len);
        if (n <= 0) exit(1);
        bytes += n;
        len -= (size_t)n;
    }
}

// How long relay waits for the producer's file before it gives up.
#ifndef RELAY_WAIT_NS
#define RELAY_WAIT_NS (60ull * 1000000000ull)
#endif

// Waits until the producer's file exists and is complete. NULL if that takes RELAY_WAIT_NS.
static const struct frames *map_frames(const char *path, ino_t *ino) {
    uint64_t until = now_ns() + RELAY_WAIT_NS;
    for (;; sleep_ns(50000000)) {
        if (now_ns() >= until) return NULL;
        int fd = open(path, O_RDONLY);
        if (fd < 0) continue;
        struct stat st;
        const struct frames *f = MAP_FAILED;
        if (fstat(fd, &st) == 0 && st.st_size >= (off_t)sizeof *f)
            f = mmap(NULL, sizeof *f, PROT_READ, MAP_SHARED, fd, 0);
        close(fd);
        if (f == MAP_FAILED) continue;
        // The period divides the time of the next frame, so a header without one is not used.
        while (atomic_load(&f->magic) != FRAMES_MAGIC || !f->period_ns) {
            if (now_ns() >= until) {
                munmap((void *)f, sizeof *f);
                return NULL;
            }
            sleep_ns(10000000);
        }
        *ino = st.st_ino;
        return f;
    }
}

int main(int argc, char **argv) {
    if (argc != 8) {
        fprintf(stderr, "usage: relay <frames> <image cols> <image rows> <x> <y> <w> <h>\n");
        return 2;
    }
    const char *path = argv[1];
    int cols = atoi(argv[2]), rows = atoi(argv[3]);
    int x0 = atoi(argv[4]), y0 = atoi(argv[5]), w = atoi(argv[6]), h = atoi(argv[7]);
    // The sums are compared by subtraction: x0 + w could overflow an int.
    if (cols < 1 || cols > FRAMES_W || rows < 1 || rows > FRAMES_H || x0 < 0 || y0 < 0 ||
        w < 1 || h < 1 || w > cols || x0 > cols - w || h > rows || y0 > rows - h) {
        fprintf(stderr, "relay: tile outside the image\n");
        return 2;
    }
    uint32_t *shown = malloc((size_t)w * h * sizeof *shown);
    char *out = malloc((size_t)w * h * 32 + 128);
    if (!shown || !out) return 1;
    memset(shown, 0xff, (size_t)w * h * sizeof *shown); // no real color: paints everything first

    ino_t ino;
    const struct frames *f = map_frames(path, &ino);
    if (!f) {
        fprintf(stderr, "relay: no frame file at %s\n", path);
        return 1;
    }
    // Hidden cursor and no autowrap: painting the last column never scrolls.
    write_all("\x1b[?25l\x1b[?7l", 11);

    uint64_t shown_seq = 0, next_check = 0;
    for (;;) {
        uint64_t seq = atomic_load_explicit(&f->seq, memory_order_acquire);
        if (seq && seq != shown_seq) {
            shown_seq = seq;
            const uint32_t *src = f->pixels[seq & 1];
            char *o = out;
            int changed = 0;
            for (int ty = 0; ty < h; ty++) {
                int placed = 0;
                uint32_t pen = 0xffffffffu;
                for (int tx = 0; tx < w; tx++) {
                    // Average the producer pixels under this output pixel.
                    int px = x0 + tx, py = y0 + ty;
                    int sx0 = px * FRAMES_W / cols, sx1 = (px + 1) * FRAMES_W / cols;
                    int sy0 = py * FRAMES_H / rows, sy1 = (py + 1) * FRAMES_H / rows;
                    uint32_t r = 0, g = 0, b = 0, n = 0;
                    for (int sy = sy0; sy < sy1; sy++)
                        for (int sx = sx0; sx < sx1; sx++, n++) {
                            uint32_t p = src[sy * FRAMES_W + sx];
                            r += p >> 16 & 255;
                            g += p >> 8 & 255;
                            b += p & 255;
                        }
                    uint32_t color = (r / n) << 16 | (g / n) << 8 | (b / n);
                    uint32_t *cell = &shown[ty * w + tx];
                    if (*cell == color) {
                        placed = 0;
                        continue;
                    }
                    *cell = color;
                    if (!changed++ && w * h > 1) {
                        memcpy(o, "\x1b[?2026h", 8);
                        o += 8;
                    }
                    if (!placed) o += sprintf(o, "\x1b[%d;%dH", ty + 1, tx + 1);
                    placed = 1;
                    if (color != pen)
                        o += sprintf(o, "\x1b[48;2;%u;%u;%um", color >> 16, color >> 8 & 255, color & 255);
                    pen = color;
                    *o++ = ' ';
                }
            }
            if (changed) {
                o += sprintf(o, "\x1b]2;%llu:%llu\x07", (unsigned long long)seq,
                             (unsigned long long)wall_ms());
                if (w * h > 1) {
                    memcpy(o, "\x1b[?2026l", 8);
                    o += 8;
                }
                write_all(out, (size_t)(o - out));
            }
        }

        uint64_t now = now_ns();
        if (now >= next_check) {
            // A restarted producer writes a new file; follow it.
            struct stat st;
            if (stat(path, &st) == 0 && st.st_ino != ino) {
                munmap((void *)f, sizeof *f);
                f = map_frames(path, &ino);
                if (!f) {
                    fprintf(stderr, "relay: no frame file at %s\n", path);
                    return 1;
                }
                shown_seq = 0;
            }
            next_check = now + 1000000000u;
        }
        // Wake just after the next frame is due, on the producer's frame grid
        // (it skips unchanged pictures, so the last one may be long ago).
        uint64_t due = atomic_load(&f->published_ns) + 500000u;
        if (due <= now) due += ((now - due) / f->period_ns + 1) * f->period_ns;
        // A timestamp in the future must not hold the picture back for longer than a period.
        if (due - now > f->period_ns) due = now + f->period_ns;
        sleep_ns(due - now);
    }
}
