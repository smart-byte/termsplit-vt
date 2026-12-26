// SPDX-License-Identifier: GPL-2.0-or-later
// Browser platform layer for doomgeneric (wasm32-wasi, CMAP256). The page's
// worker drives doom_tick() at Doom's 35 Hz and reads the 8-bit frame and the
// palette straight from linear memory; keys arrive through doom_key().
#include "doomgeneric.h"
#include "doomtype.h"
#include "i_video.h"

#define EXPORT(name) __attribute__((export_name(name)))
#define IMPORT(name) __attribute__((import_module("env"), import_name(name)))

IMPORT("now_ms") extern uint32_t js_now_ms(void);
IMPORT("sleep_ms") extern void js_sleep_ms(uint32_t ms);
IMPORT("draw_frame") extern void js_draw_frame(void);

#define KEY_QUEUE 64
static unsigned short key_queue[KEY_QUEUE];
static unsigned key_read, key_write;

void DG_Init(void) {}
void DG_DrawFrame(void) { js_draw_frame(); }
void DG_SleepMs(uint32_t ms) { js_sleep_ms(ms); }
uint32_t DG_GetTicksMs(void) { return js_now_ms(); }
void DG_SetWindowTitle(const char *title) { (void)title; }

// i_system.c shells out for an error dialog; the browser has no shell.
int system(const char *command) {
    (void)command;
    return -1;
}

int DG_GetKey(int *pressed, unsigned char *key) {
    if (key_read == key_write) return 0;
    unsigned short entry = key_queue[key_read++ % KEY_QUEUE];
    *pressed = entry >> 8;
    *key = entry & 0xff;
    return 1;
}

EXPORT("doom_key") void doom_key(int pressed, int key) {
    if (key_write - key_read < KEY_QUEUE)
        key_queue[key_write++ % KEY_QUEUE] = (unsigned short)((pressed != 0) << 8 | (key & 0xff));
}

// mode 0: title screen and demo loop; 1: straight into E1M1.
EXPORT("doom_start") void doom_start(int mode) {
    static char *demo[] = {"doom", "-iwad", "/freedoom1.wad"};
    static char *play[] = {"doom", "-iwad", "/freedoom1.wad", "-warp", "1", "1", "-skill", "3"};
    if (mode == 1) doomgeneric_Create(8, play);
    else doomgeneric_Create(3, demo);
}

EXPORT("doom_tick") void doom_tick(void) { doomgeneric_Tick(); }
EXPORT("doom_frame") pixel_t *doom_frame(void) { return DG_ScreenBuffer; }
EXPORT("doom_palette") struct color *doom_palette(void) { return colors; }

EXPORT("doom_palette_changed") int doom_palette_changed(void) {
    int changed = palette_changed;
    palette_changed = false;
    return changed;
}
