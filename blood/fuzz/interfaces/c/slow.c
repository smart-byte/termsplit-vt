/* Looks for short output that keeps one tsvt_write busy for long.
 *
 *   slow COLUMNS ROWS MILLISECONDS [PROCESSES]
 *
 * Fills a terminal, brings it into each of the states below and then repeats one sequence for 64 KiB:
 * every form of a control sequence with small and large parameters, and the other sequences of the list.
 * The slowest ones of a state are then tried in pairs. Prints each input whose longest single call took more
 * than MILLISECONDS of processor time in three runs, and "inputs=N slow=M". Exit 0 when there is none, 3 when
 * there is one, 2 for an error. Build it against the library that capi/c/build.sh makes:
 *
 *   clang -std=c11 -O1 -pthread -I LIBRARY_DIR slow.c LIBRARY_DIR/libtsvt.a -o slow */
#include "tsvt.h"

#include <errno.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

enum { INPUT = 65536, SLOWEST = 24, IMAGE_SIDE = 600 };

typedef struct {
    uint8_t *bytes;
    size_t length, capacity;
} Bytes;

typedef struct {
    const char *name, *text;
} State;

/* What follows the fill. `I` stands for 4,096 images with a placement each in the scrollback, `S` for a part of a
 * Sixel image in each row of the scrollback and for an image of its own in each cell of the first row. */
static const State states[] = {
    {"plain", ""},
    {"background", "\x1b[41m"},
    {"bottom", "\x1b[9999;1H"},
    {"bottom, background", "\x1b[41m\x1b[9999;1H"},
    {"two columns", "\x1b[?69h\x1b[2;3s\x1b[9999;2H"},
    {"two columns, insert", "\x1b[?69h\x1b[2;3s\x1b[4h\x1b[9999;2H"},
    {"two columns, reverse wrap", "\x1b[?69h\x1b[2;3s\x1b[?45;1045h\x1b[9999;3H"},
    {"side margins", "\x1b[?69h\x1b[2;9998s\x1b[9999;2H"},
    {"side margins, background", "\x1b[41m\x1b[?69h\x1b[2;9998s\x1b[9999;2H"},
    {"rows 2 to the last but one", "\x1b[2;199r\x1b[199;1H\x1b[41m"},
    {"rows 2 to the last", "\x1b[2r\x1b[9999;1H"},
    {"rows 1 and 2", "\x1b[1;2r\x1b[2;1H"},
    {"insert", "\x1b[4h"},
    {"insert, no wrap", "\x1b[4h\x1b[?7l"},
    {"protected", "\x1bVprotected\x1b[1\"q"},
    {"alternate screen", "\x1b[?1049h\x1b[41m"},
    {"prompt", "\x1b]133;A\x07\x1b[41m$ "},
    {"origin", "\x1b[?6h\x1b[45m"},
    {"line drawing", "\x1b(0"},
    {"no tab stops", "\x1b[3g"},
    {"grapheme clusters", "\x1b[?2027h"},
    {"rows of empty cells", "\x1b[2J\x1b[65;1;9999;9999;9999$x\x1b[1;9999;9999;9999$z"},
    {"images", "I"},
    {"images, rows 2 to the last but one", "I\x1b[2;199r\x1b[199;1H"},
    {"images, two columns", "I\x1b[?69h\x1b[2;3s\x1b[9999;2H"},
    {"Sixel images", "S"},
};

static const char *const others[] = {
    "\n", "\r\n", "\x0b", "\b", "\t", "\t\r", "\x1b[Z\x1b[9999G", "a", "ab\n", "\r", "\x07", "\x05", "\x0e\x0f", "\xe6\xbc\xa2", "e\xcc\x81", "\xf0\x9f\x91\xa9\xe2\x80\x8d", "\xff",
    "\x1b" "D", "\x1b" "E", "\x1b" "M", "\x1b" "H", "\x1b" "7", "\x1b" "8", "\x1b" "6", "\x1b" "9", "\x1b#8", "\x1b#8\x1b[9999S", "\x1b" "c", "\x1b(0", "\x1bZ",
    "a\x1b[65535b", "\xe6\xbc\xa2\x1b[65535b", "e\xcc\x81\x1b[65535b", "\x1b[31ma\x1b[65535b", "\x1b[41;4ma\x1b[65535b\x1b[9999S", "\x1b[H\x1b[9999X", "\x1b[H\x1b[9999@", "\x1b[H\x1b[P", "\x1b[H\x1b[@",
    "\x1b[H\x1b[L", "\x1b[H\x1b[M", "\x1b[H\x1bM", "\x1b[H\x1b[9999L", "\x1b[H\x1b[9999M", "\x1b[?1049h\x1b[?1049l", "\x1b[?47h\x1b[?47l", "\x1b[?3h\x1b[?3l", "\x1b[?5h\x1b[?5l",
    "\x1b[?2026h\x1b[?2026l", "\x1b[?69h\x1b[?69l", "\x1b[3g", "\x1b[?5W",
    "\x1b]0;t\x07", "\x1b]4;1;?\x07", "\x1b]104\x07", "\x1b]10;?\x07", "\x1b]11;#123456\x07", "\x1b]21;1=?\x1b\\", "\x1b]8;;a\x07", "\x1b]8;;http://a/\x07x\x1b]8;;\x07", "\x1b]133;A\x07", "\x1b]133;C\x07",
    "\x1b]7;file:///a\x07", "\x1b]52;c;YQ==\x07", "\x1b]52;c;?\x07", "\x1b]9;a\x07", "\x1b]22;text\x07", "\x1bP$qm\x1b\\", "\x1bP$q\"p\x1b\\", "\x1bP+q544e\x1b\\", "\x1bP1$r\x1b\\",
    "\x1b[>29;4:1:1:9999:9999 q", "\x1b[>0;4 q", "\x1b[>1;2:1:1 q",
    "\x1b_Ga=p,i=1,q=2\x1b\\", "\x1b_Ga=p,i=1,p=1,q=2\x1b\\", "\x1b_Ga=p,i=1,p=1,U=1,q=2\x1b\\", "\x1b_Ga=d\x1b\\", "\x1b_Ga=d,d=A\x1b\\", "\x1b_Ga=d,d=c\x1b\\", "\x1b_Ga=d,d=p,x=1,y=1\x1b\\",
    "\x1b_Ga=d,d=q,x=1,y=1,z=1\x1b\\", "\x1b_Ga=d,d=r,x=1,y=9999\x1b\\", "\x1b_Ga=d,d=x,x=1\x1b\\", "\x1b_Ga=d,d=y,y=1\x1b\\", "\x1b_Ga=d,d=z,z=0\x1b\\", "\x1b_Ga=d,d=i,i=1\x1b\\", "\x1b_Ga=d,d=I,i=1\x1b\\",
    "\x1b_Ga=d,d=n,I=1\x1b\\", "\x1b_Ga=t,f=24,s=1,v=1,q=2;AAAA\x1b\\", "\x1b_Ga=T,f=24,s=1,v=1,q=2;AAAA\x1b\\", "\x1b_Ga=q,i=1,f=24,s=1,v=1;AAAA\x1b\\", "\x1b_Ga=t,I=1,f=24,s=1,v=1,q=2;AAAA\x1b\\",
    "\x1b_Ga=p,i=1,p=2,P=1,Q=1,q=2\x1b\\", "\x1b_Ga=p,i=1,p=1,r=9999,q=2\x1b\\", "\x1b_Gm=1;AAAA\x1b\\", "\x1b_Gm=1;AAAA\x1b\\a",
    "\x1bPq~\x1b\\", "\x1bPq~\x1b\\\n", "\x1b[H\x1bPq~\x1b\\", "\x1bP0;1q@!50?@\x1b\\", "\x1bPq!9999~\x1b\\", "\x1bPq\"1;1;9999;9999\x1b\\", "\x1b[H\x1bPq\"1;1;9999;9999\x1b\\",
    "\x1bP0;1q\"1;1;9999;9999~\x1b\\", "\x1b[?1;1;0S", "\x1b[1;1;9999;9999;2;2$v",
};

static void *need(void *p)
{
    if (!p) { fprintf(stderr, "out of memory\n"); exit(2); }
    return p;
}

static void put(Bytes *b, const void *bytes, size_t n)
{
    if (b->length + n > b->capacity) {
        b->capacity = (b->length + n) * 2 + 64;
        b->bytes = need(realloc(b->bytes, b->capacity));
    }
    memcpy(b->bytes + b->length, bytes, n);
    b->length += n;
}

static void put_text(Bytes *b, const char *text) { put(b, text, strlen(text)); }

static double now(void)
{
    struct timespec t;
    clock_gettime(CLOCK_THREAD_CPUTIME_ID, &t);
    return (double)t.tv_sec * 1e3 + (double)t.tv_nsec * 1e-6;
}

/* `count` zero bytes as a zlib stream: one literal and then copies of 258 bytes, in the fixed code. */
static void put_zeros(Bytes *out, size_t count)
{
    uint32_t bits = 0, held = 0;
    uint8_t byte;
    put(out, "\x78\x01", 2);
#define PUT_BITS(value, n) for (int i_ = 0; i_ < (n); i_++) { bits |= (((uint32_t)(value) >> i_) & 1) << held; if (++held == 8) { byte = (uint8_t)bits; put(out, &byte, 1); bits = held = 0; } }
#define PUT_CODE(value, n) for (int k_ = (n) - 1; k_ >= 0; k_--) PUT_BITS((value) >> k_, 1)
    PUT_BITS(3, 3);
    PUT_CODE(0x30, 8);
    for (count--; count >= 258; count -= 258) { PUT_CODE(0xC5, 8); PUT_CODE(0, 5); }
    while (count--) PUT_CODE(0x30, 8);
    PUT_CODE(0, 7);
    while (held) PUT_BITS(0, 1);
}

static void put_base64(Bytes *out, const Bytes *in)
{
    static const char digits[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    for (size_t i = 0; i < in->length; i += 3) {
        uint32_t v = (uint32_t)in->bytes[i] << 16 | (i + 1 < in->length ? (uint32_t)in->bytes[i + 1] << 8 : 0) | (i + 2 < in->length ? in->bytes[i + 2] : 0);
        char four[4] = {digits[v >> 18], digits[v >> 12 & 63], i + 1 < in->length ? digits[v >> 6 & 63] : '=', i + 2 < in->length ? digits[v & 63] : '='};
        put(out, four, 4);
    }
}

/* A graphics command with a compressed image of IMAGE_SIDE pixels squared. */
static void put_image(Bytes *out, const char *keys)
{
    size_t count = (size_t)IMAGE_SIDE * IMAGE_SIDE * 4;
    /* Adler-32 of zeros: 1 in the low half, and the count in the high one. */
    uint32_t sum = (uint32_t)(count % 65521) << 16 | 1;
    uint8_t tail[4] = {(uint8_t)(sum >> 24), (uint8_t)(sum >> 16), (uint8_t)(sum >> 8), (uint8_t)sum};
    char head[200];
    Bytes packed = {0};
    put_zeros(&packed, count);
    put(&packed, tail, 4);
    snprintf(head, sizeof head, "\x1b_G%s,f=32,s=%d,v=%d,o=z,q=2;", keys, IMAGE_SIDE, IMAGE_SIDE);
    put_text(out, head);
    put_base64(out, &packed);
    put_text(out, "\x1b\\");
    free(packed.bytes);
}

/* A glyph whose outline has the most points, written in few bytes. */
static void put_glyph(Bytes *out, const char *keys)
{
    Bytes outline = {0};
    uint8_t head[14] = {0, 1, 0, 0, 0, 0, 0, 100, 0, 100, 0xFF, 0xFF, 0, 0};
    put(&outline, head, sizeof head);
    for (int i = 0; i < 256; i++) put(&outline, "\x39\xff", 2);
    put_text(out, "\x1b_25a1;r;");
    put_text(out, keys);
    put_text(out, ";fmt=glyf;reply=0;");
    put_base64(out, &outline);
    put_text(out, "\x1b\\");
    free(outline.bytes);
}

/* A Sixel image that sets every pixel of its first rows, over and over. */
static void put_sixel(Bytes *out)
{
    put_text(out, "\x1bPq");
    for (int i = 0; i < 2600; i++) put_text(out, "!4096~$");
    put_text(out, "\x1b\\");
}

/* Every sequence that is repeated, each on its own. */
static size_t sequences(Bytes **out)
{
    /* A private marker and an intermediate, as far as sequences with them exist. */
    static const char *const kinds[][2] = {{"", ""}, {"?", ""}, {">", ""}, {"=", ""}, {"<", ""}, {"", " "}, {"", "$"}, {"", "*"}, {"", "'"}, {"", "!"}, {"", "\""}, {"", "#"}, {"?", "$"}, {">", " "}};
    enum { KINDS = sizeof kinds / sizeof *kinds };
    static const char *const numbers[] = {"", "2", "3", "22", "9999", "1;1;9999;9999", "1;1;9999;9999;1", "1;1;9999;9999;1;2;2;1", "65;1;1;9999;9999", "233;1;1;9999;9999"};
    size_t count = 0, room = KINDS * 10 * 63 + sizeof others / sizeof *others + 17;
    Bytes *list = need(calloc(room, sizeof *list));
    char text[80];
    for (size_t i = 0; i < KINDS; i++)
        for (size_t n = 0; n < 10; n++)
            for (int final = '@'; final < 0x7F; final++) {
                snprintf(text, sizeof text, "\x1b[%s%s%s%c", kinds[i][0], numbers[n], kinds[i][1], final);
                put_text(&list[count++], text);
            }
    for (size_t i = 0; i < sizeof others / sizeof *others; i++) put_text(&list[count++], others[i]);
    put_image(&list[count++], "a=q,i=5000");
    put_image(&list[count++], "a=t,i=5000");
    put_image(&list[count++], "a=T,i=5000,p=1,C=1");
    put_image(&list[count], "a=t,i=5000");
    put_image(&list[count++], "a=f,i=5000,Y=16843009");
    put_image(&list[count], "a=t,i=5000");
    put_image(&list[count], "a=f,i=5000");
    for (int i = 0; i < 400; i++) put_text(&list[count], "\x1b_Ga=c,i=5000,r=1,c=2,q=2\x1b\\");
    count++;
    put_glyph(&list[count++], "cp=E000");
    put_glyph(&list[count], "cp=E001");
    put_glyph(&list[count++], "cp=E002");
    put_sixel(&list[count++]);
    *out = list;
    return count;
}

static void feed(tsvt_terminal t, const uint8_t *bytes, size_t n, double *longest)
{
    static uint8_t sink[65536];
    double total = 0;
    for (size_t at = 0; at < n && (!longest || total < 100);) {
        double start = now();
        size_t used = tsvt_write(t, bytes + at, n - at);
        double took = now() - start;
        if (used == 0 && tsvt_take_replies(t, sink, sizeof sink) == 0) { fprintf(stderr, "tsvt_write takes nothing\n"); exit(2); }
        while (tsvt_take_replies(t, sink, sizeof sink)) {}
        if (longest && took > *longest) *longest = took;
        total += took;
        at += used;
    }
}

/* The longest call, in milliseconds, while `a` and then `b` repeat. */
static double measure(unsigned cols, unsigned rows, const State *state, const Bytes *a, const Bytes *b)
{
    static const char *const fills[] = {"abcdefghij", "\xe6\xbc\xa2\xe5\xad\x97", "\x1b[38;5;1ma\x1b[38;5;2mb"};
    double longest = 0;
    tsvt_config c;
    tsvt_config_init(&c);
    c.cols = cols;
    c.rows = rows;
    c.scrollback_rows = 10000;
    c.graphics_bytes = 320000000;
    c.events = false;
    tsvt_terminal t = tsvt_new(&c);
    if (!t) { fprintf(stderr, "tsvt_new failed\n"); exit(2); }
    tsvt_set_cell_size(t, 8, 16);
    Bytes fill = {0}, input = {0};
    const char *kind = fills[(a->length + a->bytes[a->length - 1]) % 3];
    while (fill.length < (size_t)cols * (rows + 3) * strlen(kind) / (kind[0] == 'a' ? 10 : kind[0] == '\x1b' ? 2 : 4)) put_text(&fill, kind);
    put_text(&fill, "\x1b[m\x1b[H");
    const char *text = state->text;
    if (*text == 'I') {
        char command[90];
        text++;
        for (int i = 1; i <= 4096; i++) {
            snprintf(command, sizeof command, "\x1b_Ga=T,i=%d,f=24,s=1,v=1,q=2,C=1;AAAA\x1b\\", i);
            put_text(&fill, command);
        }
        put_text(&fill, "\x1b[9999S\x1b[9999S");
    }
    if (*text == 'S') {
        text++;
        for (int i = 0; i < 10000 / 256 + 2; i++) put_text(&fill, "\x1b[9999;1H\x1bPq\"1;1;8;4096\x1b\\");
        /* And one in each cell of the first row, so that no two neighbours have the same style. */
        put_text(&fill, "\x1b[H\x1b[?8452h");
        for (int i = 0; i < 10000; i++) put_text(&fill, "\x1bPq@\x1b\\");
        put_text(&fill, "\x1b[?8452l");
    }
    put_text(&fill, text);
    feed(t, fill.bytes, fill.length, NULL);
    while (input.length < INPUT) {
        put(&input, a->bytes, a->length);
        if (b) put(&input, b->bytes, b->length);
    }
    feed(t, input.bytes, input.length, &longest);
    tsvt_free(t);
    free(fill.bytes);
    free(input.bytes);
    return longest;
}

static void print_sequence(const Bytes *b)
{
    for (size_t i = 0; i < b->length && i < 90; i++) printf(b->bytes[i] < 0x20 || b->bytes[i] > 0x7E ? "\\x%02x" : "%c", b->bytes[i]);
    if (b->length > 90) printf("... (%zu bytes)", b->length);
}

static bool report(unsigned cols, unsigned rows, double limit, const State *state, const Bytes *a, const Bytes *b, double took)
{
    for (int i = 0; i < 2 && took > limit; i++) {
        double again = measure(cols, rows, state, a, b);
        if (again < took) took = again;
    }
    if (took <= limit) return false;
    printf("%8.1f ms  %-34s ", took, state->name);
    print_sequence(a);
    if (b) { printf(" + "); print_sequence(b); }
    printf("\n");
    return true;
}

static size_t try_state(unsigned cols, unsigned rows, double limit, const State *state, const Bytes *list, size_t count, size_t *inputs)
{
    size_t slow = 0, top[SLOWEST] = {0};
    double times[SLOWEST] = {0};
    for (size_t i = 0; i < count; i++) {
        double took = measure(cols, rows, state, &list[i], NULL);
        ++*inputs;
        if (took > limit && report(cols, rows, limit, state, &list[i], NULL, took)) { slow++; continue; }
        size_t k = 0;
        for (size_t j = 1; j < SLOWEST; j++) if (times[j] < times[k]) k = j;
        if (took > times[k]) { times[k] = took; top[k] = i; }
    }
    for (size_t i = 0; i < SLOWEST; i++)
        for (size_t j = 0; j < SLOWEST; j++) {
            if (i == j) continue;
            double took = measure(cols, rows, state, &list[top[i]], &list[top[j]]);
            ++*inputs;
            if (took > limit) slow += report(cols, rows, limit, state, &list[top[i]], &list[top[j]], took);
        }
    return slow;
}

int main(int argc, char **argv)
{
    if (argc < 4) { fprintf(stderr, "usage: slow COLUMNS ROWS MILLISECONDS [PROCESSES]\n"); return 2; }
    unsigned cols = (unsigned)strtoul(argv[1], NULL, 10), rows = (unsigned)strtoul(argv[2], NULL, 10);
    double limit = strtod(argv[3], NULL);
    size_t processes = argc > 4 ? strtoul(argv[4], NULL, 10) : 1, failed = 0;
    Bytes *list = NULL;
    size_t count = sequences(&list);
    if (cols == 0 || rows == 0 || limit <= 0 || processes == 0) { fprintf(stderr, "slow: not a number\n"); return 2; }
    for (size_t p = 0; p < processes; p++) {
        fflush(stdout);
        pid_t child = fork();
        if (child < 0) { perror("fork"); return 2; }
        if (child != 0) continue;
        size_t slow = 0, inputs = 0;
        for (size_t s = p; s < sizeof states / sizeof *states; s += processes) slow += try_state(cols, rows, limit, &states[s], list, count, &inputs);
        printf("inputs=%zu slow=%zu\n", inputs, slow);
        fflush(stdout);
        _exit(slow ? 3 : 0);
    }
    for (int status;;) {
        if (wait(&status) < 0) { if (errno == EINTR) continue; break; }
        if (!WIFEXITED(status)) { printf("signal %d\n", WTERMSIG(status)); failed = 3; }
        else if (WEXITSTATUS(status) != 0 && failed != 2) failed = (size_t)WEXITSTATUS(status);
    }
    return (int)failed;
}
