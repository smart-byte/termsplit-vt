import { expect, test, vi } from "vitest";

test("a page in place of the WASM file names the way out", async () => {
  vi.resetModules();
  const { VtEngine } = await import("./vt-engine");
  const headers = { "content-type": "text/html;charset=utf-8" };
  vi.stubGlobal("fetch", async () => new Response("<!doctype html>", { headers }));
  try {
    const url = "https://example.test/node_modules/.vite/deps/termsplit_vt_wasm_bg.wasm";
    await expect(VtEngine.load(url)).rejects.toThrow(/web page.*optimizeDeps/s);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("a failed WASM fetch can be retried in the same realm", async () => {
  // The shared test setup has already initialized the normal module.
  vi.resetModules();
  const { VtEngine } = await import("./vt-engine");
  const fetch = vi.fn(async () => new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  try {
    const broken = "https://example.test/unavailable.wasm";
    const attempts = [VtEngine.load(broken), VtEngine.load(broken)];
    for (const attempt of attempts) await expect(attempt).rejects.toThrow("503");
    expect(fetch).toHaveBeenCalledTimes(1);

    const wasm = "./generated/termsplit_vt_wasm_bg.wasm";
    const engine = await VtEngine.load(new URL(wasm, import.meta.url));
    const term = engine.createTerminal(4, 2);
    try {
      term.write("ok");
      expect(term.getCursor().x).toBe(2);
      await VtEngine.load(broken);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      term.free();
    }
  } finally {
    vi.unstubAllGlobals();
  }
});
