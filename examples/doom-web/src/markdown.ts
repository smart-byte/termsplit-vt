// Turns LICENSES.md into HTML at build time (vite.config.ts, virtual:licenses). Only the constructs of
// that file are handled: headings, paragraphs, lists, tables, links, code spans and fenced blocks.
// Everything else is escaped, and a link keeps only a web address or a relative one.

const escape = (text: string) =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/** Text with its code spans. */
const spans = (text: string) =>
  text
    .split(/(`[^`]*`)/)
    .map((part, i) => (i % 2 ? `<code>${escape(part.slice(1, -1))}</code>` : escape(part)))
    .join("");

/** A link to a web address; other schemes (javascript:, data:) stay plain text. */
const link = (label: string, href: string) =>
  /^[a-z][a-z0-9+.-]*:/i.test(href) && !/^https?:/i.test(href)
    ? spans(label)
    : `<a href="${escape(href)}">${spans(label)}</a>`;

/** Inline Markdown of one line or paragraph. Each part is escaped once, where it is written. */
function inline(text: string): string {
  let html = "";
  let last = 0;
  // Code spans come first, so that a link inside of one stays text.
  for (const found of text.matchAll(/`[^`]*`|\[([^\]]+)\]\(([^)\s]+)\)/g)) {
    html += escape(text.slice(last, found.index));
    html += found[1] ? link(found[1], found[2]) : spans(found[0]);
    last = found.index + found[0].length;
  }
  return html + escape(text.slice(last));
}

export function markdownToHtml(source: string): string {
  const lines = source.split("\n");
  const out: string[] = [];
  let paragraph: string[] = [];
  let list: { tag: "ul" | "ol"; items: string[] } | undefined;
  const cells = (row: string) =>
    row
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((cell) => cell.trim());
  const flush = () => {
    if (paragraph.length) out.push(`<p>${inline(paragraph.join(" "))}</p>`);
    if (list)
      out.push(
        `<${list.tag}>${list.items.map((item) => `<li>${inline(item)}</li>`).join("")}</${list.tag}>`,
      );
    paragraph = [];
    list = undefined;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("```")) {
      flush();
      const info = line.slice(3).trim();
      const body: string[] = [];
      for (i++; i < lines.length && !lines[i].startsWith("```"); i++) body.push(lines[i]);
      const language = info ? ` class="language-${escape(info)}"` : "";
      out.push(`<pre><code${language}>${escape(body.join("\n"))}</code></pre>`);
    } else if (/^#{1,6} /.test(line)) {
      flush();
      // The page has its own level-one heading, so the file's headings move down one level.
      const level = Math.min(6, line.indexOf(" ") + 1);
      out.push(`<h${level}>${inline(line.slice(line.indexOf(" ") + 1))}</h${level}>`);
    } else if (line.startsWith("|") && /^\|?\s*:?-+/.test(lines[i + 1] ?? "")) {
      flush();
      const [head, , ...body] = [line, lines[i + 1], ...lines.slice(i + 2, endOfTable(lines, i))];
      i = endOfTable(lines, i) - 1;
      // On a phone each row is a card, and every value carries the name of its column.
      const names = cells(head).map((cell) => inline(cell).replace(/<[^>]*>/g, ""));
      const row = (tag: "th" | "td", text: string) =>
        `<tr>${cells(text)
          .map((cell, column) => {
            const label = tag === "td" ? ` data-label="${names[column] ?? ""}"` : "";
            return `<${tag}${label}>${inline(cell)}</${tag}>`;
          })
          .join("")}</tr>`;
      out.push(
        `<div class="table"><table><thead>${row("th", head)}</thead><tbody>${body.map((text) => row("td", text)).join("")}</tbody></table></div>`,
      );
    } else if (/^\s*([-*]|\d+\.)\s/.test(line)) {
      const item = /^\s*([-*]|\d+\.)\s+(.*)$/.exec(line)!;
      const tag = /\d/.test(item[1]) ? "ol" : "ul";
      if (list && list.tag !== tag) flush();
      list ??= { tag, items: [] };
      list.items.push(item[2]);
    } else if (line.trim() === "") {
      flush();
    } else if (list && /^\s/.test(line)) {
      list.items[list.items.length - 1] += " " + line.trim();
    } else {
      if (list) flush();
      paragraph.push(line.trim());
    }
  }
  flush();
  return out.join("\n");
}

/** The index after the last line of the table that begins at `start`. */
function endOfTable(lines: string[], start: number): number {
  let end = start;
  while (end < lines.length && lines[end].startsWith("|")) end++;
  return end;
}
