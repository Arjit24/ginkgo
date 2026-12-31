// pdf.redact — black out parts of pages for good. A black box drawn on top isn't
// enough (the text stays underneath, and copy-paste finds it), so each page with
// something to hide is redrawn as a picture with the boxes painted in. Pages with
// nothing to hide are copied as they are, text and all. The result is a new
// document: the original's title, author, bookmarks and form fields don't come along.
//
// Boxes come from `areas` (drawn in the app, or typed) and from `search` (every
// place a word or phrase appears). Drawing pages needs pdf.js: browser only.
import { fail } from "../../errors.js";
import { toBytes } from "../shared.js";
import { openPdf, parsePages, pdfLib, pageView, PDF_LIMITS } from "./lib.js";
import { encodeImage } from "../images/codec.js";

export const manifest = {
  id: "pdf.redact",
  title: "Redact a PDF",
  description: "Black out names, numbers or whole areas so they're really gone, not just covered.",
  category: "pdf",
  tags: ["redact", "black out", "censor", "hide", "remove text", "privacy", "confidential", "gdpr", "pdf"],
  input: { type: "pdf" },
  output: { type: "pdf" },
  params: {
    type: "object",
    properties: {
      search: { type: "string", default: "", description: 'Words to black out wherever they appear; separate several with ";"' },
      areas: { type: "string", default: "", description: 'Boxes as "pages: left top width height" in % of the page, e.g. "1: 10 20 30 5; all: 0 0 100 8"' },
      dpi: { type: "integer", minimum: 72, maximum: 400, default: 200, description: "Sharpness of redacted pages (they become pictures)" },
    },
  },
  limits: { desktopMB: 200, mobileMB: 50 },
  runtimes: ["browser"],
  examples: ['pdf redact statement.pdf --search "Ana Silva; 4417 1234"', 'pdf redact --areas "1: 55 5 40 12"'],
};

/** "1: 10 20 30 5; all: 0 0 100 8" → [{ page, x, y, w, h }] in % (0-based pages). */
export function parseAreas(text, count) {
  const out = [];
  for (const part of String(text ?? "").split(/[;\n]+/).map((s) => s.trim()).filter(Boolean)) {
    const m = /^(.+?)\s*:\s*(.+)$/.exec(part);
    const nums = m?.[2].split(/[\s,]+/).filter(Boolean).map(Number);
    if (!m || nums.length !== 4 || nums.some((n) => !Number.isFinite(n))) {
      throw fail("BAD_PARAM", `"${part}" isn't an area.`, 'Write areas like "1: 10 20 30 5" (page: left top width height, in % of the page).');
    }
    const [x, y, w, h] = nums;
    if (w <= 0 || h <= 0 || x < 0 || y < 0 || x + w > 100.01 || y + h > 100.01) {
      throw fail("BAD_PARAM", `The area "${part}" doesn't fit on the page.`, "Left + width and top + height must stay within 0–100.");
    }
    for (const page of parsePages(m[1], count)) out.push({ page, x, y, w, h });
  }
  return out;
}

/** The search terms: "a; b" → ["a", "b"] */
export const terms = (s) => String(s ?? "").split(";").map((t) => t.trim()).filter(Boolean);

/** Every box to black out, grouped by page: Map page → boxes. Uses the pdf service for search. */
export async function plan(bytes, p, count, pdf) {
  const boxes = parseAreas(p.areas, count);
  const words = terms(p.search);
  const missing = [];
  if (words.length) {
    const found = await pdf.findText(bytes, words);
    for (const w of words) if (!found.some((f) => f.term === w)) missing.push(w);
    boxes.push(...found);
  }
  const byPage = new Map();
  for (const b of boxes) byPage.set(b.page, [...(byPage.get(b.page) ?? []), b]);
  return { byPage, missing, total: boxes.length };
}

export async function run(input, p, ctx) {
  const pdf = ctx.need("pdf");
  const bytes = toBytes(input);
  const src = await openPdf(bytes);
  const count = src.getPageCount();
  if (!String(p.search).trim() && !String(p.areas).trim()) {
    throw fail("BAD_PARAM", "There's nothing to redact yet.", "Draw boxes over what to hide, or search for words.");
  }
  const { byPage, missing, total } = await plan(bytes, p, count, pdf);
  if (!total) throw fail("BAD_INPUT", `${missing.map((w) => `"${w}"`).join(", ")} ${missing.length === 1 ? "wasn't" : "weren't"} found in this PDF.`, "Scanned pages have no text to search: draw boxes instead.");

  const { PDFDocument } = await pdfLib();
  const out = await PDFDocument.create();
  const keep = [...Array(count).keys()].filter((i) => !byPage.has(i));
  const copied = new Map((await out.copyPages(src, keep)).map((pg, k) => [keep[k], pg]));
  const srcPages = src.getPages();
  let done = 0;
  for (let i = 0; i < count; i++) {
    if (!byPage.has(i)) {
      out.addPage(copied.get(i));
      continue;
    }
    // draw the page, paint the boxes into its pixels, and use the picture as the page
    const img = await pdf.render(bytes, i, p.dpi / 72);
    for (const b of byPage.get(i)) paint(img, b);
    const png = await encodeImage(img, { format: "png" }, ctx);
    const picture = await out.embedPng(png);
    const { width, height } = pageView(srcPages[i]);
    out.addPage([width, height]).drawImage(picture, { x: 0, y: 0, width, height });
    ctx.progress(++done / byPage.size);
  }
  out.setProducer("Ginkgo");
  out.setCreator("Ginkgo");
  out.setCreationDate(new Date());
  out.setModificationDate(new Date());
  return out.save({ useObjectStreams: true });
}

/** Fill a box (in % of the page) with black, rounding outwards so no edge pixel survives. */
function paint(img, b) {
  const x0 = Math.max(0, Math.floor((b.x / 100) * img.width));
  const y0 = Math.max(0, Math.floor((b.y / 100) * img.height));
  const x1 = Math.min(img.width, Math.ceil(((b.x + b.w) / 100) * img.width));
  const y1 = Math.min(img.height, Math.ceil(((b.y + b.h) / 100) * img.height));
  for (let y = y0; y < y1; y++) {
    const row = y * img.width * 4;
    for (let x = x0; x < x1; x++) {
      const k = row + x * 4;
      img.data[k] = img.data[k + 1] = img.data[k + 2] = 0;
      img.data[k + 3] = 255;
    }
  }
}
