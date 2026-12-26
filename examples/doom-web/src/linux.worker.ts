/// <reference lib="webworker" />
// A computer with one CPU that runs Linux, compiled to WebAssembly. All threads of the kernel are on
// this worker: one that waits is a suspended call (JavaScript Promise Integration). Programs are
// modules of their own in the memory of the machine, which the page shares. The kernel describes its
// side of this file in arch/wasm/include/asm/host.h.

export interface Machine {
  /** The bytes of the kernel's module. WebKit can crash when workers share a compiled one. */
  kernel: Uint8Array<ArrayBuffer>;
  memory: WebAssembly.Memory;
  /** What is typed on its console: how much was read and written in all, then a ring of bytes. */
  input: SharedArrayBuffer;
  commandLine: string;
}
export type Event = { type: "console"; bytes: Uint8Array } | { type: "stopped"; reason: string };

type Code = Record<string, (...args: number[]) => number>;
/** A program of a thread, and the instance that runs it. */
interface Program {
  module: WebAssembly.Module;
  base: number;
  tableSize: number;
  code?: Code;
  table?: WebAssembly.Table;
  stack?: WebAssembly.Global;
}
/** How the kernel entered a program. A fork enters it the same way again to restore its calls. */
interface Entry {
  kind: number;
  argument: number;
}
interface Thread {
  program?: Program;
  entry?: Entry;
  /** A fork in progress: where the calls of the program are saved, and its result once known. */
  fork?: { buffer: number; result?: number };
  /** Signal handlers that run, and an exception that left one. */
  handlers: number;
  thrown?: unknown;
}

const { promising, Suspending } = WebAssembly as unknown as {
  promising(code: unknown): (...args: number[]) => Promise<number>;
  Suspending: new (code: (...args: number[]) => Promise<number | void>) => WebAssembly.ImportValue;
};
const [CLONED, FORKED] = [1, 2];
const [RETURNED, THREW, NOT_CALLABLE] = [0, 1, 2];
const [ENOEXEC, ENOSYS] = [8, 38];
/** The first functions of a table stand for no function and for two special signal handlers. */
const TABLE_BASE = 2;
const EXITED = Symbol("the thread has ended");
const UNWOUND = Symbol("the program was replaced");

const post = (event: Event) => (self as DedicatedWorkerGlobalScope).postMessage(event);

async function boot({ kernel: code, memory, input, commandLine }: Machine): Promise<void> {
  const bytes = new Uint8Array(memory.buffer);
  const typed = new Uint8Array(input, 8);
  const cursors = new Int32Array(input, 0, 2);
  const copy = (at: number, size: number) => bytes.slice(at >>> 0, (at >>> 0) + (size >>> 0));

  let running: Thread = { handlers: 0 };
  /** The thread that goes on as soon as the running one waits or ends. */
  let next = running;
  const waiting = new Map<number, { thread: Thread; go: () => void }>();
  /** Threads with a program that the kernel has yet to start, by the address of their task. */
  const announced = new Map<number, Thread>();

  const global = (value: number, mutable = false) =>
    new WebAssembly.Global({ value: "i32", mutable }, value);

  function load(program: Program, stack: number, relocate = true): Program {
    program.stack = global(stack, true);
    program.table = new WebAssembly.Table({
      initial: program.tableSize + TABLE_BASE,
      element: "anyfunc",
    });
    program.code = new WebAssembly.Instance(program.module, {
      env: {
        memory,
        __memory_base: global(program.base),
        __table_base: global(TABLE_BASE),
        __stack_pointer: program.stack,
        __indirect_function_table: program.table,
      },
      linux: { syscall: kernel.wasm_syscall, fork },
    }).exports as Code;
    if (relocate) program.code.__wasm_apply_data_relocs?.();
    return program;
  }

  /**
   * Called twice by a program that forks. The first call makes it leave all of its functions, which
   * saves them (Asyncify). `user_run` then forks and enters it again, up to the second call.
   */
  function fork(buffer: number, size: number): number {
    const { program, handlers } = running;
    const code = program!.code!;
    const result = running.fork?.result;
    if (result !== undefined) {
      code.asyncify_stop_rewind();
      running.fork = undefined;
      return result;
    }
    if (!code.asyncify_start_unwind || handlers || size >>> 0 < 16) return -ENOSYS;
    buffer >>>= 0;
    new Uint32Array(memory.buffer, buffer, 2).set([buffer + 8, buffer + (size >>> 0)]);
    running.fork = { buffer };
    code.asyncify_start_unwind(buffer);
    return 0;
  }

  const host = {
    thread_wake(word: number) {
      const found = waiting.get(word);
      if (!found) return;
      waiting.delete(word);
      next = found.thread;
      found.go();
    },
    thread_wait: new Suspending((word) => {
      const thread = running;
      running = next;
      return new Promise((go) => waiting.set(word, { thread, go }));
    }),
    spawn_thread(task: number, stack: number) {
      next = announced.get(task) ?? { handlers: 0 };
      announced.delete(task);
      queueMicrotask(() => run(kernel.wasm_thread_entry, task, stack));
    },
    thread_exit() {
      running = next;
      throw EXITED;
    },
    halt(reason: number) {
      post({ type: "stopped", reason: ["off", "restart", "panic"][reason] });
      throw EXITED;
    },

    clock_ns: () => performance.now() * 1e6,
    clock_realtime_ns: () => BigInt(Date.now()) * 1_000_000n,
    random(at: number, size: number) {
      // Shared memory is not allowed, nor more than this at once.
      for (let done = 0; done < size; done += 65536)
        bytes.set(
          crypto.getRandomValues(new Uint8Array(Math.min(65536, size - done))),
          (at >>> 0) + done,
        );
    },
    get_cmdline(at: number, size: number) {
      const text = new TextEncoder().encode(commandLine);
      bytes.set(text.subarray(0, size), at >>> 0);
      return text.length;
    },
    console_size: () => 0,
    console_write: (at: number, size: number) => post({ type: "console", bytes: copy(at, size) }),
    console_read(at: number, size: number) {
      const from = Atomics.load(cursors, 0);
      const count = Math.min(size, Atomics.load(cursors, 1) - from);
      for (let i = 0; i < count; i++) bytes[(at >>> 0) + i] = typed[(from + i) % typed.length];
      Atomics.store(cursors, 0, from + count);
      Atomics.notify(cursors, 0);
      return count;
    },

    user_exec(image: number, size: number, base: number, tableSize: number, stack: number) {
      try {
        const program = { module: new WebAssembly.Module(copy(image, size)), base, tableSize };
        running.program = load(program, stack);
        return 0;
      } catch (error) {
        console.error(error);
        return -ENOEXEC;
      }
    },
    user_clone(task: number) {
      announced.set(task, { program: { ...running.program! }, handlers: 0 });
    },
    user_fork(task: number) {
      const { entry, fork } = running;
      const program = { ...running.program!, stack: global(running.program!.stack!.value) };
      announced.set(task, { program, entry, fork: { ...fork!, result: 0 }, handlers: 0 });
    },
    user_run: new Suspending(async (argument, kind) => {
      const thread = running;
      const program = thread.program!;
      if (kind === FORKED) {
        // Its memory is a copy of the parent's, with everything in place.
        load(program, program.stack!.value, false).code!.asyncify_start_rewind(thread.fork!.buffer);
      } else {
        if (kind === CLONED) load(program, argument);
        thread.entry = { kind, argument };
      }
      try {
        for (;;) {
          const code = program.code!;
          const entry = thread.entry!;
          await promising(entry.kind === CLONED ? code.__clone_entry : code._start)(entry.argument);
          if (!thread.fork) return 0;
          code.asyncify_stop_unwind();
          thread.fork.result = await promising(kernel.wasm_fork)();
          code.asyncify_start_rewind(thread.fork.buffer);
        }
      } catch (error) {
        if (error === UNWOUND) return 1;
        throw error;
      }
    }),
    user_unwind() {
      throw UNWOUND;
    },
    user_signal: new Suspending(async (handler, signal, info, context) => {
      const thread = running;
      const table = thread.program!.table!;
      const code = handler >>> 0 < table.length ? table.get(handler >>> 0) : undefined;
      if (!code) return NOT_CALLABLE;
      thread.handlers++;
      try {
        await promising(code)(signal, info, context);
        return RETURNED;
      } catch (error) {
        // A longjmp. The kernel passes it on once its own calls are over.
        if (!(error instanceof (WebAssembly as any).Exception)) throw error;
        thread.thrown = error;
        return THREW;
      } finally {
        thread.handlers--;
      }
    }),
    user_rethrow() {
      const error = running.thrown;
      running.thrown = undefined;
      throw error;
    },
  };

  const { instance } = await WebAssembly.instantiate(code, { env: { memory }, host });
  const kernel = instance.exports as Code;
  const run = (code: unknown, ...args: number[]) =>
    promising(code)(...args).catch((error) => {
      if (error === EXITED) return;
      post({ type: "stopped", reason: error instanceof Error ? error.stack! : String(error) });
    });
  void run(kernel._start);
}

self.onmessage = (e: MessageEvent<Machine>) =>
  void boot(e.data).catch((error) => post({ type: "stopped", reason: String(error) }));
