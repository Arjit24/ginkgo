// pdf.pages — a new PDF with only the pages you pick, in the order you write them.
import { openPdf, savePdf, copyPages, parsePages, PDF_LIMITS } from "./lib.js";

export const manifest = {
  id: "pdf.pages",
  title: "Extract pages",
  description: "Make a new PDF from some of the pages, such as 1-3 and 7.",
  category: "pdf",
  tags: ["extract", "pages", "select", "pick", "keep", "subset", "pdf"],
  input: { type: "pdf" },
  output: { type: "pdf" },
  params: {
    type: "object",
    properties: {
      pages: { type: "string", default: "1", description: 'Pages to keep, e.g. "1-3, 7" or "odd"' },
    },
  },
  limits: PDF_LIMITS,
  runtimes: ["browser", "node"],
  examples: ['pdf pages report.pdf --pages "1-3, 7"', "pdf pages --pages even"],
};

export async function run(input, p) {
  const src = await openPdf(input);
  return savePdf(await copyPages(src, parsePages(p.pages, src.getPageCount())));
}
