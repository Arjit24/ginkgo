// pdf.compress — make a PDF smaller. Photos and scans are usually most of a PDF,
// so they are shrunk to the size a page needs and saved again as JPEG. Text,
// drawings and fonts stay as they are. Also drops what nothing in the file uses
// any more, and packs streams that were left unpacked.
import { decodeJpeg, encodeJpeg } from "../images/jpeg.js";
import { fitSize, resize } from "../images/pixels.js";
import { toBytes } from "../shared.js";
import { openPdf, savePdf, pdfLib, PDF_LIMITS } from "./lib.js";

// Dots per inch if the picture filled the page's longer side, and JPEG quality.
const LEVELS = { print: [220, 85], balanced: [150, 75], small: [100, 60] };
const MIN_BYTES = 8_000; // smaller pictures aren't worth another round of JPEG
const WORTH = 0.9; // replace a picture only if it gets at least 10% smaller

export const manifest = {
  id: "pdf.compress",
  title: "Compress a PDF",
  description: "Make a PDF smaller by shrinking the photos and scans in it. Text stays sharp and can still be selected.",
  category: "pdf",
  tags: ["compress", "reduce", "shrink", "smaller", "size", "email", "scan", "optimize", "pdf"],
  input: { type: "pdf" },
  output: { type: "pdf" },
  params: {
    type: "object",
    properties: {
      level: { type: "string", enum: Object.keys(LEVELS), default: "balanced", description: "Picture quality" },
    },
  },
  limits: PDF_LIMITS,
  runtimes: ["browser", "node"],
  examples: ["pdf compress scan.pdf", "pdf compress scan.pdf small", "pdf compress brochure.pdf --level print"],
};

/** Undo the PNG and TIFF row filters some writers use before packing pixels. */
function unfilter(data, predictor, comps, width, height) {
  const stride = width * comps;
  const out = new Uint8Array(stride * height);
  if (predictor === 2) {
    out.set(data.subarray(0, out.length));
    for (let y = 0; y < height; y++) for (let i = y * stride + comps; i < (y + 1) * stride; i++) out[i] += out[i - comps];
    return out;
  }
  for (let y = 0, at = 0; y < height; y++) {
    const filter = data[at++];
    const row = y * stride;
    for (let x = 0; x < stride; x++, at++) {
      const a = x >= comps ? out[row + x - comps] : 0;
      const b = y ? out[row + x - stride] : 0;
      const c = x >= comps && y ? out[row + x - stride - comps] : 0;
      let add = 0;
      if (filter === 1) add = a;
      else if (filter === 2) add = b;
      else if (filter === 3) add = (a + b) >> 1;
      else if (filter === 4) {
        const [pa, pb, pc] = [Math.abs(b - c), Math.abs(a - c), Math.abs(a + b - 2 * c)];
        add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[row + x] = data[at] + add;
    }
  }
  return out;
}

/** Components in a JPEG file: 1 grey, 3 colour, 4 print colours; 0 if it can't be told. */
function jpegComponents(b) {
  for (let i = 2; i + 9 < b.length; ) {
    if (b[i] !== 0xff) return 0;
    const m = b[i + 1];
    if (m === 0xff) i++;
    else if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return b[i + 9];
    else i += 2 + ((b[i + 2] << 8) | b[i + 3]);
  }
  return 0;
}

export async function run(input, { level = "balanced" } = {}, ctx) {
  const original = toBytes(Array.isArray(input) ? input[0] : input);
  const doc = await openPdf(original);
  const { PDFName, PDFDict, PDFArray, PDFRef, PDFNumber, PDFRawStream, decodePDFRawStream } = await pdfLib();
  const { context } = doc;
  const N = (s) => PDFName.of(s);
  const [dpi, quality] = LEVELS[level];

  // Private data of the program that made the file, and page thumbnails: no viewer needs them.
  for (const holder of [doc.catalog, ...doc.getPages().map((p) => p.node)]) for (const k of ["PieceInfo", "Thumb"]) holder.delete(N(k));

  // Drop every object that can't be reached from the document (deleted pages, old versions).
  const used = new Set();
  const todo = Object.values(context.trailerInfo).filter(Boolean);
  while (todo.length) {
    const v = todo.pop();
    if (v instanceof PDFRef) {
      if (used.has(v.tag)) continue;
      used.add(v.tag);
      todo.push(context.lookup(v));
    } else if (v instanceof PDFDict) todo.push(...v.values());
    else if (v instanceof PDFArray) todo.push(...v.asArray());
    else if (v?.dict instanceof PDFDict) todo.push(...v.dict.values());
  }
  for (const [ref] of context.enumerateIndirectObjects()) if (!used.has(ref.tag)) context.delete(ref);

  // The most pixels a picture can use: the longest page side at this many dots per inch.
  const inches = Math.max(...doc.getPages().map((p) => Math.max(p.getWidth(), p.getHeight()))) / 72;
  const maxSide = Math.max(300, Math.round(inches * dpi));

  const number = (d, k) => {
    const v = d.lookup(N(k));
    return v instanceof PDFNumber ? v.asNumber() : 0;
  };
  /** Components of a colour space whose values are plain grey or RGB, else 0. */
  const components = (cs) => {
    if (cs instanceof PDFArray && cs.lookup(0) === N("ICCBased")) {
      const n = number(cs.lookup(1).dict, "N");
      return n === 1 || n === 3 ? n : 0;
    }
    const name = cs instanceof PDFArray ? cs.lookup(0) : cs;
    return name === N("DeviceRGB") || name === N("CalRGB") ? 3 : name === N("DeviceGray") || name === N("CalGray") ? 1 : 0;
  };

  // Soft masks are pictures too, but hold transparency: JPEG would leave a dirty edge.
  const objects = context.enumerateIndirectObjects();
  const masks = new Set(objects.flatMap(([, o]) => (o instanceof PDFRawStream && o.dict.get(N("SMask")) instanceof PDFRef ? [o.dict.get(N("SMask")).tag] : [])));

  /** A picture's pixels, or null if it is a kind this leaves alone. */
  function pixels(s, filter) {
    const d = s.dict;
    const [w, h] = [number(d, "Width"), number(d, "Height")];
    const n = components(d.lookup(N("ColorSpace")));
    if (!n || number(d, "BitsPerComponent") !== 8 || w < 1 || h < 1) return null;
    if (filter === N("DCTDecode")) return jpegComponents(s.contents) === n ? decodeJpeg(s.contents) : null;
    const parms = d.lookup(N("DecodeParms"));
    const settings = parms instanceof PDFArray ? parms.lookup(0) : parms;
    let raw = decodePDFRawStream(PDFRawStream.of(context.obj({ Filter: "FlateDecode" }), s.contents)).decode();
    const predictor = settings instanceof PDFDict ? number(settings, "Predictor") || 1 : 1;
    if (predictor > 1) raw = unfilter(raw, predictor, n, w, h);
    if (raw.length < w * h * n) return null;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let i = 0, k = 0; k < data.length; i += n, k += 4) {
      data[k] = raw[i];
      data[k + 1] = raw[n === 3 ? i + 1 : i];
      data[k + 2] = raw[n === 3 ? i + 2 : i];
      data[k + 3] = 255;
    }
    return { width: w, height: h, data };
  }

  for (const [i, [ref, s]] of objects.entries()) {
    ctx?.checkCancelled();
    ctx?.progress?.((i / objects.length) * 0.95);
    if (!(s instanceof PDFRawStream)) continue;
    const d = s.dict;
    const filters = d.lookup(N("Filter"));
    if (!filters) {
      // Left unpacked: pack it. XMP metadata stays readable, as the standard asks.
      if (d.get(N("Type")) === N("Metadata")) continue;
      const packed = context.flateStream(s.contents);
      if (packed.contents.length < s.contents.length) {
        for (const [k, v] of d.entries()) if (k !== N("Length")) packed.dict.set(k, v);
        context.assign(ref, packed);
      }
      continue;
    }
    const filter = filters instanceof PDFArray ? (filters.size() === 1 ? filters.lookup(0) : null) : filters;
    if (d.lookup(N("Subtype")) !== N("Image") || s.contents.length < MIN_BYTES || masks.has(ref.tag)) continue;
    if (filter !== N("DCTDecode") && filter !== N("FlateDecode")) continue;
    if (["ImageMask", "Mask", "Decode"].some((k) => d.has(N(k)))) continue;
    if (d.lookup(N("SMask"))?.dict?.has(N("Matte"))) continue; // its colours are already mixed with the mask

    let img;
    try {
      img = pixels(s, filter);
    } catch {
      continue; // a picture this can't read stays as it is
    }
    if (!img) continue;
    if (Math.max(img.width, img.height) > maxSide) {
      const { width, height } = fitSize(img.width, img.height, { width: maxSide, height: maxSide });
      img = resize(img, width, height);
    }
    const jpeg = encodeJpeg(img, quality);
    if (jpeg.length > s.contents.length * WORTH) continue;
    const out = PDFRawStream.of(context.obj({}), jpeg);
    for (const [k, v] of d.entries()) if (![N("Length"), N("DecodeParms"), N("Filter")].includes(k)) out.dict.set(k, v);
    out.dict.set(N("Filter"), N("DCTDecode"));
    out.dict.set(N("Width"), PDFNumber.of(img.width));
    out.dict.set(N("Height"), PDFNumber.of(img.height));
    // A colour picture that turned out to be all grey is saved with one component.
    if (jpegComponents(jpeg) !== components(d.lookup(N("ColorSpace")))) out.dict.set(N("ColorSpace"), N("DeviceGray"));
    context.assign(ref, out);
  }

  const saved = await savePdf(doc);
  ctx?.progress?.(1);
  return saved.length < original.length ? saved : original; // never hand back a bigger file
}
