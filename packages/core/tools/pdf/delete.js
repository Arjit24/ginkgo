// pdf.delete — remove pages.
import { fail } from "../../errors.js";
import { openPdf, savePdf, copyPages, parsePages, PDF_LIMITS } from "./lib.js";

export const manifest = {
  id: "pdf.delete",
  title: "Delete pages",
  description: "Remove pages you don't want, such as blank or duplicate pages.",
  category: "pdf",
  tags: ["delete", "remove", "pages", "drop", "blank", "pdf"],
  input: { type: "pdf" },
  output: { type: "pdf" },
  params: {
    type: "object",
    properties: {
      pages: { type: "string", default: "", description: 'Pages to remove, e.g. "2, 5-6" or "last"' },
    },
  },
  limits: PDF_LIMITS,
  runtimes: ["browser", "node"],
  examples: ['pdf delete scan.pdf --pages "2, 5-6"', "pdf delete --pages last"],
};

export async function run(input, p) {
  const src = await openPdf(input);
  const count = src.getPageCount();
  if (!String(p.pages).trim()) throw fail("BAD_PARAM", "Choose the pages to remove.", 'For example "2" or "5-6".');
  const gone = new Set(parsePages(p.pages, count));
  const keep = [...Array(count).keys()].filter((i) => !gone.has(i));
  if (!keep.length) throw fail("BAD_PARAM", "That would remove every page.", "Keep at least one page.");
  return savePdf(await copyPages(src, keep));
}
