// SPDX-License-Identifier: GPL-2.0-or-later
// Tests of doom's key input, with doomgeneric's engine linked in. doom.c is included whole, so the
// test can set up the frame file that DG_Init would create.
#define main doom_main
#include "../doom.c"
#undef main

int main(void) {
    int pressed = 0;
    unsigned char key = 0;
    struct frames *shared = calloc(1, sizeof *shared);
    if (!shared) return 1;
    frames = shared;

    // A writer far ahead of the reader: the reader skips what the ring no longer holds, and returns.
    // Each of the newest keys is a release of the new-game key, which makes the reader go on.
    uint32_t far = 0xfffffff0u;
    for (int i = 0; i < FRAMES_KEYS; i++) shared->keys[i] = FRAMES_NEW_GAME;
    atomic_store(&shared->keys_sent, far);
    struct timespec began, ended;
    clock_gettime(CLOCK_MONOTONIC, &began);
    int got = DG_GetKey(&pressed, &key);
    clock_gettime(CLOCK_MONOTONIC, &ended);
    if (got) return 3;
    // Reading four billion keys takes seconds; reading the ring takes microseconds.
    double seconds = (double)(ended.tv_sec - began.tv_sec) + (double)(ended.tv_nsec - began.tv_nsec) / 1e9;
    if (seconds > 1) return 6;

    // A key press after that is read once.
    shared->keys[far % FRAMES_KEYS] = (uint16_t)(1 << 8 | 0x41);
    atomic_store(&shared->keys_sent, far + 1);
    if (!DG_GetKey(&pressed, &key) || pressed != 1 || key != 0x41) return 4;
    if (DG_GetKey(&pressed, &key)) return 5;

    // The mouse movement since the last call is one event, and none in a menu.
    while (D_PopEvent()) {
    }
    atomic_fetch_add(&shared->turned, 500);
    atomic_fetch_add(&shared->turned, (uint32_t)-800);
    if (DG_GetKey(&pressed, &key)) return 7;
    event_t *event = D_PopEvent();
    if (!event || event->type != ev_mouse || event->data1 || event->data2 != -300 || event->data3) return 7;
    if (DG_GetKey(&pressed, &key) || D_PopEvent()) return 8;
    menuactive = 1;
    atomic_fetch_add(&shared->turned, 40);
    if (DG_GetKey(&pressed, &key) || D_PopEvent()) return 9;
    menuactive = 0;
    if (DG_GetKey(&pressed, &key) || D_PopEvent()) return 9;
    // A sum beyond Doom's 16 bits is cut, not wrapped.
    atomic_fetch_add(&shared->turned, 1u << 30);
    if (DG_GetKey(&pressed, &key) || !(event = D_PopEvent()) || event->data2 != INT16_MAX) return 10;
    printf("ok\n");
    return 0;
}
