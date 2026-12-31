// pdf.split — one PDF into several: every page, every N pages, or ranges you write.
import { fail } from "../../errors.js";
import { zip } from "../../zip.js";
import { openPdf, savePdf, copyPages, parsePages, formatPages, PDF_LIMITS } from "./lib.js";

export const manifest = {
  id: "pdf.split",
  title: "Split PDF",
  description: "Cut a PDF into several files: one per page, every few pages, or the parts you choose.",
  category: "pdf",
  tags: ["split", "separate", "divide", "burst", "cut", "pages", "pdf"],
  input: { type: "pdf" },
  output: { type: "zip" },
  params: {
    type: "object",
    properties: {
      mode: { type: "string", enum: ["every", "size", "ranges"], default: "every", description: "every page, every N pages, or ranges" },
      size: { type: "integer", minimum: 1, maximum: 10000, default: 2, description: "Pages per file (for size)" },
      ranges: { type: "string", default: "1-2, 3-last", description: 'One file per range (for ranges), e.g. "1-2, 3-5, 6-last"' },
    },
  },
  limits: PDF_LIMITS,
  runtimes: ["browser", "node"],
  examples: ["pdf split book.pdf", "pdf split --mode size --size 10", 'pdf split --mode ranges --ranges "1-4, 5-last"'],
};

/** The page groups for the chosen mode: [[0,1],[2,3],…]. */
export function groups(count, { mode = "every", size = 2, ranges = "" } = {}) {
  if (mode === "every") return [...Array(count).keys()].map((i) => [i]);
  if (mode === "size") {
    const out = [];
    for (let i = 0; i < count; i += size) out.push([...Array(Math.min(size, count - i)).keys()].map((k) => i + k));
    return out;
  }
  const parts = String(ranges).split(/[,;]/).map((s) => s.trim()).filter(Boolean);
  if (!parts.length) throw fail("BAD_PARAM", "Write the ranges, e.g. \"1-2, 3-last\".");
  return parts.map((r) => parsePages(r, count));
}

export async function run(input, p, ctx) {
  const src = await openPdf(input);
  const count = src.getPageCount();
  const list = groups(count, p);
  if (list.length > 2000) throw fail("TOO_LARGE", `That makes ${list.length} files; the most is 2000.`);
  const stem = (ctx?.inputNames?.[0] ?? "document.pdf").replace(/\.pdf$/i, "");
  const pad = String(count).length;
  const files = [];
  for (const [i, g] of list.entries()) {
    const label = g.length === 1 ? `page-${String(g[0] + 1).padStart(pad, "0")}` : `pages-${formatPages(g).replace(/, /g, "_")}`;
    files.push({ path: `${stem}-${label}.pdf`, data: await savePdf(await copyPages(src, g)) });
    ctx?.progress?.((i + 1) / list.length);
  }
  // the same range written twice would clash in the zip
  const seen = new Map();
  for (const f of files) {
    const n = (seen.get(f.path) ?? 0) + 1;
    seen.set(f.path, n);
    if (n > 1) f.path = f.path.replace(/\.pdf$/, `-${n}.pdf`);
  }
  return zip(files);
}
