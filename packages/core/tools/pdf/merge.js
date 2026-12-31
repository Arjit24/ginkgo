// pdf.merge — several PDFs into one, in the order given.
import { fail } from "../../errors.js";
import { pdfLib, openPdf, savePdf, pdfList, PDF_LIMITS } from "./lib.js";

export const manifest = {
  id: "pdf.merge",
  title: "Merge PDFs",
  description: "Combine several PDFs into one file, in the order you choose.",
  category: "pdf",
  tags: ["merge", "combine", "join", "append", "concatenate", "pdf"],
  input: { type: "pdf", multiple: true, together: true, min: 2, max: 100 },
  output: { type: "pdf" },
  params: { type: "object", properties: {} },
  limits: PDF_LIMITS,
  runtimes: ["browser", "node"],
  examples: ["pdf merge a.pdf b.pdf c.pdf"],
};

export async function run(input, _p, ctx) {
  const files = pdfList(input);
  if (files.length < 2) throw fail("BAD_INPUT", "Give at least two PDFs to merge.");
  const { PDFDocument } = await pdfLib();
  const out = await PDFDocument.create();
  for (const [i, bytes] of files.entries()) {
    const name = ctx?.inputNames?.[i] ?? `File ${i + 1}`;
    const src = await openPdf(bytes, name);
    const pages = await out.copyPages(src, src.getPageIndices());
    for (const p of pages) out.addPage(p);
    ctx?.progress?.((i + 1) / files.length);
  }
  return savePdf(out);
}
