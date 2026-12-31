// text.markdown — Markdown to safe HTML (CommonMark-ish + GitHub tables, task lists, strikethrough).
// Safe by construction: every bit of the source is HTML-escaped, raw HTML is shown
// as text, and links only keep http(s), mailto, # and relative URLs.
import { toText } from "../shared.js";

export const manifest = {
  id: "text.markdown",
  title: "Markdown preview",
  description: "Preview Markdown and turn it into clean HTML. Tables, task lists and code blocks included.",
  category: "text",
  tags: ["markdown", "md", "html", "preview", "readme", "render", "convert"],
  input: { type: "text" },
  output: { type: "text" },
  params: {
    type: "object",
    properties: {
      document: { type: "boolean", default: false, description: "Full HTML page" },
    },
  },
  limits: { desktopMB: 10, mobileMB: 2 },
  runtimes: ["browser", "node"],
  examples: ["text markdown README.md", "text markdown --document"],
};

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);

/** Keep only harmless URLs. Input is raw (unescaped); output is attribute-safe. */
export function safeUrl(url, { image = false } = {}) {
  const u = url.trim();
  if (image && /^data:image\/(png|jpe?g|gif|webp|avif);base64,[a-z0-9+/=]+$/i.test(u)) return u;
  const ok = /^(https?:|mailto:|#|\/|\.{1,2}\/)/i.test(u) || !/^[a-z][a-z0-9+.-]*:/i.test(u);
  return ok ? escapeHtml(u) : "#";
}

const slug = (s) =>
  s.toLowerCase().replace(/<[^>]+>/g, "").replace(/&[a-z#0-9]+;/g, "").replace(/[^\p{L}\p{N}\s-]/gu, "").trim().replace(/\s+/g, "-");

// ── inline ──
export function inline(src) {
  const keep = [];
  const stash = (html) => `${keep.push(html) - 1}`;
  let s = src
    // backslash escapes
    .replace(/\\([\\`*_{}[\]()#+\-.!~|>])/g, (_, c) => stash(escapeHtml(c)))
    // code spans
    .replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (_, __, code) => stash(`<code>${escapeHtml(code.trim() || code)}</code>`));
  // images and links (raw URLs, before escaping)
  s = s
    .replace(/!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"([^"]*)")?\s*\)/g, (_, alt, url, title) =>
      stash(`<img src="${safeUrl(url, { image: true })}" alt="${escapeHtml(alt)}"${title ? ` title="${escapeHtml(title)}"` : ""}>`))
    .replace(/\[([^\]]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"([^"]*)")?\s*\)/g, (_, text, url, title) =>
      stash(`<a href="${safeUrl(url)}"${title ? ` title="${escapeHtml(title)}"` : ""}>`) + text + stash("</a>"))
    .replace(/<(https?:\/\/[^\s>]+|mailto:[^\s>]+)>/g, (_, url) => stash(`<a href="${safeUrl(url)}">${escapeHtml(url.replace(/^mailto:/, ""))}</a>`));
  s = escapeHtml(s)
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "<strong>$2</strong>")
    .replace(/(^|[^\p{L}\p{N}*])\*(?=\S)([^*]*?\S)\*(?!\*)/gu, "$1<em>$2</em>")
    .replace(/(^|[^\p{L}\p{N}_])_(?=\S)([^_]*?\S)_(?![\p{L}\p{N}_])/gu, "$1<em>$2</em>")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>")
    .replace(/(?: {2,}|\\)\n/g, "<br>\n");
  return s.replace(/(\d+)/g, (_, i) => keep[i]);
}

// ── blocks ──
const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/;
const HEADING = /^ {0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/;
const HR = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^ {0,3}>\s?/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

const isBlockStart = (l) => FENCE.test(l) || HEADING.test(l) || HR.test(l) || QUOTE.test(l) || ITEM.test(l);
const cells = (row) => row.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim());
const indentOf = (l) => l.match(/^\s*/)[0].replace(/\t/g, "    ").length;

export function blocks(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    let m;
    if ((m = FENCE.exec(line))) {
      const fence = m[1];
      const body = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) body.push(lines[i++]);
      i++; // closing fence (or end)
      const cls = m[2] ? ` class="language-${escapeHtml(m[2])}"` : "";
      out.push(`<pre><code${cls}>${escapeHtml(body.join("\n"))}</code></pre>`);
    } else if ((m = HEADING.exec(line))) {
      const n = m[1].length;
      const html = inline(m[2] ?? "");
      out.push(`<h${n} id="${escapeHtml(slug(html))}">${html}</h${n}>`);
      i++;
    } else if (HR.test(line)) {
      out.push("<hr>");
      i++;
    } else if (QUOTE.test(line)) {
      const body = [];
      while (i < lines.length && lines[i].trim() && QUOTE.test(lines[i])) body.push(lines[i++].replace(QUOTE, ""));
      out.push(`<blockquote>\n${blocks(body)}\n</blockquote>`);
    } else if (line.includes("|") && TABLE_SEP.test(lines[i + 1] ?? "") && lines[i + 1].includes("-")) {
      const head = cells(line);
      const aligns = cells(lines[i + 1]).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : ""));
      // align="" rather than style="": inline styles are blocked by the page's CSP.
      const td = (tag, c, j) => `<${tag}${aligns[j] ? ` align="${aligns[j]}"` : ""}>${inline(c)}</${tag}>`;
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) rows.push(cells(lines[i++]));
      out.push(
        `<table>\n<thead><tr>${head.map((c, j) => td("th", c, j)).join("")}</tr></thead>\n` +
          (rows.length ? `<tbody>\n${rows.map((r) => `<tr>${head.map((_, j) => td("td", r[j] ?? "", j)).join("")}</tr>`).join("\n")}\n</tbody>\n` : "") +
          "</table>"
      );
    } else if ((m = ITEM.exec(line))) {
      const base = indentOf(line);
      const ordered = /\d/.test(m[2]);
      const contentIndent = base + m[2].length + 1;
      const start = ordered ? parseInt(m[2], 10) : 1;
      const items = [];
      while (i < lines.length) {
        const l = lines[i];
        const im = ITEM.exec(l);
        if (im && indentOf(l) === base && /\d/.test(im[2]) === ordered) {
          items.push([im[3]]);
          i++;
        } else if (l.trim() && indentOf(l) > base && items.length) {
          items.at(-1).push(l.slice(Math.min(indentOf(l), contentIndent)));
          i++;
        } else if (!l.trim() && i + 1 < lines.length && (indentOf(lines[i + 1]) > base || (ITEM.test(lines[i + 1]) && indentOf(lines[i + 1]) === base))) {
          items.at(-1).push("");
          i++;
        } else break;
      }
      const lis = items.map((body) => {
        let first = body[0];
        let check = "";
        const t = /^\[([ xX])\]\s+/.exec(first);
        if (t) {
          check = `<input type="checkbox" disabled${t[1] !== " " ? " checked" : ""}> `;
          first = first.slice(t[0].length);
        }
        const rest = body.slice(1);
        const inner = rest.some((l) => l.trim()) ? blocks([first, ...rest]).replace(/^<p>([\s\S]*?)<\/p>/, "$1") : inline(first);
        return `<li${check ? ' class="task"' : ""}>${check}${inner}</li>`;
      });
      const tag = ordered ? "ol" : "ul";
      out.push(`<${tag}${ordered && start !== 1 ? ` start="${start}"` : ""}>\n${lis.join("\n")}\n</${tag}>`);
    } else {
      const para = [];
      while (i < lines.length && lines[i].trim() && !(para.length && isBlockStart(lines[i]))) {
        // a setext underline turns the paragraph into a heading
        if (para.length && /^ {0,3}(=+|-+)\s*$/.test(lines[i])) {
          const n = lines[i].trim()[0] === "=" ? 1 : 2;
          const html = inline(para.join("\n"));
          out.push(`<h${n} id="${escapeHtml(slug(html))}">${html}</h${n}>`);
          para.length = 0;
          i++;
          break;
        }
        para.push(lines[i++]);
      }
      if (para.length) out.push(`<p>${inline(para.join("\n").trim())}</p>`);
    }
  }
  return out.join("\n");
}

export function toHtml(markdown) {
  return blocks(toText(markdown).replace(/\t/g, "    ").split(/\r?\n/));
}

const DOC_CSS =
  "body{font:16px/1.6 system-ui,sans-serif;max-width:46rem;margin:3rem auto;padding:0 1rem;color:#111}" +
  "pre{background:#f4f4f4;padding:1rem;overflow:auto}code{font-family:ui-monospace,monospace;font-size:.9em}" +
  "table{border-collapse:collapse}th,td{border:1px solid #ccc;padding:.3rem .6rem}blockquote{border-left:3px solid #ccc;margin:0;padding-left:1rem;color:#555}" +
  "img{max-width:100%}li.task{list-style:none}";

export function run(input, { document = false } = {}) {
  const html = toHtml(input);
  if (!document) return html;
  const title = /<h1[^>]*>(.*?)<\/h1>/.exec(html)?.[1].replace(/<[^>]+>/g, "") || "Document";
  return `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${title}</title>\n<style>${DOC_CSS}</style>\n</head>\n<body>\n${html}\n</body>\n</html>\n`;
}
