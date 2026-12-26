// Serves a built page folder with the headers of its `_headers` file (rules for `/*` only, as the
// hosting applies them), so that the page runs under the production policy.
// Usage: node checks/serve-dist.mjs <folder> <port>
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
const [root, port = "4498"] = process.argv.slice(2);
const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".wasm": "application/wasm",
  ".gzip": "application/octet-stream",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".css": "text/css",
  ".tar.xz": "application/x-xz",
};
const headers = Object.fromEntries(
  (await readFile(join(root, "_headers"), "utf8"))
    .split("\n")
    .filter((line) => /^\s+\S+:/.test(line))
    .map((line) => {
      const at = line.indexOf(":");
      return [line.slice(0, at).trim(), line.slice(at + 1).trim()];
    }),
);
createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  let file = normalize(join(root, path.endsWith("/") ? path + "index.html" : path));
  if (!file.startsWith(root)) return res.writeHead(403).end();
  try {
    if ((await stat(file)).isDirectory()) file = join(file, "index.html");
    const body = await readFile(file);
    res.writeHead(200, {
      ...headers,
      "Content-Type": types[extname(file)] ?? "application/octet-stream",
      "Content-Length": body.length,
    });
    res.end(req.method === "HEAD" ? undefined : body);
  } catch {
    res.writeHead(404, { ...headers, "Content-Type": "text/plain" }).end("not found");
  }
}).listen(Number(port), "127.0.0.1", () => console.log(`serving ${root} on ${port}`));
