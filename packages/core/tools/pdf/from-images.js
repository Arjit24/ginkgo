// pdf.from-images — images (photos, scans, screenshots) into one PDF, one per page.
// PNG and JPEG go in as they are (no quality loss); other formats are converted
// first, which needs the browser. A photo's EXIF rotation is honoured.
import { fail } from "../../errors.js";
import { toBytes } from "../shared.js";
import { pdfLib, savePdf, PDF_LIMITS } from "./lib.js";
import { readMetadata, imageFormat } from "../images/meta.js";
import { decodeImage, encodeImage } from "../images/codec.js";
import { hasAlpha } from "../images/pixels.js";

export const manifest = {
  id: "pdf.from-images",
  title: "Images to PDF",
  description: "Turn photos, scans or screenshots into one PDF, one image per page.",
  category: "pdf",
  tags: ["images", "photos", "jpg", "png", "scan", "convert", "to pdf", "picture", "combine"],
  input: { type: "image", multiple: true, together: true, min: 1, max: 500 },
  output: { type: "pdf" },
  params: {
    type: "object",
    properties: {
      size: { type: "string", enum: ["image", "a4", "letter"], default: "a4", description: "Page size: each image's own size, A4 or Letter" },
      orientation: { type: "string", enum: ["auto", "portrait", "landscape"], default: "auto", description: "Page orientation (A4 and Letter)" },
      margin: { type: "integer", minimum: 0, maximum: 50, default: 10, description: "Margin in mm" },
    },
  },
  limits: PDF_LIMITS,
  runtimes: ["browser", "node"],
  examples: ["pdf from-images scan1.jpg scan2.jpg", "pdf from-images *.png --size image --margin 0"],
};

const MM = 72 / 25.4;
const PAPER = { a4: [210 * MM, 297 * MM], letter: [612, 792] };
const PX = 0.75; // 96 dpi pixels → points

/** Bytes pdf-lib can embed: PNG or JPEG. Others are converted (browser only). */
async function embeddable(bytes, ctx) {
  const fmt = imageFormat(bytes);
  if (fmt === "png" || fmt === "jpeg") return { bytes, fmt };
  if (!fmt) throw fail("BAD_INPUT", "One of the files isn't an image.");
  const img = await decodeImage(bytes, ctx); // UNSUPPORTED without the browser
  const out = hasAlpha(img) ? "png" : "jpeg";
  return { bytes: await encodeImage(img, { format: out, quality: 92 }, ctx), fmt: out };
}

export async function run(input, p, ctx) {
  const list = (Array.isArray(input) ? input : [input]).map(toBytes);
  if (!list.length) throw fail("BAD_INPUT", "Give at least one image.");
  const { PDFDocument, degrees } = await pdfLib();
  const doc = await PDFDocument.create();
  const margin = p.margin * MM;

  for (const [i, raw] of list.entries()) {
    const { bytes, fmt } = await embeddable(raw, ctx);
    let orientation = 1;
    if (fmt === "jpeg") {
      try {
        orientation = readMetadata(bytes).orientation ?? 1;
      } catch {
        /* no readable EXIF: as stored */
      }
    }
    const image = fmt === "png" ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
    const turn = { 3: 180, 4: 180, 5: 90, 6: 90, 7: 270, 8: 270 }[orientation] ?? 0; // clockwise, mirrors ignored
    const [iw, ih] = [image.width, image.height];
    const [dw, dh] = turn % 180 ? [ih, iw] : [iw, ih]; // as displayed

    let pw, ph;
    if (p.size === "image") [pw, ph] = [dw * PX + 2 * margin, dh * PX + 2 * margin];
    else {
      const [a, b] = PAPER[p.size];
      const landscape = p.orientation === "landscape" || (p.orientation === "auto" && dw > dh);
      [pw, ph] = landscape ? [b, a] : [a, b];
    }
    const boxW = pw - 2 * margin;
    const boxH = ph - 2 * margin;
    if (boxW <= 0 || boxH <= 0) throw fail("BAD_PARAM", "The margin leaves no room for the image.");
    const s = p.size === "image" ? PX : Math.min(boxW / dw, boxH / dh);
    const DW = dw * s;
    const DH = dh * s;
    const bx = margin + (boxW - DW) / 2;
    const by = margin + (boxH - DH) / 2;

    const page = doc.addPage([pw, ph]);
    // drawImage turns counter-clockwise around (x, y); place the origin so the turned image fills the box
    if (turn === 0) page.drawImage(image, { x: bx, y: by, width: DW, height: DH });
    else if (turn === 90) page.drawImage(image, { x: bx, y: by + DH, width: iw * s, height: ih * s, rotate: degrees(-90) });
    else if (turn === 270) page.drawImage(image, { x: bx + DW, y: by, width: iw * s, height: ih * s, rotate: degrees(90) });
    else page.drawImage(image, { x: bx + DW, y: by + DH, width: DW, height: DH, rotate: degrees(180) });
    ctx?.progress?.((i + 1) / list.length);
  }
  return savePdf(doc);
}
