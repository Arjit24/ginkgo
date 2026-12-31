// pdf.rotate — turn all pages or some, by quarter turns.
import { openPdf, savePdf, parsePages, pdfLib, PDF_LIMITS } from "./lib.js";

export const manifest = {
  id: "pdf.rotate",
  title: "Rotate PDF pages",
  description: "Turn pages that are sideways or upside down, all of them or just some.",
  category: "pdf",
  tags: ["rotate", "turn", "sideways", "upside down", "landscape", "portrait", "orientation", "pdf"],
  input: { type: "pdf" },
  output: { type: "pdf" },
  params: {
    type: "object",
    properties: {
      angle: { type: "integer", enum: [90, 180, 270], default: 90, description: "Turn clockwise by" },
      pages: { type: "string", default: "all", description: 'Pages to turn, e.g. "all", "2-4" or "even"' },
    },
  },
  limits: PDF_LIMITS,
  runtimes: ["browser", "node"],
  examples: ["pdf rotate scan.pdf 90", 'pdf rotate --angle 180 --pages "3"'],
};

export async function run(input, p) {
  const { degrees } = await pdfLib();
  const doc = await openPdf(input);
  const pages = doc.getPages();
  for (const i of new Set(parsePages(p.pages, pages.length))) {
    const page = pages[i];
    page.setRotation(degrees((((page.getRotation().angle + p.angle) % 360) + 360) % 360));
  }
  return savePdf(doc);
}
