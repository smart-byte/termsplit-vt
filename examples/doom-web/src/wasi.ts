/**
 * The slice of WASI preview 1 that doomgeneric imports, over an in-memory file
 * system: the IWAD to read, files Doom writes (config, saves) kept in memory,
 * and stdout/stderr to `log`.
 */
const ERRNO_BADF = 8;
const ERRNO_INVAL = 28;
const ERRNO_NOENT = 44;
const O_CREAT = 1;
const O_TRUNC = 8;
/** File descriptor of the only preopened directory, "/". */
const ROOT = 3;

export class ExitError extends Error {
  constructor(readonly code: number) {
    super(`Doom exited with status ${code}`);
  }
}

export function wasiImports(
  files: Map<string, Uint8Array>,
  memory: () => WebAssembly.Memory,
  log: (line: string) => void,
) {
  const open = new Map<number, { path: string; pos: number }>();
  let nextFd = ROOT + 1;
  const decoder = new TextDecoder();
  const pending = ["", "", ""];
  const view = () => new DataView(memory().buffer);
  const bytes = () => new Uint8Array(memory().buffer);
  const path = (ptr: number, len: number) =>
    decoder.decode(bytes().subarray(ptr, ptr + len)).replace(/^(\.?\/)+/, "");
  const iovecs = (ptr: number, count: number) =>
    Array.from({ length: count }, (_, i) => {
      const v = view();
      return [v.getUint32(ptr + i * 8, true), v.getUint32(ptr + i * 8 + 4, true)] as const;
    });

  return {
    fd_prestat_get(fd: number, out: number) {
      if (fd !== ROOT) return ERRNO_BADF;
      view().setUint8(out, 0);
      view().setUint32(out + 4, 1, true);
      return 0;
    },
    fd_prestat_dir_name(fd: number, ptr: number) {
      if (fd !== ROOT) return ERRNO_BADF;
      bytes()[ptr] = 0x2f;
      return 0;
    },
    fd_fdstat_get(fd: number, out: number) {
      // Character device for stdio, directory for the root, regular file otherwise.
      const type = fd < ROOT ? 2 : fd === ROOT ? 3 : open.has(fd) ? 4 : 0;
      if (!type) return ERRNO_BADF;
      const v = view();
      v.setUint8(out, type);
      v.setUint16(out + 2, 0, true);
      v.setBigUint64(out + 8, ~0n, true);
      v.setBigUint64(out + 16, ~0n, true);
      return 0;
    },
    fd_fdstat_set_flags: () => 0,
    path_open(
      dir: number,
      _lookup: number,
      ptr: number,
      len: number,
      oflags: number,
      _rights: bigint,
      _inherited: bigint,
      _flags: number,
      out: number,
    ) {
      if (dir !== ROOT) return ERRNO_BADF;
      const name = path(ptr, len);
      if (!files.has(name) && !(oflags & O_CREAT)) return ERRNO_NOENT;
      if (!files.has(name) || oflags & O_TRUNC) files.set(name, new Uint8Array(0));
      const fd = nextFd++;
      open.set(fd, { path: name, pos: 0 });
      view().setUint32(out, fd, true);
      return 0;
    },
    fd_read(fd: number, iovs: number, count: number, out: number) {
      const file = open.get(fd);
      let read = 0;
      if (file) {
        const data = files.get(file.path)!;
        for (const [ptr, len] of iovecs(iovs, count)) {
          const chunk = data.subarray(file.pos, file.pos + len);
          bytes().set(chunk, ptr);
          file.pos += chunk.length;
          read += chunk.length;
          if (chunk.length < len) break;
        }
      } else if (fd !== 0) return ERRNO_BADF;
      view().setUint32(out, read, true);
      return 0;
    },
    fd_write(fd: number, iovs: number, count: number, out: number) {
      const file = open.get(fd);
      if (!file && fd !== 1 && fd !== 2) return ERRNO_BADF;
      let written = 0;
      for (const [ptr, len] of iovecs(iovs, count)) {
        const chunk = bytes().slice(ptr, ptr + len);
        written += len;
        if (!file) {
          const lines = (pending[fd] + decoder.decode(chunk)).split("\n");
          pending[fd] = lines.pop()!;
          for (const line of lines) log(line);
          continue;
        }
        const data = files.get(file.path)!;
        const next = data.length < file.pos + len ? new Uint8Array(file.pos + len) : data;
        if (next !== data) next.set(data);
        next.set(chunk, file.pos);
        files.set(file.path, next);
        file.pos += len;
      }
      view().setUint32(out, written, true);
      return 0;
    },
    fd_seek(fd: number, offset: bigint, whence: number, out: number) {
      const file = open.get(fd);
      if (!file) return ERRNO_BADF;
      const base = [0, file.pos, files.get(file.path)!.length][whence];
      const pos = base + Number(offset);
      if (base === undefined || pos < 0) return ERRNO_INVAL;
      file.pos = pos;
      view().setBigUint64(out, BigInt(pos), true);
      return 0;
    },
    fd_close(fd: number) {
      return open.delete(fd) || fd <= ROOT ? 0 : ERRNO_BADF;
    },
    path_create_directory: () => 0,
    path_remove_directory: () => 0,
    path_rename: () => 0,
    path_unlink_file(dir: number, ptr: number, len: number) {
      files.delete(path(ptr, len));
      return dir === ROOT ? 0 : ERRNO_BADF;
    },
    proc_exit(code: number): never {
      throw new ExitError(code);
    },
  };
}
