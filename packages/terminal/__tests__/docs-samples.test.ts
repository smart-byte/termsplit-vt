/**
 * Every ```ts block in README.md and docs/*.md is a program: it must type-check
 * against the package sources and run in happy-dom.
 *
 * A block may use names that the embedding application provides (`ptySocket`,
 * `transport`). They are declared for the type check and set as globals for the
 * run.
 */

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, describe, expect, test, vi } from "vitest";
import { FitAddon } from "../lib/addons/fit";
import { Terminal } from "../lib/terminal";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const libRoot = join(packageRoot, "lib");

interface Sample {
  readonly name: string;
  readonly body: string;
}

const APP_GLOBALS = ["ptySocket", "transport"] as const;

function collectSamples(): Sample[] {
  const documents = [
    join(packageRoot, "README.md"),
    ...readdirSync(join(packageRoot, "docs"))
      .filter((file) => file.endsWith(".md"))
      .map((file) => join(packageRoot, "docs", file)),
  ];
  const samples: Sample[] = [];
  for (const document of documents) {
    const text = readFileSync(document, "utf8");
    const fence = /```ts\n([\s\S]*?)```/g;
    let match: RegExpExecArray | null;
    let index = 0;
    while ((match = fence.exec(text)) !== null) {
      index += 1;
      const name = `${document.slice(packageRoot.length + 1)}#${index}`;
      samples.push({ name, body: match[1]! });
    }
  }
  return samples;
}

/** Splits a sample into its import statements and the statements that run. */
function splitSample(body: string): { imports: string; statements: string } {
  const importPattern = /^import\s[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm;
  const imports = body.match(importPattern)?.join("\n") ?? "";
  return { imports, statements: body.replace(importPattern, "") };
}

/**
 * Wraps a sample so its top-level statements run inside one async function. Top
 * level `await` and `const` names then never clash with the declared app globals.
 */
function moduleSource(sample: Sample): string {
  const { imports, statements } = splitSample(sample.body);
  const declarations = APP_GLOBALS.map((name) => `declare const ${name}: any;`).join("\n");
  return [
    imports,
    declarations,
    "export async function run(): Promise<void> {",
    statements,
    "}",
  ].join("\n");
}

const samples = collectSamples();
// Inside the package, so Vite resolves the package aliases for the samples.
const scratch = join(packageRoot, "node_modules", ".cache", "docs-samples");
rmSync(scratch, { recursive: true, force: true });
mkdirSync(scratch, { recursive: true });
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const fileFor = (sample: Sample) =>
  join(scratch, `${sample.name.replace(/[^A-Za-z0-9]+/g, "_")}.ts`);

for (const sample of samples) writeFileSync(fileFor(sample), moduleSource(sample));

const compilerOptions: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
  strict: true,
  noEmit: true,
  skipLibCheck: false,
  baseUrl: packageRoot,
  paths: {
    "@termsplit/terminal": [join(libRoot, "index.ts")],
    "@termsplit/terminal/frames": [join(libRoot, "frames.ts")],
    "@termsplit/terminal/wasm": [join(libRoot, "wasm.ts")],
    "@termsplit/terminal/surface": [join(libRoot, "surface.ts")],
  },
  types: [],
};

function typeErrors(): Map<string, string[]> {
  const program = ts.createProgram(samples.map(fileFor), compilerOptions);
  const out = new Map<string, string[]>();
  for (const sample of samples) {
    const source = program.getSourceFile(fileFor(sample));
    if (!source) throw new Error(`sample not in program: ${sample.name}`);
    const diagnostics = [
      ...program.getSyntacticDiagnostics(source),
      ...program.getSemanticDiagnostics(source),
    ];
    out.set(
      sample.name,
      diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")),
    );
  }
  return out;
}

/**
 * A WebSocket stand-in with the browser default `binaryType` ("blob"). `deliver` passes bytes the
 * way a browser does: as a Blob unless the sample asked for ArrayBuffer.
 */
class FakeSocket {
  binaryType: "blob" | "arraybuffer" = "blob";
  onmessage: ((event: { data: unknown }) => void) | null = null;
  readonly sent: unknown[] = [];

  send(data: unknown): void {
    this.sent.push(data);
  }

  close(): void {}

  deliver(bytes: Uint8Array): void {
    const data = this.binaryType === "arraybuffer" ? bytes.buffer : new Blob([bytes]);
    this.onmessage?.({ data });
  }
}

function installAppGlobals(socket: FakeSocket): void {
  document.body.innerHTML =
    '<div id="terminal" style="width:640px;height:384px"></div><div id="container"></div>';
  // happy-dom has no FontFaceSet; samples that load web fonts need the event target and load().
  if (document.fonts === undefined) {
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: Object.assign(new EventTarget(), { load: async () => [] }),
    });
  }
  const globals = globalThis as Record<string, unknown>;
  globals.ptySocket = socket;
  globals.transport = new Proxy({}, { get: () => () => ({ dispose() {} }) });
}

async function runSample(sample: Sample): Promise<void> {
  const module = (await import(/* @vite-ignore */ fileFor(sample))) as {
    run: () => Promise<void>;
  };
  await module.run();
}

describe("documentation samples", () => {
  test("found the samples", () => {
    expect(samples.length).toBeGreaterThan(0);
  });

  test("every sample type-checks against the package", () => {
    const failures = [...typeErrors()].filter(([, messages]) => messages.length > 0);
    expect(failures).toEqual([]);
  }, 60_000);

  for (const sample of samples) {
    test(`${sample.name} runs`, async () => {
      installAppGlobals(new FakeSocket());
      await runSample(sample);
    });
  }
});

describe("documentation sample behavior", () => {
  test("the WebSocket sample writes the bytes it receives to the terminal", async () => {
    const sample = samples.find((s) => s.body.includes("ptySocket.onmessage"));
    expect(sample).toBeDefined();
    const socket = new FakeSocket();
    installAppGlobals(socket);
    const write = vi.spyOn(Terminal.prototype, "write");
    try {
      await runSample(sample!);
      socket.deliver(new TextEncoder().encode("hello"));
      const bytes = write.mock.calls.at(-1)?.[0];
      expect(bytes).toBeInstanceOf(Uint8Array);
      expect(Array.from(bytes as Uint8Array)).toEqual([104, 101, 108, 108, 111]);
    } finally {
      write.mockRestore();
    }
  });

  test("the WebSocket sample reports the size of the first fit to the PTY", async () => {
    const sample = samples.find((s) => s.body.includes('type: "resize"'));
    expect(sample).toBeDefined();
    const socket = new FakeSocket();
    installAppGlobals(socket);
    const proposal = vi.spyOn(FitAddon.prototype, "proposeDimensions").mockReturnValue({
      cols: 100,
      rows: 30,
    });
    try {
      await runSample(sample!);
      expect(socket.sent).toContain(JSON.stringify({ type: "resize", cols: 100, rows: 30 }));
    } finally {
      proposal.mockRestore();
    }
  });
});
