// Serves the page that shows a PTY for every pixel of Doom, and what those PTYs print. The browser
// sends back keys, sizes and programs to run. Linux only.
// Usage: wall -frames <path> -web <dir> [-port N] [-grid WxH] [-lanes N]
#include "pixels.h"

#include <arpa/inet.h>
#include <netinet/tcp.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/uio.h>

static const char *web_dir;
static int port = 4500;
static _Atomic uint32_t viewer; // number of the newest viewer

// ---- Lanes ----

static pthread_mutex_t paint_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t paint_start = PTHREAD_COND_INITIALIZER, paint_end = PTHREAD_COND_INITIALIZER;
static unsigned paints, painting;

// Paints every n-th row of the picture and reads each row back from the other ends. A read waits
// until the kernel has passed on what was written before.
static void paint_lane(int lane) {
    uint32_t written[FRAMES_W];
    for (int y = lane; y < grid_h; y += lane_count) {
        int written_count = write_pixels(y * grid_w, (y + 1) * grid_w, written);
        for (int i = 0; i < written_count; i++) read_pixel(&outputs[lane], written[i]);
    }
}

static void *lane_thread(void *argument) {
    for (unsigned done = 0;; done++) {
        pthread_mutex_lock(&paint_lock);
        while (paints == done) pthread_cond_wait(&paint_start, &paint_lock);
        pthread_mutex_unlock(&paint_lock);
        paint_lane((int)(intptr_t)argument);
        pthread_mutex_lock(&paint_lock);
        if (--painting == 0) pthread_cond_signal(&paint_end);
        pthread_mutex_unlock(&paint_lock);
    }
    return NULL;
}

static void paint_picture(void) {
    pthread_mutex_lock(&paint_lock);
    painting = (unsigned)lane_count;
    paints++;
    pthread_cond_broadcast(&paint_start);
    while (painting) pthread_cond_wait(&paint_end, &paint_lock);
    pthread_mutex_unlock(&paint_lock);
}

// ---- HTTP ----

static int send_all(int fd, struct iovec *parts, int part_count) {
    while (part_count) {
        ssize_t n = writev(fd, parts, part_count);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return 0;
        while (part_count && (size_t)n >= parts->iov_len) {
            n -= (ssize_t)parts->iov_len;
            parts++;
            part_count--;
        }
        if (part_count) {
            parts->iov_base = (char *)parts->iov_base + n;
            parts->iov_len -= (size_t)n;
        }
    }
    return 1;
}

static int respond(int fd, const char *status, const char *type, const void *body, size_t length) {
    char head[256];
    int n = snprintf(head, sizeof head,
                     "HTTP/1.1 %s\r\nContent-Type: %s\r\nContent-Length: %zu\r\nCache-Control: no-store\r\n\r\n", status,
                     type, length);
    struct iovec parts[2] = {{head, (size_t)n}, {(void *)body, length}};
    return send_all(fd, parts, length ? 2 : 1);
}

// The page in server mode, which is the one that talks to this process.
static int redirect_to_page(int fd) {
    static const char head[] = "HTTP/1.1 302 Found\r\nLocation: /index.html?server\r\nContent-Length: 0\r\n"
                               "Cache-Control: no-store\r\n\r\n";
    struct iovec part = {(void *)head, sizeof head - 1};
    return send_all(fd, &part, 1);
}

// Back to how the painter found it.
static void reset_pixel(struct pixel *p) {
    stop_program(p);
    tcflow(p->slave, TCOON);
    pthread_mutex_lock(&commands);
    drop_typed(p);
    pthread_mutex_unlock(&commands);
    set_size(p, 1, 1);
}

// A viewer that does not acknowledge a message within this time is dropped; it can connect again.
#define ACK_WAIT_US 10000000u

// Sends what the PTYs print until the viewer leaves or another one takes over.
static void stream(int fd, uint32_t me) {
    static const char head[] = "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nCache-Control: no-store\r\n"
                               "Connection: close\r\n\r\n";
    static uint8_t *memory;
    static size_t room;
    struct iovec part = {(void *)head, sizeof head - 1};
    if (!send_all(fd, &part, 1)) return;
    for (int i = 0; i < count; i++) {
        if (pixels[i].watched) reset_pixel(&pixels[i]);
        atomic_store(&pixels[i].color, NOT_SENT);
    }
    struct message message = {0};
    atomic_store(&acked, 0);
    atomic_store(&sent_number, 0);
    uint64_t waiting_since = 0;
    while (atomic_load(&viewer) == me) {
        if (message.number - atomic_load(&acked) >= IN_FLIGHT) {
            char byte;
            if (recv(fd, &byte, 1, MSG_PEEK | MSG_DONTWAIT) == 0) break;
            if (!waiting_since) waiting_since = now_us();
            else if (now_us() - waiting_since > ACK_WAIT_US) break;
            usleep(500);
            continue;
        }
        waiting_since = 0;
        clear_outputs();
        uint32_t seq = (uint32_t)atomic_load_explicit(&frames->seq, memory_order_acquire);
        int next = seq != message.picture;
        read_watched(!next);
        message.paint_us = 0;
        if (next) {
            reap_programs();
            uint64_t began = now_us();
            take_picture(seq);
            paint_picture();
            message.picture = seq;
            message.paint_us = (uint32_t)(now_us() - began);
        } else if (!outputs[lane_count].chunk_count) {
            continue;
        }
        struct rusage usage;
        getrusage(RUSAGE_SELF, &usage);
        message.cpu_us = (uint32_t)((usage.ru_utime.tv_sec + usage.ru_stime.tv_sec) * 1000000 + usage.ru_utime.tv_usec +
                                    usage.ru_stime.tv_usec);
        message.number++;
        atomic_store(&sent_number, message.number);
        struct message *packed = pack(message, &memory, &room);
        struct iovec whole = {packed, packed->length + 4};
        if (!send_all(fd, &whole, 1)) break;
    }
    if (atomic_load(&viewer) != me) {
        // An empty message says that another viewer took over.
        uint32_t end = 0;
        struct iovec last = {&end, sizeof end};
        send_all(fd, &last, 1);
    }
}

// Runs the commands of a request. False if one of them is invalid or incomplete, or typed bytes
// found no room.
static int take_input(const uint8_t *at, size_t length) {
    size_t taken;
    pthread_mutex_lock(&commands);
    uint32_t lost_before = typed_lost;
    while (length && (taken = take_command(at, length)) && taken != COMMAND_BAD) {
        at += taken;
        length -= taken;
    }
    int complete = !length && typed_lost == lost_before;
    pthread_mutex_unlock(&commands);
    return complete;
}

static int send_state(int fd, const char *number) {
    char body[256];
    size_t digits = strspn(number, "0123456789");
    unsigned long n = digits ? strtoul(number, NULL, 10) : 0;
    if (!digits || number[digits] || n >= (unsigned long)count) return respond(fd, "404 Not Found", "text/plain", "", 0);
    return respond(fd, "200 OK", "application/json", body, (size_t)describe(&pixels[n], body, sizeof body));
}

static int send_file(int fd, const char *path) {
    static const char *const types[][2] = {{".html", "text/html; charset=utf-8"}, {".js", "text/javascript"},
                                           {".css", "text/css"},                  {".wasm", "application/wasm"},
                                           {".woff2", "font/woff2"},              {".svg", "image/svg+xml"}};
    char name[512];
    const char *type = "application/octet-stream";
    struct stat info;
    if (strstr(path, "..") || snprintf(name, sizeof name, "%s%s", web_dir, path) >= (int)sizeof name)
        return respond(fd, "404 Not Found", "text/plain", "", 0);
    int file = open(name, O_RDONLY | O_CLOEXEC);
    if (file < 0 || fstat(file, &info) || !S_ISREG(info.st_mode)) {
        if (file >= 0) close(file);
        return respond(fd, "404 Not Found", "text/plain", "", 0);
    }
    for (size_t i = 0; i < sizeof types / sizeof *types; i++) {
        size_t a = strlen(name), b = strlen(types[i][0]);
        if (a > b && !strcmp(name + a - b, types[i][0])) type = types[i][1];
    }
    void *body = info.st_size ? mmap(NULL, (size_t)info.st_size, PROT_READ, MAP_PRIVATE, file, 0) : NULL;
    close(file);
    if (body == MAP_FAILED) return 0;
    int sent = respond(fd, "200 OK", type, body, (size_t)info.st_size);
    if (body) munmap(body, (size_t)info.st_size);
    return sent;
}

// The value of a header, or an empty string.
static const char *header(const char *head, const char *name, char *value, size_t size) {
    size_t length = strlen(name);
    value[0] = 0;
    for (const char *line = strstr(head, "\r\n"); line; line = strstr(line, "\r\n")) {
        line += 2;
        if (strncasecmp(line, name, length) || line[length] != ':') continue;
        const char *from = line + length + 1;
        while (*from == ' ') from++;
        size_t n = strcspn(from, "\r\n");
        if (n < size) {
            memcpy(value, from, n);
            value[n] = 0;
        }
        break;
    }
    return value;
}

// A page of another site must not reach the shells: it cannot name this host, and the browser says
// where a request comes from.
static int allowed(const char *head) {
    char value[128];
    header(head, "Host", value, sizeof value);
    size_t host = strcspn(value, ":");
    if (!(host == 9 && (!strncmp(value, "localhost", 9) || !strncmp(value, "127.0.0.1", 9)))) return 0;
    header(head, "Sec-Fetch-Site", value, sizeof value);
    return !value[0] || !strcmp(value, "same-origin") || !strcmp(value, "none");
}

// Connections served at the same time; the others are closed at once. Each has a thread and a buffer.
#define MAX_CONNECTIONS 64
// A request that does not arrive in this time is dropped, so that an idle connection frees its thread.
#define REQUEST_TIMEOUT_S 10
static _Atomic int connections;

static void *serve(void *argument) {
    int fd = (int)(intptr_t)argument;
    static const size_t room = 1 << 20;
    struct timeval wait = {REQUEST_TIMEOUT_S, 0};
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &wait, sizeof wait);
    char *buffer = malloc(room + 1);
    size_t filled = 0;
    while (buffer) {
        buffer[filled] = 0;
        char *body = strstr(buffer, "\r\n\r\n");
        size_t needed = 0;
        if (body) {
            body += 4;
            char value[32];
            char saved = *body;
            *body = 0;
            size_t length = strtoul(header(buffer, "Content-Length", value, sizeof value), NULL, 10);
            *body = saved;
            // Checked before the addition: a length near SIZE_MAX would wrap and look complete.
            if (length > room) {
                respond(fd, "413 Payload Too Large", "text/plain", "", 0);
                break;
            }
            needed = (size_t)(body - buffer) + length;
        }
        if (!body || filled < needed) {
            if (needed > room || filled == room) break;
            ssize_t n = read(fd, buffer + filled, room - filled);
            if (n <= 0) break;
            filled += (size_t)n;
            continue;
        }
        char method[8] = "", path[256] = "";
        char saved = *body;
        *body = 0;
        int known = sscanf(buffer, "%7s %255[^ ?]", method, path) == 2 && allowed(buffer);
        *body = saved;
        int open_still;
        if (!known) {
            open_still = respond(fd, "403 Forbidden", "text/plain", "", 0);
        } else if (!strcmp(method, "POST") && !strcmp(path, "/input")) {
            int fine = take_input((const uint8_t *)body, needed - (size_t)(body - buffer));
            open_still = respond(fd, fine ? "204 No Content" : "400 Bad Request", "text/plain", "", 0);
        } else if (!strcmp(path, "/stream")) {
            uint32_t me = atomic_fetch_add(&viewer, 1) + 1;
            // The PTYs have one reader at a time.
            static pthread_mutex_t watching = PTHREAD_MUTEX_INITIALIZER;
            pthread_mutex_lock(&watching);
            if (atomic_load(&viewer) == me) stream(fd, me);
            pthread_mutex_unlock(&watching);
            break;
        } else if (!strncmp(path, "/pty/", 5)) {
            open_still = send_state(fd, path + 5);
        } else if (!strcmp(path, "/info")) {
            // Columns, rows, then the number of every PTY in /dev/pts.
            uint32_t *info = malloc(((size_t)count + 2) * 4);
            if (!info) break;
            info[0] = (uint32_t)grid_w;
            info[1] = (uint32_t)grid_h;
            for (int i = 0; i < count; i++) info[i + 2] = pixels[i].number;
            open_still = respond(fd, "200 OK", "application/octet-stream", info, ((size_t)count + 2) * 4);
            free(info);
        } else if (!strcmp(path, "/")) {
            open_still = redirect_to_page(fd);
        } else {
            open_still = send_file(fd, path);
        }
        if (!open_still) break;
        memmove(buffer, buffer + needed, filled - needed);
        filled -= needed;
    }
    free(buffer);
    close(fd);
    atomic_fetch_sub(&connections, 1);
    return NULL;
}

// ---- Start ----

// Starts a detached thread. Returns the error number of pthread_create, zero on success.
static int start_thread(void *(*run)(void *), void *argument) {
    pthread_t thread;
    pthread_attr_t attributes;
    pthread_attr_init(&attributes);
    pthread_attr_setdetachstate(&attributes, PTHREAD_CREATE_DETACHED);
    pthread_attr_setstacksize(&attributes, 256 * 1024);
    int error = pthread_create(&thread, &attributes, run, argument);
    pthread_attr_destroy(&attributes);
    return error;
}

int main(int argc, char **argv) {
    lane_count = (int)sysconf(_SC_NPROCESSORS_ONLN);
    for (int i = 1; i + 1 < argc; i += 2) {
        const char *name = argv[i], *value = argv[i + 1];
        if (!strcmp(name, "-frames")) frames_path = value;
        else if (!strcmp(name, "-web")) web_dir = value;
        else if (!strcmp(name, "-port")) port = atoi(value);
        else if (!strcmp(name, "-lanes")) lane_count = atoi(value);
        else if (strcmp(name, "-grid") || sscanf(value, "%dx%d", &grid_w, &grid_h) != 2) fail("unknown option %s", name);
    }
    if (!frames_path || !web_dir) fail("-frames and -web are required");
    if (grid_w < 1 || grid_h < 1 || FRAMES_W % grid_w || FRAMES_H % grid_h) fail("the grid must divide 320x200");
    tile_w = FRAMES_W / grid_w;
    tile_h = FRAMES_H / grid_h;
    lane_count = lane_count < 1 ? 1 : lane_count > MAX_LANES ? MAX_LANES : lane_count;
    signal(SIGPIPE, SIG_IGN);

    struct rlimit files = {0, 0};
    getrlimit(RLIMIT_NOFILE, &files);
    files.rlim_cur = files.rlim_max;
    setrlimit(RLIMIT_NOFILE, &files);
    open_pixels();
    open_frames();
    for (int i = 0; i < lane_count; i++)
        if (start_thread(lane_thread, (void *)(intptr_t)i)) fail("no thread for a lane");

    int listener = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0), on = 1;
    struct sockaddr_in address = {.sin_family = AF_INET, .sin_port = htons((uint16_t)port)};
    address.sin_addr.s_addr = htonl(getenv("WALL_LISTEN_ALL") ? INADDR_ANY : INADDR_LOOPBACK);
    setsockopt(listener, SOL_SOCKET, SO_REUSEADDR, &on, sizeof on);
    if (bind(listener, (struct sockaddr *)&address, sizeof address) || listen(listener, 16))
        fail("port %d: %s", port, strerror(errno));
    printf("listening on port %d\n", port);
    fflush(stdout);
    for (;;) {
        int fd = accept4(listener, NULL, NULL, SOCK_CLOEXEC);
        if (fd < 0) continue;
        setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &on, sizeof on);
        if (atomic_fetch_add(&connections, 1) >= MAX_CONNECTIONS || start_thread(serve, (void *)(intptr_t)fd)) {
            atomic_fetch_sub(&connections, 1);
            close(fd);
        }
    }
}
