// Frame file for the wall and relay tests. "mkframes PATH PERIOD_NS SEQ [future]" writes the header
// and frame SEQ into PATH (an existing file keeps its size and is updated in place); "future"
// publishes it one hour ahead. "mkframes keys PATH" prints keys_sent.
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include "frames.h"
int main(int argc, char **argv) {
    if (argc == 3 && strcmp(argv[1], "keys") == 0) { // "mkframes keys PATH"
        int fd = open(argv[2], O_RDONLY);
        struct stat st;
        if (fd < 0 || fstat(fd, &st) || st.st_size < (off_t)sizeof(struct frames)) return 1;
        const struct frames *f = mmap(NULL, sizeof *f, PROT_READ, MAP_SHARED, fd, 0);
        if (f == MAP_FAILED) return 1;
        printf("%u %d\n", (unsigned)atomic_load(&f->keys_sent), (int)atomic_load(&f->turned));
        return 0;
    }
    if (argc != 4 && argc != 5) return 2;
    int future = argc == 5 && strcmp(argv[4], "future") == 0;
    uint64_t seq = strtoull(argv[3], NULL, 10);
    int fd = open(argv[1], O_RDWR | O_CREAT, 0644);
    if (fd < 0 || ftruncate(fd, sizeof(struct frames)) != 0) return 1;
    struct frames *f = mmap(NULL, sizeof *f, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (f == MAP_FAILED) return 1;
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    uint64_t now = (uint64_t)t.tv_sec * 1000000000u + (uint64_t)t.tv_nsec;
    f->width = FRAMES_W;
    f->height = FRAMES_H;
    f->period_ns = strtoull(argv[2], NULL, 10);
    // Each sequence number has its own color, so that a new frame changes the picture.
    for (int i = 0; i < FRAMES_W * FRAMES_H; i++) f->pixels[seq & 1][i] = (uint32_t)(seq * 0x101010u);
    atomic_store(&f->published_ns, now + (future ? 3600ull * 1000000000u : 0));
    atomic_store(&f->seq, seq);
    atomic_store(&f->magic, FRAMES_MAGIC);
    return 0;
}
