# Doom on pseudo-terminals in a Linux container

`doom` plays Doom without a window and publishes every frame in a shared file.
`wall` opens one pseudo-terminal (PTY) per tile of the picture, paints each PTY
with the color of its tile and reads back what the PTYs print. It also serves
the page that shows the terminals. The default grid is 40x25 (1,000 terminals of
8 x 8 pixels); `GRID=320x200` gives one terminal per pixel. A grid is columns x
rows, and the columns must divide 320 and the rows 200.

First build the page, as the [README of `examples/doom-web`](../doom-web/README.md) says. Then one command, from
the repository root, with Docker running:

```sh
examples/doom-pty/native.sh
```

It builds the image `doom-pty-native` (Debian, digest-pinned, with `doom` and
`wall`), starts the container `doom-pty-<pid>` and prints
`Open http://127.0.0.1:4500/`. Ctrl-C stops the container and removes it. If
Doom ends (or is killed) while the picture runs, the container prints a line
with its status; the page keeps the last picture.
Environment: `GRID` (default `40x25`), `PORT` (default `4500`, bound on
127.0.0.1 only), `PAGE` (the folder with `index.html`; default
`target/doom-web/dist`, built from `examples/doom-web`).

If the grid needs more terminals than the Docker VM allows, the launcher stops
before it starts and prints the command that raises the limit. The launcher
reads the pins of the Linux build (`examples/doom-linux/sources.env`) and passes
them to the image; `native/Dockerfile` has no pins of its own.

Limits:

- The Docker VM sets `kernel.pty.max` to 4096 by default. The PTYs that a
  container can open are `kernel.pty.max` minus `kernel.pty.reserve` (1024 in
  the VM), and the PTYs already in use (`kernel.pty.nr`) are taken from that. The
  launcher stops before starting a grid that does not fit in the free PTYs, says
  how many are free, and prints the command to raise the limit for the VM
  (`--privileged`, until Docker restarts). `GRID=320x200` needs a limit of at
  least 65,024 with nothing else in use.
- `--ulimit nofile=1048576:1048576` lets `wall` open one descriptor per
  connection and per terminal; `wall` raises its soft limit to the hard one.
- Nothing needs `--security-opt systempaths=unconfined` with the default
  container; `/dev/pts` and `/proc/sys/kernel/pty/max` are readable.
- `wall` runs only on Linux (it uses `TIOCGPTPEER`). It listens on loopback
  in the host, and `WALL_LISTEN_ALL` is set inside the container only so that
  Docker's port mapping can reach it.
- `wall` answers `GET /` with a redirect to `/index.html?server`. A request
  whose `Content-Length` is larger than its 1 MiB buffer gets 413. At most 64
  connections are served at once, and a request that does not arrive within 10
  seconds closes its connection.
- Typed input that a terminal does not take yet (its program does not read, and
  the kernel's buffer is full) waits, up to 4 MiB for all terminals together.
  Input beyond that is dropped and the request answers 400. The page shows
  nothing for it.
- Relay tiles (`relay`) wait 60 seconds for the frame file of Doom and then stop.

## Tests

`test/run.sh` checks `tab`, `wall`, `relay`, the key input of `doom` (with
doomgeneric's engine linked in) and the `ptys` benchmark of
`examples/doom-linux`. The programs are built with AddressSanitizer and UBSan,
and a report fails the test. The script runs in the image `doom-linux-build`
that `examples/doom-linux/build.sh` builds. It needs the folder
`examples/doom-linux` (for `ptys.c`) and the build volume (for doomgeneric's
sources):

```sh
docker run --rm --platform linux/arm64 \
  -v "$PWD/examples/doom-pty:/src:ro" \
  -v "$PWD/examples/doom-linux:/doom-linux:ro" \
  -v doom-linux-work:/work:ro \
  -e DOOMGENERIC=/work/src/doomgeneric/doomgeneric \
  doom-linux-build sh /src/test/run.sh
```

It prints `doom-pty tests passed`. `test/native-test.sh` checks the preflight of
`native.sh` with a stand-in for Docker; it needs no container. The `tab` cases run its input functions on
the host. The parts that need the Linux kernel (mounts, `posix_spawn` of `doom`,
the shared memory of the page) are not run by the tests.

The commands above were run on an arm64 host (Docker on Apple silicon). Not tested on x86-64.
