// ptys COUNT ROUNDS BATCH: what one colored cell through each of COUNT pseudo terminals costs.
// Runs as the first process (rdinit=/bin/ptys) or from a shell.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mount.h>
#include <sys/reboot.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

static double now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1e3 + t.tv_nsec * 1e-6; }
static void die(const char *what, int i) { printf("%s %d: %s\n", what, i, strerror(errno)); if (getpid() == 1) reboot(RB_POWER_OFF); exit(1); }
static long free_kb(void) {
    char text[4096] = {0}; int f = open("/proc/meminfo", O_RDONLY); if (f < 0) return 0;
    read(f, text, sizeof text - 1); close(f); char *at = strstr(text, "MemFree:"); return at ? atol(at + 8) : 0;
}
static void put(const char *path, const char *text) { int f = open(path, O_WRONLY); if (f < 0 || write(f, text, strlen(text)) < 0) die(path, 0); close(f); }
// Reads what a non-blocking PTY has, waiting up to a second for it. -1 if nothing came.
static ssize_t read_wait(int fd, char *buf, size_t size) {
    for (;;) {
        ssize_t n = read(fd, buf, size);
        if (n >= 0 || errno != EAGAIN) return n;
        struct pollfd wait = {fd, POLLIN, 0};
        if (poll(&wait, 1, 1000) <= 0) return -1;
    }
}

int main(int argc, char **argv) {
    int count = argc > 1 ? atoi(argv[1]) : 1000, rounds = argc > 2 ? atoi(argv[2]) : 5, batch = argc > 3 ? atoi(argv[3]) : 320;
    setvbuf(stdout, 0, _IOLBF, 0);
    if (count < 1 || count > 1000000 || batch < 1) {
        printf("ptys COUNT ROUNDS BATCH: COUNT from 1 to 1000000, BATCH at least 1\n");
        if (getpid() == 1) reboot(RB_POWER_OFF);
        return 2;
    }
    if (getpid() == 1) {
        mount("proc", "/proc", "proc", 0, 0); mount("dev", "/dev", "devtmpfs", 0, 0); mkdir("/dev/pts", 0755);
        if (mount("devpts", "/dev/pts", "devpts", 0, "ptmxmode=666,mode=620")) die("devpts", 0);
        put("/proc/sys/kernel/pty/max", "1000000");
    }
    struct rlimit files = {1 << 20, 1 << 20}; if (setrlimit(RLIMIT_NOFILE, &files)) die("rlimit", 0);
    int *master = calloc(count, sizeof(int)), *slave = calloc(count, sizeof(int));
    if (!master || !slave) die("memory", 0);
    long before = free_kb(); double began = now();
    for (int i = 0; i < count; i++) {
        int unlock = 0; master[i] = open("/dev/pts/ptmx", O_RDWR | O_NOCTTY | O_CLOEXEC | O_NONBLOCK); if (master[i] < 0) die("ptmx", i);
        if (ioctl(master[i], TIOCSPTLCK, &unlock)) die("unlock", i);
        slave[i] = ioctl(master[i], TIOCGPTPEER, O_RDWR | O_NOCTTY | O_CLOEXEC); if (slave[i] < 0) die("peer", i);
    }
    double opened = now() - began; long used = before - free_kb();
    printf("%d PTYs open in %.0f ms, %.2f us each, %.1f KB each\n", count, opened, opened * 1e3 / count, (double)used / count);
    static char numbers[256][4]; static unsigned char lengths[256];
    for (int i = 0; i < 256; i++) lengths[i] = snprintf(numbers[i], 4, "%d", i);
    struct sched_param first = {.sched_priority = 1};
    if (!getenv("NORMAL") && syscall(SYS_sched_setscheduler, 0, SCHED_FIFO, &first)) die("fifo", 0);
    unsigned seed = 1; long bytes = 0; char line[64], back[4096];
    for (int r = 0; r < rounds; r++) {
        double t0 = now(), writing = 0, reading = 0; bytes = 0;
        for (int from = 0; from < count; from += batch) {
            int to = from + batch < count ? from + batch : count; double a = now();
            for (int i = from; i < to; i++) {
                seed = seed * 1103515245 + 12345;
                char *at = line; memcpy(at, "\x1b[48;2;", 7); at += 7;
                for (int k = 8; k <= 24; k += 8) { memcpy(at, numbers[seed >> k & 255], 3); at += lengths[seed >> k & 255]; *at++ = ';'; }
                memcpy(at - 1, "m\x1b[J", 4); int n = at + 3 - line;
                if (write(slave[i], line, n) != n) die("write", i);
            }
            struct pollfd last = {master[to - 1], POLLIN, 0}; poll(&last, 1, 1000); double b = now(); writing += b - a;
            for (int i = from; i < to; i++) { ssize_t n = read_wait(master[i], back, sizeof back); if (n <= 0) die("no output within a second", i); bytes += n; }
            reading += now() - b;
        }
        double t = now() - t0;
        printf("round %d: %.1f ms, %.2f us per PTY (write %.2f, read %.2f), %.1f bytes\n", r, t, t * 1e3 / count, writing * 1e3 / count, reading * 1e3 / count, (double)bytes / count);
    }
    printf("after use %.1f KB each\n", (double)(before - free_kb()) / count);
    if (getpid() == 1) reboot(RB_POWER_OFF);
}
