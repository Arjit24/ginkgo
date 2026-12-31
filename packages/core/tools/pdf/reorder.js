// pdf.reorder — put pages in a new order (pages not listed follow, in order), or reverse.
import { fail } from "../../errors.js";
import { openPdf, savePdf, copyPages, parsePages, PDF_LIMITS } from "./lib.js";

export const manifest = {
  id: "pdf.reorder",
  title: "Reorder pages",
  description: "Change the order of pages by dragging them, or reverse the whole document.",
  category: "pdf",
  tags: ["reorder", "order", "sort", "move", "rearrange", "reverse", "pages", "pdf"],
  input: { type: "pdf" },
  output: { type: "pdf" },
  params: {
    type: "object",
    properties: {
      order: { type: "string", default: "", description: 'New order, e.g. "3, 1, 2" (pages not listed follow in order)' },
      reverse: { type: "boolean", default: false, description: "Reverse the order (after applying the order above)" },
    },
  },
  limits: PDF_LIMITS,
  runtimes: ["browser", "node"],
  examples: ['pdf reorder slides.pdf --order "3, 1, 2"', "pdf reorder --reverse"],
};

export async function run(input, p) {
  const src = await openPdf(input);
  const count = src.getPageCount();
  let order = [...Array(count).keys()];
  if (String(p.order).trim()) {
    const first = parsePages(p.order, count);
    if (new Set(first).size !== first.length) throw fail("BAD_PARAM", "A page is listed twice.", "To copy pages, use Extract pages.");
    const listed = new Set(first);
    order = [...first, ...order.filter((i) => !listed.has(i))];
  }
  if (p.reverse) order.reverse();
  return savePdf(await copyPages(src, order));
}
