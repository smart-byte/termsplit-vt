// Shared frame file written by the Doom producer and mapped by everything that
// shows its picture. Frame `seq` lives in buffer `seq & 1`; the producer publishes it
// by storing `seq` last.
#include <stdatomic.h>
#include <stdint.h>

#define FRAMES_MAGIC 0x59545044u /* "DPTY" */
#define FRAMES_W 320
#define FRAMES_H 200
#define FRAMES_KEYS 64
#define FRAMES_NEW_GAME 1 /* a code no key has: starts a new game from any screen */

struct frames {
    _Atomic uint32_t magic; /* set once the header is valid */
    uint32_t width, height;
    uint64_t period_ns;            /* expected time between frames */
    _Atomic uint64_t seq;          /* newest complete frame, 0 = none yet */
    _Atomic uint64_t published_ns; /* CLOCK_MONOTONIC when seq was published */
    uint32_t pixels[2][FRAMES_W * FRAMES_H]; /* 0x00RRGGBB */
    /* Keys for Doom: number `n` is in `keys[n % FRAMES_KEYS]`, pressed << 8 | code of doomkeys.h
       or FRAMES_NEW_GAME. */
    _Atomic uint32_t keys_sent;
    _Atomic uint16_t keys[FRAMES_KEYS];
    _Atomic uint32_t turned; /* sum of the sideways mouse movement, wraps; to the right is positive */
};
