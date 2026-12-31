// Shared by the PDF tools: pdf-lib (loaded only when a PDF tool runs), opening
// and saving, and page lists people can type ("1-3, 5, 8-last").
// pdf-lib is pure JS, so these tools run in the browser and in Node alike.

import { fail } from "../../errors.js";
import { toBytes } from "../shared.js";

let lib = null;

/** pdf-lib's exports (PDFDocument, degrees, …), imported on first use. */
export async function pdfLib() {
  // A literal path, so the offline.html build can see it (scripts/offline.mjs).
  lib ??= import("../../../vendor/pdf-lib/pdf-lib.esm.min.js");
  return lib;
}

export const isPdf = (b) => b?.length >= 5 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d;

/** Open PDF bytes as a pdf-lib document, with errors people understand. */
export async function openPdf(input, name = "This file") {
  const bytes = toBytes(input);
  if (!isPdf(bytes)) {
    // some PDFs have junk before the header; pdf-lib copes if %PDF- is near the start
    const head = new TextDecoder("latin1").decode(bytes.subarray(0, 1024));
    if (!head.includes("%PDF-")) throw fail("BAD_INPUT", `${name} isn't a PDF.`, "Open a .pdf file.");
  }
  const { PDFDocument } = await pdfLib();
  let doc;
  try {
    doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false });
  } catch (e) {
    throw fail("BAD_INPUT", `${name} couldn't be read as a PDF.`, "It may be damaged. Try opening it in a PDF viewer and saving it again.");
  }
  if (doc.isEncrypted) {
    throw fail("BAD_INPUT", `${name} is password-protected.`, "Remove the password in your PDF viewer first (print or save without a password), then try again.");
  }
  if (!doc.getPageCount()) throw fail("BAD_INPUT", `${name} has no pages.`);
  return doc;
}

/** Save a document as bytes (compact cross-reference streams). */
export async function savePdf(doc) {
  doc.setProducer("Ginkgo");
  doc.setModificationDate(new Date());
  return doc.save({ useObjectStreams: true });
}

/** A new document with the given pages (0-based, in that order; repeats allowed) of `src`. */
export async function copyPages(src, indices) {
  const { PDFDocument } = await pdfLib();
  const out = await PDFDocument.create();
  const pages = await out.copyPages(src, indices);
  for (const p of pages) out.addPage(p);
  const title = src.getTitle();
  if (title) out.setTitle(title);
  return out;
}

/**
 * Read a page list against a page count. Returns 0-based indices in the order
 * written. Accepts: "all", "3", "1-3", "8-" or "8-last" (to the end), "-3" (from
 * the start), "5-1" (backwards), "last", "odd", "even", separated by commas or
 * spaces. Throws BAD_PARAM naming the problem.
 */
export function parsePages(spec, count) {
  const text = String(spec ?? "").trim().toLowerCase();
  if (!text || text === "all") return [...Array(count).keys()];
  const out = [];
  const num = (s, part) => {
    if (s === "last" || s === "end") return count;
    if (!/^\d+$/.test(s)) throw fail("BAD_PARAM", `"${part}" isn't a page number or range.`, 'Write pages like "1-3, 5, 8-last".');
    const n = Number(s);
    if (n < 1 || n > count) throw fail("BAD_PARAM", `There's no page ${n}: the PDF has ${count} page${count === 1 ? "" : "s"}.`);
    return n;
  };
  for (const part of text.split(/[\s,;]+/).filter(Boolean)) {
    if (part === "odd" || part === "even") {
      for (let i = part === "odd" ? 0 : 1; i < count; i += 2) out.push(i);
      continue;
    }
    const m = /^([a-z0-9]*)(?:-|–|\.\.)([a-z0-9]*)$/.exec(part);
    if (m) {
      const a = m[1] ? num(m[1], part) : 1;
      const b = m[2] ? num(m[2], part) : count;
      const step = a <= b ? 1 : -1;
      for (let n = a; n !== b + step; n += step) out.push(n - 1);
    } else {
      out.push(num(part, part) - 1);
    }
  }
  if (!out.length) throw fail("BAD_PARAM", "No pages were chosen.");
  return out;
}

/** 0-based indices → the shortest page list, e.g. [0,1,2,4] → "1-3, 5". */
export function formatPages(indices) {
  const parts = [];
  for (let i = 0; i < indices.length; ) {
    let j = i;
    while (j + 1 < indices.length && indices[j + 1] === indices[j] + 1) j++;
    parts.push(j > i + 1 ? `${indices[i] + 1}-${indices[j] + 1}` : j === i + 1 ? `${indices[i] + 1}, ${indices[j] + 1}` : `${indices[i] + 1}`);
    i = j + 1;
  }
  return parts.join(", ");
}

export const PDF_LIMITS = { desktopMB: 500, mobileMB: 100 };

/** Input → list of PDF byte arrays (for tools that take several). */
export const pdfList = (input) => (Array.isArray(input) ? input : [input]).map(toBytes);

/**
 * A page as people see it: its shown size in points, and map(u, v), which turns a
 * point measured from the shown top-left corner (in points, v downwards) into PDF
 * coordinates. Handles the page's rotation and a crop box that doesn't start at 0, 0.
 * Things drawn at a mapped point with `rotate: degrees(rotation)` come out upright.
 */
export function pageView(page) {
  const { x, y, width: W, height: H } = page.getCropBox();
  const rotation = (((page.getRotation().angle % 360) + 360) % 360);
  const sideways = rotation % 180 !== 0;
  const map = {
    0: (u, v) => [x + u, y + H - v],
    90: (u, v) => [x + v, y + u],
    180: (u, v) => [x + W - u, y + v],
    270: (u, v) => [x + W - v, y + H - u],
  }[rotation];
  if (!map) throw fail("BAD_INPUT", "A page has an unusual rotation that this tool can't handle.");
  return { width: sideways ? H : W, height: sideways ? W : H, rotation, map };
}

/** A data: URL's bytes, or null if it isn't one. */
export function dataUrlBytes(s) {
  const m = /^data:([\w/+.-]+)?(;base64)?,(.*)$/s.exec(String(s ?? "").trim());
  if (!m) return null;
  if (!m[2]) return new TextEncoder().encode(decodeURIComponent(m[3]));
  const bin = atob(m[3].replace(/\s+/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Write each standard font's character widths into the PDF. pdf-lib leaves them
 * out (allowed for the 14 standard fonts), and viewers then use their own
 * metrics, which get some characters wrong: "€" came out with no width in both
 * pdf.js and macOS, so it overlapped the next digit. Call after drawing, before saving.
 */
export async function writeStandardWidths(doc, fonts) {
  const { PDFName, PDFNumber } = await pdfLib();
  const cp1252 = new TextDecoder("windows-1252");
  for (const font of fonts) {
    await font.embed(); // creates the font dictionary now, so it can be added to
    const dict = doc.context.lookup(font.ref);
    if (!dict || dict.has(PDFName.of("Widths"))) continue;
    const widths = [];
    for (let code = 32; code <= 255; code++) {
      const ch = cp1252.decode(new Uint8Array([code]));
      let w = 0;
      try {
        w = Math.round(font.widthOfTextAtSize(ch, 1000));
      } catch {
        /* a code with no character in WinAnsi */
      }
      widths.push(PDFNumber.of(w));
    }
    dict.set(PDFName.of("FirstChar"), PDFNumber.of(32));
    dict.set(PDFName.of("LastChar"), PDFNumber.of(255));
    dict.set(PDFName.of("Widths"), doc.context.obj(widths));
  }
}
