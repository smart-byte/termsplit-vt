import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { test } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { load, loadVirtual } from "./load.mjs";

const { loadFile, DownloadError } = await load("./src/data.ts");

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A fetch that serves `body` in `chunks` pieces, as a network would. */
function serve(body, { status = 200, chunks = 3, length = true } = {}) {
  return async () => {
    const parts = [];
    const step = Math.ceil(body.length / chunks);
    for (let i = 0; i < body.length; i += step) parts.push(body.subarray(i, i + step));
    const stream = new ReadableStream({
      pull(controller) {
        const part = parts.shift();
        if (part) controller.enqueue(part);
        else controller.close();
      },
    });
    const headers = length ? { "content-length": String(body.length) } : {};
    return new Response(stream, { status, headers });
  };
}

const raw = Buffer.from("Doom on 64,000 terminals. ".repeat(400));
const packed = gzipSync(raw, { level: 9 });
const file = { url: "/freedoom1.wad.gzip", size: raw.length, sha256: sha256(raw) };

test("unpacks the file and reports bytes of the packed stream", async () => {
  const seen = [];
  const bytes = await loadFile(
    file,
    (received, total) => seen.push([received, total]),
    serve(packed),
  );
  assert.deepEqual(Buffer.from(bytes), raw);
  assert.ok(seen.length >= 2, "progress is reported per chunk");
  assert.deepEqual(seen.at(-1), [packed.length, packed.length]);
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i][0] > seen[i - 1][0]);
});

test("reports a total of 0 when the server sends no length", async () => {
  const seen = [];
  await loadFile(file, (received, total) => seen.push(total), serve(packed, { length: false }));
  assert.ok(seen.length > 0 && seen.every((total) => total === 0));
});

test("rejects a file whose SHA-256 differs", async () => {
  const wrong = { ...file, sha256: sha256(Buffer.from("other")) };
  await assert.rejects(loadFile(wrong, undefined, serve(packed)), /SHA-256/);
});

test("rejects a file of another size before hashing it", async () => {
  const wrong = { ...file, size: file.size + 1 };
  await assert.rejects(loadFile(wrong, undefined, serve(packed)), /expected/);
});

test("rejects a failed HTTP response", async () => {
  await assert.rejects(loadFile(file, undefined, serve(packed, { status: 404 })), /HTTP 404/);
  await assert.rejects(loadFile(file, undefined, serve(packed, { status: 404 })), {
    reason: "server",
  });
});

test("takes a file that arrives unpacked, with the length of the packed one", async () => {
  assert.deepEqual(Buffer.from(await loadFile(file, undefined, serve(raw))), raw);
  const seen = [];
  const encoded = { "content-encoding": "gzip", "content-length": String(packed.length) };
  const unpackedByBrowser = async () => new Response(raw, { headers: encoded });
  const bytes = await loadFile(file, (_, total) => seen.push(total), unpackedByBrowser);
  assert.deepEqual(Buffer.from(bytes), raw);
  assert.ok(seen.length > 0 && seen.every((total) => total === 0));
});

test("a whole transfer with other bytes is damaged, packed or not", async () => {
  const other = Buffer.from(raw);
  other[7] ^= 1;
  for (const body of [other, gzipSync(other)])
    await assert.rejects(loadFile(file, undefined, serve(body)), {
      name: "DownloadError",
      reason: "damaged",
    });
});

test("a page instead of the file is a server error", async () => {
  const page = Buffer.from("<!DOCTYPE html><title>Not here</title>");
  await assert.rejects(loadFile(file, undefined, serve(page)), { reason: "server" });
  await assert.rejects(
    loadFile(
      { url: "/doom.wasm", size: page.length, sha256: sha256(page) },
      undefined,
      serve(page),
    ),
    { reason: "server" },
  );
});

/** A packed file with one byte changed, as a disk or a proxy could deliver it. */
const flipped = (at) => {
  const copy = Buffer.from(packed);
  copy[at] ^= 0xff;
  return copy;
};

test("a flipped byte in a packed file is damaged, at the start and in the middle", async () => {
  for (const at of [0, 10, Math.floor(packed.length / 2)]) {
    await assert.rejects(loadFile(file, undefined, serve(flipped(at))), {
      reason: "damaged",
    });
  }
});

test("a transfer shorter than its length is interrupted", async () => {
  const head = packed.subarray(0, packed.length - 20);
  const cut = async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(head);
          controller.close();
        },
      }),
      { status: 200, headers: { "content-length": String(packed.length) } },
    );
  await assert.rejects(loadFile(file, undefined, cut), { reason: "interrupted" });
});

test("classifies a network failure before and during the transfer", async () => {
  const refused = async () => {
    throw new TypeError("Failed to fetch");
  };
  await assert.rejects(loadFile(file, undefined, refused), DownloadError);
  await assert.rejects(loadFile(file, undefined, refused), { reason: "interrupted" });
  const broken = async () =>
    new Response(
      new ReadableStream({ pull: (controller) => controller.error(new TypeError("reset")) }),
    );
  await assert.rejects(loadFile(file, undefined, broken), { reason: "interrupted" });
});

test("refuses a file that unpacks to more than its size", async () => {
  const big = gzipSync(randomBytes(4 << 20), { level: 1 });
  await assert.rejects(loadFile({ ...file, size: 1 << 20 }, undefined, serve(big)), (error) => {
    assert.equal(error.reason, "damaged");
    assert.match(error.message, /more than 1048576 bytes/);
    return true;
  });
});

test("classifies a file of the wrong size or hash as damaged", async () => {
  await assert.rejects(loadFile({ ...file, size: file.size + 1 }, undefined, serve(packed)), {
    reason: "damaged",
  });
  await assert.rejects(
    loadFile({ ...file, sha256: sha256(Buffer.from("x")) }, undefined, serve(packed)),
    {
      reason: "damaged",
    },
  );
});

test("loads a file that is not packed and checks its size and SHA-256", async () => {
  const plain = { url: "/doom.wasm", size: raw.length, sha256: sha256(raw) };
  assert.deepEqual(Buffer.from(await loadFile(plain, undefined, serve(raw))), raw);
  await assert.rejects(
    loadFile({ ...plain, sha256: sha256(Buffer.from("x")) }, undefined, serve(raw)),
    {
      reason: "damaged",
    },
  );
  await assert.rejects(loadFile({ ...plain, size: 1 }, undefined, serve(raw)), {
    reason: "damaged",
  });
  await assert.rejects(loadFile(plain, undefined, serve(raw, { status: 404 })), {
    reason: "server",
  });
});

test("a plain file that stays silent fails as interrupted", async () => {
  const silent = async () => new Response(new ReadableStream({ start() {} }), { status: 200 });
  await assert.rejects(
    loadFile({ url: "/doom.wasm", size: raw.length, sha256: sha256(raw) }, undefined, silent, 50),
    {
      reason: "interrupted",
    },
  );
});

/** A body that sends `count` parts of it, `gap` ms apart. */
function trickle(body, { gap, parts: count }) {
  return async () => {
    const step = Math.ceil(body.length / count);
    const stream = new ReadableStream({
      async start(controller) {
        for (let i = 0; i < count; i++) {
          await new Promise((done) => setTimeout(done, gap));
          controller.enqueue(body.subarray(i * step, (i + 1) * step));
        }
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-length": String(body.length) },
    });
  };
}

test("a download that stays silent for the stall time fails as interrupted", async () => {
  const silent = async () => new Response(new ReadableStream({ start() {} }), { status: 200 });
  await assert.rejects(loadFile(file, undefined, silent, 50), { reason: "interrupted" });
  await assert.rejects(loadFile(file, undefined, silent, 50), /no data for 0\.05 s/);
});

test("a server that never answers fails as interrupted after the stall time", async () => {
  const never = () => new Promise(() => {});
  await assert.rejects(loadFile(file, undefined, never, 50), { reason: "interrupted" });
});

test("every chunk restarts the stall time", async () => {
  const seen = [];
  const bytes = await loadFile(
    file,
    (n) => seen.push(n),
    trickle(packed, { gap: 40, parts: 4 }),
    150,
  );
  assert.deepEqual(Buffer.from(bytes), raw);
  assert.equal(seen.at(-1), packed.length);
});

// The page takes its sizes and hashes from the kernel build's `files.json` (`virtual:doom-assets` in
// vite.config.ts). Checked when the build folder exists: `DOOM_WEB_WORK`, or `target/doom-web` by
// default.
test("the pins of the page agree with the files of the kernel build", async (t) => {
  const work =
    process.env.DOOM_WEB_WORK ?? fileURLToPath(new URL("../../target/doom-web", import.meta.url));
  const listing = `${work}/assets/files.json`;
  if (!existsSync(listing)) return t.skip(`no ${listing}`);
  const files = JSON.parse(readFileSync(listing, "utf8"));
  const { KERNEL, GAME, DOWNLOAD_BYTES } = await loadVirtual("doom-assets", "doom-assets");
  const kernel = files["linux.wasm.gzip"];
  const game = files["freedoom1.wad.gzip"];
  assert.equal(KERNEL.size, kernel.size);
  assert.equal(KERNEL.sha256, kernel.sha256);
  assert.equal(GAME.size, game.size);
  assert.equal(GAME.sha256, game.sha256);
  assert.equal(DOWNLOAD_BYTES, kernel.packedBytes + game.packedBytes);
});

// `pnpm build` must not write a page that would download files which are not in the folder.
const listing = {
  "linux.wasm.gzip": { packedBytes: 4, sha256: "00", size: 1 },
  "freedoom1.wad.gzip": { packedBytes: 5, sha256: "00", size: 1 },
};
function buildWith(files) {
  const work = mkdtempSync(join(tmpdir(), "doom-web-build-"));
  mkdirSync(join(work, "assets"));
  writeFileSync(join(work, "assets", "files.json"), JSON.stringify(listing));
  for (const [name, bytes] of Object.entries(files))
    writeFileSync(join(work, "assets", name), bytes);
  const vite = fileURLToPath(new URL("./node_modules/vite/bin/vite.js", import.meta.url));
  return spawnSync(process.execPath, [vite, "build"], {
    cwd: fileURLToPath(new URL(".", import.meta.url)),
    env: { ...process.env, DOOM_WEB_WORK: work },
    encoding: "utf8",
  });
}

test("the build fails when a packed file of its listing is missing", { timeout: 120_000 }, () => {
  const run = buildWith({ "linux.wasm.gzip": Buffer.alloc(4) });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr + run.stdout, /freedoom1\.wad\.gzip is missing/);
});

test(
  "the build fails when a packed file has another size than its listing",
  { timeout: 120_000 },
  () => {
    const run = buildWith({
      "linux.wasm.gzip": Buffer.alloc(4),
      "freedoom1.wad.gzip": Buffer.alloc(3),
    });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr + run.stdout, /freedoom1\.wad\.gzip has 3 bytes, /);
  },
);

test("the pinned doom.wasm is the file of the work folder", async (t) => {
  const work =
    process.env.DOOM_WEB_WORK ?? fileURLToPath(new URL("../../target/doom-web", import.meta.url));
  const wasm = `${work}/assets/doom.wasm`;
  if (!existsSync(wasm)) return t.skip(`no ${wasm}`);
  const bytes = readFileSync(wasm);
  const { DOOM_WASM } = await loadVirtual("doom-assets", "doom-assets");
  assert.equal(DOOM_WASM.size, bytes.length);
  assert.equal(DOOM_WASM.sha256, sha256(bytes));
});
