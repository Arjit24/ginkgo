// pdf.info — pages, sizes, title and other document facts.
import { openPdf, PDF_LIMITS } from "./lib.js";
import { toBytes } from "../shared.js";

export const manifest = {
  id: "pdf.info",
  title: "PDF info",
  description: "See a PDF's page count, page sizes, title, author and other details.",
  category: "pdf",
  tags: ["info", "metadata", "properties", "pages", "count", "size", "author", "title", "pdf"],
  input: { type: "pdf" },
  output: { type: "json" },
  params: { type: "object", properties: {} },
  limits: PDF_LIMITS,
  runtimes: ["browser", "node"],
  examples: ["pdf info report.pdf"],
};

const PT_PER_MM = 72 / 25.4;
const PAPER = { A3: [297, 420], A4: [210, 297], A5: [148, 210], Letter: [215.9, 279.4], Legal: [215.9, 355.6], Tabloid: [279.4, 431.8] };

/** "A4 portrait" for a size in points, if it's a common paper size. */
export function paperName(w, h) {
  const [a, b] = [Math.min(w, h) / PT_PER_MM, Math.max(w, h) / PT_PER_MM];
  for (const [name, [pw, ph]] of Object.entries(PAPER)) {
    if (Math.abs(a - pw) < 3 && Math.abs(b - ph) < 3) return `${name} ${w > h ? "landscape" : "portrait"}`;
  }
  return null;
}

export async function run(input) {
  const bytes = toBytes(input);
  const doc = await openPdf(bytes);
  const pages = doc.getPages().map((p, i) => {
    const { width, height } = p.getSize();
    const angle = p.getRotation().angle % 360;
    const [w, h] = angle % 180 ? [height, width] : [width, height]; // as shown
    return {
      page: i + 1,
      widthMm: Math.round(w / PT_PER_MM),
      heightMm: Math.round(h / PT_PER_MM),
      paper: paperName(w, h),
      rotation: angle,
    };
  });
  const sizes = new Map();
  for (const p of pages) {
    const k = p.paper ?? `${p.widthMm} × ${p.heightMm} mm`;
    sizes.set(k, (sizes.get(k) ?? 0) + 1);
  }
  const date = (d) => (d instanceof Date && !Number.isNaN(+d) ? d.toISOString() : null);
  const get = (f) => {
    try {
      return f() ?? null; // a damaged info dictionary shouldn't stop the rest
    } catch {
      return null;
    }
  };
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 16));
  return {
    pages: pages.length,
    bytes: bytes.length,
    version: /%PDF-(\d\.\d)/.exec(head)?.[1] ?? null,
    title: get(() => doc.getTitle()),
    author: get(() => doc.getAuthor()),
    subject: get(() => doc.getSubject()),
    keywords: get(() => doc.getKeywords()),
    creator: get(() => doc.getCreator()),
    producer: get(() => doc.getProducer()),
    created: date(get(() => doc.getCreationDate())),
    modified: date(get(() => doc.getModificationDate())),
    pageSizes: Object.fromEntries(sizes),
    pageList: pages,
  };
}
