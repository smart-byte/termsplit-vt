// Checks the public repository: relative links and anchors in Markdown, code snippets that must be
// verbatim slices of compiled example files, provenance coverage, notices, workflow pins, and text that
// must not be published. Run it from the repository root:
//
//   node scripts/check-public.mjs [--allow-placeholders] [--leaks FILE] [--ghostty DIR]
//
// --leaks FILE   extra patterns, one per line as "REGEX<TAB>WHAT", for text that must not be published.
// --ghostty DIR  a Ghostty checkout at the revision that provenance.json was checked against: the files that
//                provenance.json names must exist there, and the tests of its src/terminal and src/input must
//                be the rows of coverage.tsv.
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync, lstatSync, existsSync } from "node:fs";
import { join, relative, dirname, resolve, extname, sep } from "node:path";

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const root = resolve(".");
const allowPlaceholders = args.includes("--allow-placeholders");
const leaksFile = flag("--leaks");
const ghostty = flag("--ghostty");
const failures = [];
const fail = (where, what) => failures.push(`${where}: ${what}`);

// Folders that build tools and caches write into. The repository never holds them.
const FORBIDDEN_DIRS = new Set([
  ".blood",
  "out",
  "target",
  "node_modules",
  "dist",
  "tmp",
  ".vite",
  "coverage",
]);
const forbidden = [];

// In a clone, what Git ignores and does not track is the output of a local build, not a part of the repository.
const ignored = new Set(
  existsSync(join(root, ".git"))
    ? execFileSync("git", ["ls-files", "-oi", "--exclude-standard", "--directory", "-z"], {
        cwd: root,
      })
        .toString()
        .split("\0")
        .filter(Boolean)
        .map((path) => join(root, path))
    : [],
);

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === ".git") continue;
    const path = join(dir, name);
    const st = lstatSync(path);
    if (ignored.has(st.isDirectory() ? path + sep : path)) continue;
    if (st.isSymbolicLink()) {
      fail(relative(root, path).split(sep).join("/"), "symbolic link");
    } else if (st.isDirectory()) {
      if (FORBIDDEN_DIRS.has(name)) forbidden.push(relative(root, path).split(sep).join("/"));
      else walk(path, out);
    } else if (st.isFile()) out.push(path);
  }
  return out;
}

const files = walk(root);
const rel = (p) => relative(root, p).split(sep).join("/");
const read = (p) => readFileSync(p, "utf8");
const isText = (p) => !read(p).includes("\u0000");
const isLockFile = (p) => /(package-lock\.json|pnpm-lock\.yaml|package\.lock)$/.test(p);

for (const dir of forbidden) fail(dir, "build output or cache folder");

// Compiled code never belongs in the repository, whatever its name. Images and fonts may be binary.
const COMPILED_MAGIC = [
  [0xfe, 0xed, 0xfa, 0xce],
  [0xfe, 0xed, 0xfa, 0xcf],
  [0xce, 0xfa, 0xed, 0xfe],
  [0xcf, 0xfa, 0xed, 0xfe],
  [0xca, 0xfe, 0xba, 0xbe],
  [0x7f, 0x45, 0x4c, 0x46],
  [0x00, 0x61, 0x73, 0x6d],
];
const BINARY_OK = /\.(png|jpe?g|gif|woff2?|ttf|ico)$/i;
for (const p of files) {
  const head = readFileSync(p).subarray(0, 4);
  if (COMPILED_MAGIC.some((magic) => magic.every((b, i) => head[i] === b))) {
    fail(rel(p), "compiled binary (Mach-O, ELF, Java class or WebAssembly) in the repository");
  } else if (!BINARY_OK.test(p) && read(p).includes("\u0000")) {
    fail(rel(p), "binary file that is not an image or a font");
  }
}

// Text files: every file that holds no NUL byte, so that a patch, a snapshot or a config is read too.
const textFiles = files.filter((p) => !isLockFile(p) && isText(p));
const mdFiles = files.filter(
  (p) => extname(p) === ".md" && !p.includes(`${sep}node_modules${sep}`),
);

// Anchors of a Markdown file, in the style of GitHub's heading ids.
function anchorsOf(text) {
  const ids = new Set();
  for (const line of text.split("\n")) {
    const m = /^#{1,6}\s+(.*?)\s*$/.exec(line);
    if (!m) continue;
    const slug = m[1]
      .toLowerCase()
      .replace(/[^\p{L}\p{N} _-]/gu, "")
      .trim()
      .replace(/ /g, "-");
    ids.add(slug);
  }
  return ids;
}

// 1. Relative links and anchors in Markdown.
for (const md of mdFiles) {
  const text = read(md);
  const stripped = text.replace(/```[\s\S]*?```/g, "");
  for (const m of stripped.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const target = m[1];
    if (/^(https?:|mailto:|tel:)/.test(target)) continue;
    const [pathPart, anchor] = target.split("#", 2);
    const where = rel(md);
    const dest = pathPart ? resolve(dirname(md), pathPart) : md;
    if (!dest.startsWith(root)) {
      fail(where, `link leaves the repository: ${target}`);
      continue;
    }
    if (!existsSync(dest)) {
      fail(where, `broken link: ${target}`);
      continue;
    }
    if (anchor && statSync(dest).isFile() && extname(dest) === ".md") {
      if (!anchorsOf(read(dest)).has(anchor)) fail(where, `missing anchor: ${target}`);
    }
  }
}

// 2. Code snippets. A snippet of a document is a verbatim, contiguous slice of a file of the examples, which
// the test suite compiles or runs. Its brackets must balance, so that a cut-off loop is a failure.
const EXAMPLE_SOURCES = {
  blood: (p) => rel(p).startsWith("blood/examples/") && p.endsWith(".blood"),
  c: (p) =>
    (rel(p).startsWith("examples/") || rel(p).startsWith("blood/capi/c/examples/")) &&
    p.endsWith(".c"),
  ts: (p) => rel(p).startsWith("examples/") && /\.(ts|js|mjs)$/.test(p),
};
const sourceLines = new Map();
for (const p of textFiles) {
  if (!/\.(blood|c|h|ts|js|mjs)$/.test(p)) continue;
  sourceLines.set(
    p,
    read(p)
      .split("\n")
      .map((l) => l.trim()),
  );
}
function containsRun(lines, run) {
  for (let i = 0; i + run.length <= lines.length; i++) {
    let ok = true;
    for (let j = 0; j < run.length; j++)
      if (lines[i + j] !== run[j]) {
        ok = false;
        break;
      }
    if (ok) return true;
  }
  return false;
}
// Brackets outside string literals and line comments.
function bracketsBalance(code) {
  const stripped = code
    .split("\n")
    .map((line) =>
      line
        .replace(/"(?:\\.|[^"\\])*"/g, '""')
        .replace(/'(?:\\.|[^'\\])'/g, "''")
        .replace(/\/\/.*$/, ""),
    )
    .join("\n");
  const pairs = { ")": "(", "]": "[", "}": "{" };
  const stack = [];
  for (const ch of stripped) {
    if ("([{".includes(ch)) stack.push(ch);
    else if (ch in pairs && stack.pop() !== pairs[ch]) return false;
  }
  return stack.length === 0;
}
const SNIPPET_DOCS = new Set(["README.md", "blood/README.md"]);
for (const md of mdFiles.filter((p) => SNIPPET_DOCS.has(rel(p)))) {
  const where = rel(md);
  for (const m of read(md).matchAll(/```([a-z]*)\n([\s\S]*?)```/g)) {
    const lang = m[1];
    if (!EXAMPLE_SOURCES[lang]) continue;
    const run = m[2].split("\n").map((l) => l.trim());
    while (run.length && run[run.length - 1] === "") run.pop();
    if (run.length === 0) continue;
    if (run.some((l) => l.includes("{{") || l === "...")) {
      fail(where, `snippet has a placeholder or ellipsis (${lang})`);
      continue;
    }
    if (!bracketsBalance(run.join("\n"))) {
      fail(where, `${lang} snippet starting "${run[0]}" has unbalanced brackets`);
      continue;
    }
    const found = [...sourceLines].some(
      ([p, lines]) => EXAMPLE_SOURCES[lang](p) && containsRun(lines, run),
    );
    if (!found)
      fail(where, `${lang} snippet starting "${run[0]}" is not verbatim in an example file`);
  }
}

// 3. Provenance: every destination exists, every engine file is covered, notices exist, and an entry that
// follows files of Ghostty names a revision of it and carries its license.
const provPath = join(root, "blood/provenance.json");
if (!existsSync(provPath)) fail("blood/provenance.json", "missing");
else {
  const prov = JSON.parse(read(provPath));
  if (prov.schema !== "termsplit.vt-blood-provenance.v1")
    fail("blood/provenance.json", "unexpected schema");
  const covered = new Set();
  for (const e of prov.entries) {
    covered.add(e.destination_path);
    if (!existsSync(join(root, e.destination_path)))
      fail("blood/provenance.json", `destination does not exist: ${e.destination_path}`);
    for (const n of e.notice_files ?? []) {
      if (!existsSync(join(root, n)))
        fail("blood/provenance.json", `notice file does not exist: ${n} (${e.id})`);
    }
    if (!e.license) fail("blood/provenance.json", `no license: ${e.id}`);
    if (!["port", "new", "tests", "original", "package", "generated"].includes(e.origin)) {
      fail("blood/provenance.json", `unknown origin ${e.origin}: ${e.id}`);
    }
    if (e.ghostty_sources.length > 0) {
      if (!e.notice_files.includes(prov.ghostty.license_file))
        fail("blood/provenance.json", `Ghostty sources without its license: ${e.id}`);
      if (e.upstream_revisions.length === 0)
        fail("blood/provenance.json", `Ghostty sources without a revision: ${e.id}`);
      for (const s of ghostty ? e.ghostty_sources : []) {
        if (!existsSync(join(ghostty, s)))
          fail("blood/provenance.json", `not in the Ghostty checkout: ${s} (${e.id})`);
      }
    }
  }
  const engineDir = join(root, "blood/tsvt");
  for (const name of readdirSync(engineDir)) {
    if (!name.endsWith(".blood")) continue;
    const r = `blood/tsvt/${name}`;
    if (!covered.has(r)) fail("blood/provenance.json", `engine file not covered: ${r}`);
  }
  const inCoveredFolder = (r) => [...covered].some((c) => r.startsWith(`${c}/`));
  for (const dir of [
    "blood/capi",
    "blood/wasm",
    "blood/examples",
    "blood/conformance",
    "blood/fuzz",
  ]) {
    for (const p of walk(join(root, dir))) {
      const r = rel(p);
      if (/\.(lock|tgz|md)$/.test(r)) continue;
      if (!covered.has(r) && !inCoveredFolder(r))
        fail("blood/provenance.json", `file not covered: ${r}`);
    }
  }
}

// 4. Relative imports of the source files resolve to files of the repository, so that no test
// depends on a folder that the public repository leaves out.
const IMPORT_RE =
  /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g;
const IMPORTING = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const isFile = (p) => existsSync(p) && statSync(p).isFile();
function resolvesInRepo(from, specifier) {
  const spec = specifier.split("?")[0];
  if (rel(join(dirname(from), spec)).startsWith("packages/terminal/lib/generated/")) return true;
  const base = join(dirname(from), spec);
  const bare = base.replace(/\.(m|c)?jsx?$/, "");
  return [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}.json`,
    `${base}/index.ts`,
    `${base}/index.js`,
    `${bare}.ts`,
    `${bare}.tsx`,
    `${bare}.mts`,
  ].some(isFile);
}
for (const p of textFiles) {
  if (!IMPORTING.has(extname(p))) continue;
  for (const m of read(p).matchAll(IMPORT_RE)) {
    if (!resolvesInRepo(p, m[1])) fail(rel(p), `relative import does not resolve: ${m[1]}`);
  }
}

// 5. Licenses: every license file is named in THIRD_PARTY_NOTICES.md, and the required files exist.
const notices = join(root, "blood/THIRD_PARTY_NOTICES.md");
if (!existsSync(notices)) fail("blood/THIRD_PARTY_NOTICES.md", "missing");
else {
  const text = read(notices);
  if (existsSync(join(root, "blood/licenses"))) {
    for (const name of readdirSync(join(root, "blood/licenses"))) {
      if (!text.includes(`licenses/${name}`))
        fail("blood/THIRD_PARTY_NOTICES.md", `license not referenced: licenses/${name}`);
    }
  }
}
for (const need of [
  "LICENSE",
  "blood/LICENSE",
  "blood/CHANGELOG.md",
  "SECURITY.md",
  "CONTRIBUTING.md",
  "README.md",
  "blood/README.md",
  "THIRD_PARTY_NOTICES.md",
]) {
  if (!existsSync(join(root, need))) fail(need, "required file is missing");
}

// 6. Text that must not be published.
const LEAKS = [
  [/\/Users\//, "local user path"],
  [/\/Volumes\//, "local volume path"],
  [/\bprivate\//, "reference to private notes"],
  [/\b(TODO|FIXME|XXX)\b/, "task marker"],
  [/\bPR #\d+/, "pull request reference"],
  [/\bPromotional\b/i, "marketing word"],
];
const LEAK_FILE_PATTERNS = leaksFile
  ? read(resolve(leaksFile))
      .split("\n")
      .filter((l) => l.trim() && !l.startsWith("#"))
      .map((l) => {
        const [pattern, what] = l.split("\t");
        return [new RegExp(pattern, "i"), what ?? pattern];
      })
  : [];
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// asyncify-imports@linux.fork is a wasm-cc option string copied from upstream, not an address.
const ALLOWED_EMAIL = new Set(["support@termsplit.com", "asyncify-imports@linux.fork"]);
const EXAMPLE_DOMAIN = /@(example\.(com|org|net)|host\.example|server\.com)$/;
const SELF = join(root, "scripts/check-public.mjs");
// Task markers of the patched project may stay: those on lines that a patch does not add, and all of
// them in a patch that names its upstream commit in its first line.
const isForeign = (p, text, line) =>
  extname(p) === ".patch" && (!line.startsWith("+") || /^From [0-9a-f]{40} /.test(text));
for (const p of textFiles) {
  if (p === SELF) continue;
  const where = rel(p);
  const text = read(p);
  text.split("\n").forEach((line, i) => {
    for (const [re, what] of LEAKS) {
      if (!re.test(line) || (what === "task marker" && isForeign(p, text, line))) continue;
      fail(`${where}:${i + 1}`, what);
    }
    for (const [re, what] of LEAK_FILE_PATTERNS) if (re.test(line)) fail(`${where}:${i + 1}`, what);
    for (const e of line.match(EMAIL) ?? [])
      if (!ALLOWED_EMAIL.has(e) && !EXAMPLE_DOMAIN.test(e))
        fail(`${where}:${i + 1}`, `email address: ${e}`);
  });
}

// 7. Files under other licenses must be named in THIRD_PARTY_NOTICES.md. A file counts as one when its
// first lines carry a GPL identifier or say that it is a doomgeneric platform layer, and every patch counts.
const rootNotices = join(root, "THIRD_PARTY_NOTICES.md");
const thirdParty = existsSync(rootNotices) ? read(rootNotices) : "";
for (const p of files) {
  const r = rel(p);
  if (!r.startsWith("examples/") || !textFiles.includes(p)) continue;
  const head = read(p).split("\n").slice(0, 30).join("\n");
  if (
    extname(p) === ".patch" ||
    /SPDX-License-Identifier:\s*GPL|doomgeneric platform layer/.test(head)
  ) {
    if (!thirdParty.includes(`\`${r}\``) && !thirdParty.includes(`\`${dirname(r)}/\``))
      fail(r, "GPL or other non-MIT file not named in THIRD_PARTY_NOTICES.md");
  }
  if (
    /\.(c|h)$/.test(r) &&
    /#include "doomgeneric\.h"|doomgeneric platform layer/.test(head) &&
    !/SPDX-License-Identifier:|GNU General Public/.test(head)
  ) {
    fail(r, "doomgeneric code without a license line (SPDX or GPL notice in the header)");
  }
}

// 8. Documents that name the fuzzing package must come with it.
for (const doc of ["CONTRIBUTING.md", "README.md"]) {
  if (
    read(join(root, doc)).includes("blood/fuzz") &&
    !existsSync(join(root, "blood/fuzz/package.blood"))
  ) {
    fail(doc, "names blood/fuzz, which does not exist");
  }
}

// 9. A document that names a changelog section must find it in the changelog.
for (const doc of ["CONTRIBUTING.md", "README.md", "blood/README.md"]) {
  if (!existsSync(join(root, doc))) continue;
  if (
    read(join(root, doc)).includes("[Unreleased]") &&
    !read(join(root, "blood/CHANGELOG.md")).includes("## [Unreleased]")
  ) {
    fail(doc, "names the [Unreleased] section, which blood/CHANGELOG.md does not have");
  }
}

// 10. Workflows: no remote script piped into a shell, every action pinned by commit, and no checkout keeps
// its credentials.
const wfDir = join(root, ".github/workflows");
if (existsSync(wfDir)) {
  for (const name of readdirSync(wfDir)) {
    const where = `.github/workflows/${name}`;
    const lines = read(join(wfDir, name)).split("\n");
    lines.forEach((line, i) => {
      if (/\b(curl|wget)\b[^|\n]*\|\s*(sudo\s+)?(ba|z)?sh\b/.test(line)) {
        fail(`${where}:${i + 1}`, "remote script piped into a shell");
      }
      if (/\b(curl|wget)\b.*\.sh\b/.test(line)) {
        fail(
          `${where}:${i + 1}`,
          "remote script downloaded to run (pin its content by checksum or drop it)",
        );
      }
      const uses = /^\s*(?:-\s*)?uses:\s*(\S+)/.exec(line);
      if (uses && !uses[1].startsWith("./") && !/@[0-9a-f]{40}$/.test(uses[1])) {
        fail(`${where}:${i + 1}`, `action not pinned by commit: ${uses[1]}`);
      }
      if (/actions\/checkout@/.test(line)) {
        const next = lines.slice(i + 1, i + 4).join("\n");
        if (!/persist-credentials:\s*false/.test(next))
          fail(`${where}:${i + 1}`, "checkout keeps its credentials (persist-credentials: false)");
      }
    });
  }
}

// 11. Numbers: no placeholder may survive into the published documents.
if (!allowPlaceholders) {
  for (const md of mdFiles) {
    const m = /\{\{[a-z_.]+\}\}/.exec(read(md));
    if (m) fail(rel(md), `unrendered placeholder ${m[0]}`);
  }
}

// 12. Conformance: coverage.tsv gives the state of every test declaration in Ghostty's src/terminal and
// src/input. Its rows, the Blood tests of blood/conformance and the counts of its README must agree. With
// --ghostty DIR the rows of each file are compared with the test declarations of that Ghostty checkout.
{
  const conf = join(root, "blood/conformance");
  const cov = join(conf, "coverage.tsv");
  const readme = join(conf, "README.md");
  const diffsPath = join(root, "blood/DIFFERENCES.md");
  const STATES = ["same", "differs", "internal", "absent"];
  const plain = (text) =>
    text
      .replace(/`/g, "")
      .replace(/\|/g, " ")
      .replace(/\s+/g, " ")
      .replace(/\.\s*$/, "")
      .trim();
  // Blood tests: every `test "name"` line of the package.
  const bloodTestNames = (text) =>
    [...text.matchAll(/^test "((?:[^"\\]|\\.)*)"/gm)].map((m) => m[1].replace(/\\"/g, '"'));
  // Ghostty test declarations, counted as `grep -E '^\s*test\b'` counts them, outside comments: a quoted
  // name, an identifier (`test isSafe {`), or an unnamed block, which is named by its line.
  const ghosttyDecls = (text) => {
    const out = [];
    text.split("\n").forEach((line, i) => {
      const s = line.trim();
      if (s.startsWith("//") || !/^test\b/.test(s)) return;
      let m;
      if ((m = /^test\s+"((?:[^"\\]|\\.)*)"\s*\{/.exec(s))) out.push(m[1].replace(/\\"/g, '"'));
      else if ((m = /^test\s+([A-Za-z_]\w*)\s*\{/.exec(s))) out.push(m[1]);
      else if (/^test\s*\{/.test(s)) out.push(`unnamed test block, line ${i + 1}`);
      else out.push(`unrecognized test declaration, line ${i + 1}`);
    });
    return out;
  };
  if (!existsSync(cov)) fail("blood/conformance", "coverage.tsv is missing");
  else if (!existsSync(readme)) fail("blood/conformance", "README.md is missing");
  else if (!existsSync(diffsPath)) fail("blood/DIFFERENCES.md", "file is missing");
  else if (read(cov).includes("\r"))
    fail("blood/conformance/coverage.tsv", "CRLF line endings: use LF");
  else {
    const rows = read(cov)
      .split("\n")
      .filter((l) => l !== "");
    const diffs = read(diffsPath);
    // The text of each section of DIFFERENCES.md, by the heading after "## ".
    const sections = new Map(
      diffs
        .split(/^## /m)
        .slice(1)
        .map((part) => {
          const nl = part.indexOf("\n");
          return [part.slice(0, nl).trim(), part.slice(nl)];
        }),
    );
    const blood = new Map();
    for (const name of readdirSync(conf).filter((f) => f.endsWith(".blood"))) {
      for (const t of bloodTestNames(read(join(conf, name)))) blood.set(t, (blood.get(t) ?? 0) + 1);
    }
    const counts = Object.fromEntries(STATES.map((s) => [s, 0]));
    const perFile = new Map();
    const named = new Set();
    rows.forEach((line, i) => {
      const where = `blood/conformance/coverage.tsv:${i + 1}`;
      const cols = line.split("\t");
      if (cols.length !== 5) return fail(where, `${cols.length} columns, expected 5`);
      const [file, name, state, reason, label] = cols;
      if (!file || !name) return fail(where, "empty file or test name");
      if (!STATES.includes(state)) return fail(where, `unknown state ${state}`);
      counts[state] += 1;
      if (!perFile.has(file)) perFile.set(file, Object.fromEntries(STATES.map((s) => [s, 0])));
      perFile.get(file)[state] += 1;
      if (state !== "same" && reason.trim() === "") fail(where, `${state} without a reason`);
      if (state === "differs") {
        const m = /^DIFFERENCES\.md, ([^:]+): (.+)$/.exec(reason);
        if (!m) fail(where, `differs reason must start with "DIFFERENCES.md, <section>: <entry>"`);
        else if (!sections.has(m[1])) fail(where, `no section "${m[1]}" in DIFFERENCES.md`);
        else {
          // The entry is the whole phrase as the section writes it (backticks, line breaks and a final period
          // aside), of at least two words, and it must not run into a longer word.
          const entry = plain(m[2]);
          const phrase = new RegExp(
            `(?<!\\w)${entry.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\w)`,
          );
          if (entry.split(" ").length < 2 || !phrase.test(plain(sections.get(m[1]))))
            fail(where, `entry "${entry}" is not a phrase of "${m[1]}" in DIFFERENCES.md`);
        }
      }
      // A row names one Blood test, or several joined by " ;; ". Rows of absent and internal states name a
      // test only where a part of the Ghostty test is translated, so their label may be empty.
      if (label === "" && (state === "same" || state === "differs"))
        fail(where, `${state} row names no Blood test`);
      for (const t of label === "" ? [] : label.split(" ;; ")) {
        if (!blood.has(t)) fail(where, `Blood test "${t}" is not in blood/conformance`);
        else named.add(t);
      }
    });
    for (const [t, n] of blood) {
      if (n > 1) fail("blood/conformance", `Blood test "${t}" is declared ${n} times`);
      if (!named.has(t)) fail("blood/conformance", `Blood test "${t}" is named by no row`);
    }
    const text = read(readme);
    const sum =
      /^\| \*\*sum\*\* \| \*\*(\d+)\*\* \| \*\*(\d+)\*\* \| \*\*(\d+)\*\* \| \*\*(\d+)\*\* \| \*\*(\d+)\*\* \|/m.exec(
        text,
      );
    if (!sum) fail("blood/conformance/README.md", "no sum row");
    else {
      const got = sum.slice(1, 5).map(Number);
      const want = STATES.map((s) => counts[s]);
      if (got.join() !== want.join())
        fail("blood/conformance/README.md", `sum row ${got} does not match coverage.tsv ${want}`);
      if (Number(sum[5]) !== rows.length)
        fail("blood/conformance/README.md", `sum ${sum[5]} does not match ${rows.length} rows`);
    }
    const declared = /(\d{1,3}(?:,\d{3})*) test declarations/.exec(text);
    if (!declared || Number(declared[1].replace(/,/g, "")) !== rows.length)
      fail(
        "blood/conformance/README.md",
        `the text must give the ${rows.length} test declarations of coverage.tsv`,
      );
    const ran = /The full run of (\d{1,3}(?:,\d{3})*) tests/.exec(text);
    if (!ran || Number(ran[1].replace(/,/g, "")) !== [...blood.values()].reduce((a, b) => a + b, 0))
      fail(
        "blood/conformance/README.md",
        "the run sentence does not give the number of Blood tests",
      );
    const table = [
      ...text.matchAll(/^\| `([^`]+)` \| (\d+) \| (\d+) \| (\d+) \| (\d+) \| (\d+) \|$/gm),
    ];
    if (table.length !== perFile.size)
      fail(
        "blood/conformance/README.md",
        `the table lists ${table.length} files, coverage.tsv ${perFile.size}`,
      );
    for (const m of table) {
      const c = perFile.get(m[1]);
      if (!c)
        fail(
          "blood/conformance/README.md",
          `the table names ${m[1]}, which coverage.tsv does not have`,
        );
      else if (
        STATES.some((s, k) => c[s] !== Number(m[k + 2])) ||
        Number(m[6]) !== STATES.reduce((a, s) => a + c[s], 0)
      )
        fail("blood/conformance/README.md", `the row of ${m[1]} does not match coverage.tsv`);
    }
    if (ghostty) {
      const src = join(ghostty, "src");
      if (!existsSync(src)) fail("--ghostty", `${ghostty} has no src folder`);
      else {
        const zigFiles = (dir) =>
          readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
            e.isDirectory()
              ? zigFiles(join(dir, e.name))
              : e.name.endsWith(".zig")
                ? [join(dir, e.name)]
                : [],
          );
        const want = new Map();
        let total = 0;
        for (const dir of ["terminal", "input"]) {
          for (const p of zigFiles(join(src, dir))) {
            const names = ghosttyDecls(read(p));
            if (names.length > 0) {
              want.set(relative(src, p).split(sep).join("/"), names);
              total += names.length;
            }
          }
        }
        const have = new Map();
        for (const line of rows) {
          const [file, name] = line.split("\t");
          if (!have.has(file)) have.set(file, []);
          have.get(file).push(name);
        }
        for (const [file, names] of want) {
          const a = [...names].sort().join("\n");
          const b = [...(have.get(file) ?? [])].sort().join("\n");
          if (a !== b)
            fail(
              "blood/conformance/coverage.tsv",
              `the rows of ${file} are not its ${names.length} test declarations`,
            );
        }
        for (const file of have.keys()) {
          if (!want.has(file))
            fail("blood/conformance/coverage.tsv", `${file} has no test declaration in ${ghostty}`);
        }
        if (total !== rows.length)
          fail(
            "blood/conformance/coverage.tsv",
            `${rows.length} rows for ${total} test declarations`,
          );
      }
    }
  }
}

if (failures.length) {
  console.error(`check-public: ${failures.length} problem(s)`);
  for (const f of failures) console.error(`  ${f}`);
  process.exit(1);
}
console.log(
  `check-public: ok (${files.length} files, ${mdFiles.length} Markdown files, ${sourceLines.size} source files)`,
);
