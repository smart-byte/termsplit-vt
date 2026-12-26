// SPDX-License-Identifier: GPL-2.0-or-later
// doomgeneric platform layer without a window: puts every frame into a shared file and takes keys from it.
// Usage: doom -frames <path> [-fps N] -iwad freedoom1.wad [Doom options]
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>

#include "d_event.h"
#include "doomgeneric.h"
#include "doomstat.h"
#include "g_game.h"
#include "m_argv.h"

#include "frames.h"

void M_ClearMenus(void);

static struct frames *frames;
static const char *frames_path;
static uint64_t min_period_ns, last_publish_ns, start_ns;

static uint64_t now_ns(clockid_t clock) {
    struct timespec t;
    clock_gettime(clock, &t);
    return (uint64_t)t.tv_sec * 1000000000u + (uint64_t)t.tv_nsec;
}

static void remove_frames(void) { unlink(frames_path); }

static void on_signal(int sig) {
    remove_frames();
    signal(sig, SIG_DFL);
    raise(sig);
}

void DG_Init(void) {
    int arg = M_CheckParmWithArgs("-frames", 1);
    if (!arg) {
        fprintf(stderr, "doom: -frames <path> is required\n");
        exit(2);
    }
    frames_path = myargv[arg + 1];
    arg = M_CheckParmWithArgs("-fps", 1);
    int fps = arg ? atoi(myargv[arg + 1]) : 35;
    min_period_ns = fps > 0 && fps < 35 ? 1000000000u / fps : 0;

    // A fresh inode: relays still mapping an older run's file never see a
    // truncated mapping.
    unlink(frames_path);
    int fd = open(frames_path, O_RDWR | O_CREAT | O_EXCL, 0644);
    if (fd < 0 || ftruncate(fd, sizeof *frames) != 0) {
        perror(frames_path);
        exit(1);
    }
    frames = mmap(NULL, sizeof *frames, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (frames == MAP_FAILED) {
        perror("mmap");
        exit(1);
    }
    close(fd);
    frames->width = DOOMGENERIC_RESX;
    frames->height = DOOMGENERIC_RESY;
    frames->period_ns = min_period_ns ? min_period_ns : 1000000000u / 35;
    atomic_store(&frames->magic, FRAMES_MAGIC);
    atexit(remove_frames);
    signal(SIGHUP, on_signal);
    signal(SIGINT, on_signal);
    signal(SIGTERM, on_signal);
}

void DG_DrawFrame(void) {
    uint64_t now = now_ns(CLOCK_MONOTONIC);
    if (min_period_ns && now - last_publish_ns < min_period_ns) return;
    uint64_t seq = atomic_load_explicit(&frames->seq, memory_order_relaxed);
    // Doom redraws some tics twice; the same picture again within a tic is not a new frame.
    static int last_tic;
    if (seq && gametic == last_tic && !memcmp(frames->pixels[seq & 1], DG_ScreenBuffer, sizeof frames->pixels[0])) return;
    last_tic = gametic;
    last_publish_ns = now;
    seq++;
    memcpy(frames->pixels[seq & 1], DG_ScreenBuffer, sizeof frames->pixels[0]);
    atomic_store_explicit(&frames->published_ns, now, memory_order_relaxed);
    atomic_store_explicit(&frames->seq, seq, memory_order_release);
#ifdef __wasm__
    // The page waits for it, see tab.c.
    __builtin_wasm_memory_atomic_notify((int *)&frames->seq, 1);
#endif
}

void DG_SleepMs(uint32_t ms) { usleep(ms * 1000); }

uint32_t DG_GetTicksMs(void) {
    if (!start_ns) start_ns = now_ns(CLOCK_MONOTONIC);
    return (now_ns(CLOCK_MONOTONIC) - start_ns) / 1000000u;
}

int DG_GetKey(int *pressed, unsigned char *key) {
    static uint32_t taken;
    uint32_t sent = atomic_load_explicit(&frames->keys_sent, memory_order_acquire);
    // The writer can be further ahead than the ring holds; the older keys are gone.
    if (sent - taken > FRAMES_KEYS) taken = sent - FRAMES_KEYS;
    while (taken != sent) {
        uint16_t event = atomic_load_explicit(&frames->keys[taken++ % FRAMES_KEYS], memory_order_relaxed);
        *pressed = event >> 8;
        *key = event & 0xff;
        if (*key != FRAMES_NEW_GAME) return 1;
        if (*pressed) {
            M_ClearMenus();
            G_DeferedInitNew(sk_medium, 1, 1);
        }
    }
    // Doom keeps only the last mouse event of a tic, so all movement since the last call is one event.
    static uint32_t seen;
    uint32_t turned = atomic_load_explicit(&frames->turned, memory_order_relaxed);
    int32_t turn = (int32_t)(turned - seen);
    seen = turned;
    if (turn > INT16_MAX) turn = INT16_MAX;
    if (turn < INT16_MIN) turn = INT16_MIN;
    // In a menu the mouse would move the sliders.
    if (turn && !menuactive) D_PostEvent(&(event_t){.type = ev_mouse, .data2 = turn});
    return 0;
}

void DG_SetWindowTitle(const char *title) { (void)title; }

int main(int argc, char **argv) {
    doomgeneric_Create(argc, argv);
    for (;;) doomgeneric_Tick();
}
