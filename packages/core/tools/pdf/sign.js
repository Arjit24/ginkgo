// pdf.sign — put a signature on pages: a drawn one (a PNG or JPEG, given as a data: URL)
// or a typed name. Placed in percent of the page as you see it, so it lands in the
// same spot on sideways pages. This is a picture of a signature (what most forms
// ask for), not a certificate-based digital signature.
import { fail } from "../../errors.js";
import { openPdf, savePdf, parsePages, pdfLib, pageView, dataUrlBytes, writeStandardWidths, PDF_LIMITS } from "./lib.js";
import { imageFormat } from "../images/meta.js";
import { parseHex } from "../images/codec.js";

export const manifest = {
  id: "pdf.sign",
  title: "Sign a PDF",
  description: "Add your signature to a PDF: draw it, or type your name, and place it. (A picture of a signature, not a certificate-based digital signature.)",
  category: "pdf",
  tags: ["sign", "signature", "e-sign", "esign", "initials", "fill", "form", "contract", "pdf"],
  input: { type: "pdf" },
  output: { type: "pdf" },
  params: {
    type: "object",
    properties: {
      image: { type: "string", default: "", description: "A drawn signature as a data: URL (PNG or JPEG). Leave empty to use the name below" },
      name: { type: "string", default: "", description: "Your name, written in italics, when there's no drawn signature" },
      page: { type: "string", default: "last", description: 'Pages to sign, e.g. "last", "1" or "all"' },
      x: { type: "number", minimum: 0, maximum: 100, default: 60, description: "Left edge, % of the page width" },
      y: { type: "number", minimum: 0, maximum: 100, default: 80, description: "Top edge, % of the page height" },
      width: { type: "number", minimum: 2, maximum: 100, default: 30, description: "Width, % of the page width" },
      date: { type: "boolean", default: false, description: "Write today's date under the signature" },
      color: { type: "string", default: "#1b2a6b", description: "Ink colour for a typed name and the date" },
    },
  },
  limits: PDF_LIMITS,
  runtimes: ["browser", "node"],
  examples: ['pdf sign contract.pdf --name "Ana Silva" --date', 'pdf sign form.pdf --name "A. Silva" --page 2 --x 10 --y 70 --width 25'],
};

/** "#1b2a6b" → pdf-lib rgb */
async function ink(hex) {
  const { rgb } = await pdfLib();
  const c = parseHex(hex); // throws BAD_PARAM for a non-colour
  return rgb(c[0] / 255, c[1] / 255, c[2] / 255);
}

export async function run(input, p) {
  const { StandardFonts, degrees } = await pdfLib();
  const doc = await openPdf(input);
  const pages = doc.getPages();
  const targets = [...new Set(parsePages(p.page, pages.length))];

  let image = null;
  if (String(p.image).trim()) {
    const bytes = dataUrlBytes(p.image);
    const fmt = bytes && imageFormat(bytes);
    if (fmt !== "png" && fmt !== "jpeg") throw fail("BAD_PARAM", "The drawn signature must be a PNG or JPEG data: URL.", "Draw it in the app, or use --name with your name.");
    image = fmt === "png" ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
  } else if (!String(p.name).trim()) {
    throw fail("BAD_PARAM", "There's no signature yet.", "Draw one, or give your name with --name.");
  }

  const color = await ink(p.color);
  const font = await doc.embedFont(StandardFonts.TimesRomanItalic);
  const small = await doc.embedFont(StandardFonts.Helvetica);
  const name = String(p.name).trim();
  // standard PDF fonts cover Western European letters only
  if (!image) {
    try {
      font.encodeText(name);
    } catch {
      throw fail("BAD_PARAM", "This name has letters the built-in signature font can't write.", "Draw the signature instead, or type it in the app (which turns it into a picture).");
    }
  }
  const today = localDate();

  for (const i of targets) {
    const page = pages[i];
    const view = pageView(page);
    const rotate = degrees(view.rotation);
    const u = (p.x / 100) * view.width;
    const v = (p.y / 100) * view.height;
    const w = (p.width / 100) * view.width;
    let h;
    if (image) {
      h = (w * image.height) / image.width;
      const [x, y] = view.map(u, v + h); // the picture's bottom-left, as shown
      page.drawImage(image, { x, y, width: w, height: h, rotate });
    } else {
      const size = Math.min(w / (font.widthOfTextAtSize(name, 1) || 1), 72);
      h = font.heightAtSize(size);
      const [x, y] = view.map(u, v + size * 0.8); // baseline
      page.drawText(name, { x, y, size, font, color, rotate });
    }
    if (p.date) {
      const size = Math.max(6, Math.min(11, w / 14));
      const [x, y] = view.map(u, v + h + size * 1.4);
      page.drawText(`Signed ${today}`, { x, y, size, font: small, color, rotate });
    }
  }
  await writeStandardWidths(doc, [font, small]);
  return savePdf(doc);
}

/** Today as YYYY-MM-DD in the signer's own time zone (not UTC: late evening is still today). */
export function localDate(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
