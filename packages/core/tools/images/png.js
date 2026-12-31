// A small, dependency-free PNG decoder and encoder. It uses the platform's
// (De)CompressionStream for zlib, which browsers and Node 18+ both have, so the
// CLI and MCP can resize, crop and rotate PNGs without a canvas.
//
// decodePng(bytes) → { width, height, data: Uint8ClampedArray (RGBA, 8-bit) }
// encodePng(image) → Uint8Array (8-bit RGB, or RGBA when the image has transparency)

import { fail } from "../../errors.js";
import { crc32 } from "../../zip.js";
import { hasAlpha } from "./pixels.js";

const SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export const isPng = (b) => b?.length >= 8 && SIG.every((v, i) => b[i] === v);

async function zlib(bytes, mode) {
  const Stream = mode === "inflate" ? globalThis.DecompressionStream : globalThis.CompressionStream;
  if (!Stream) throw fail("UNSUPPORTED", "This runtime can't (de)compress data.", "Use a current browser or Node 18 or later.");
  const stream = new Blob([bytes]).stream().pipeThrough(new Stream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** The chunks of a PNG: [{ type, data, start, end }] (start/end span the whole chunk in the file). */
export function pngChunks(bytes) {
  if (!isPng(bytes)) throw fail("BAD_INPUT", "This isn't a PNG file.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = [];
  let p = 8;
  while (p + 12 <= bytes.length) {
    const len = view.getUint32(p);
    const type = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]);
    const end = p + 12 + len;
    if (end > bytes.length) throw fail("BAD_INPUT", "The PNG file is cut off or damaged.");
    out.push({ type, data: bytes.subarray(p + 8, p + 8 + len), start: p, end });
    p = end;
    if (type === "IEND") break;
  }
  return out;
}

const ADAM7 = [
  [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
]; // [x0, y0, dx, dy]

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** Decode any standard PNG (all colour types and bit depths, interlaced or not) to 8-bit RGBA. */
export async function decodePng(bytes) {
  const chunks = pngChunks(bytes);
  const ihdr = chunks.find((c) => c.type === "IHDR");
  if (!ihdr || ihdr.data.length < 13) throw fail("BAD_INPUT", "The PNG file has no header.");
  const hv = new DataView(ihdr.data.buffer, ihdr.data.byteOffset, 13);
  const width = hv.getUint32(0);
  const height = hv.getUint32(4);
  const [depth, ctype, , , interlace] = ihdr.data.subarray(8, 13);
  const ch = CHANNELS[ctype];
  if (!ch || ![1, 2, 4, 8, 16].includes(depth)) throw fail("BAD_INPUT", "This PNG uses a format that isn't valid.");
  if (!width || !height || width > 30000 || height > 30000) throw fail("TOO_LARGE", `The PNG is ${width} × ${height} pixels, too large to open.`);

  const plte = chunks.find((c) => c.type === "PLTE")?.data;
  const trns = chunks.find((c) => c.type === "tRNS")?.data;
  if (ctype === 3 && !plte) throw fail("BAD_INPUT", "This PNG has no colour palette.");

  const idat = chunks.filter((c) => c.type === "IDAT");
  const joined = new Uint8Array(idat.reduce((n, c) => n + c.data.length, 0));
  let off = 0;
  for (const c of idat) joined.set(c.data, off), (off += c.data.length);
  let raw;
  try {
    raw = await zlib(joined, "inflate");
  } catch {
    throw fail("BAD_INPUT", "The PNG's image data is damaged.");
  }

  const out = new Uint8ClampedArray(width * height * 4);
  const bpp = Math.max(1, (ch * depth) >> 3); // bytes per pixel for filtering
  const max = (1 << depth) - 1;
  // transparent colour key for grey / RGB images
  const tv = trns && new DataView(trns.buffer, trns.byteOffset, trns.byteLength);
  const keyGrey = ctype === 0 && trns?.length >= 2 ? tv.getUint16(0) : -1;
  const keyRgb = ctype === 2 && trns?.length >= 6 ? [tv.getUint16(0), tv.getUint16(2), tv.getUint16(4)] : null;

  let pos = 0;
  const passes = interlace ? ADAM7 : [[0, 0, 1, 1]];
  for (const [x0, y0, dx, dy] of passes) {
    const pw = Math.ceil((width - x0) / dx);
    const ph = Math.ceil((height - y0) / dy);
    if (pw <= 0 || ph <= 0) continue;
    const stride = Math.ceil((pw * ch * depth) / 8);
    let prev = new Uint8Array(stride);
    for (let r = 0; r < ph; r++) {
      if (pos + 1 + stride > raw.length) throw fail("BAD_INPUT", "The PNG's image data is cut off.");
      const ft = raw[pos];
      const line = raw.slice(pos + 1, pos + 1 + stride);
      pos += 1 + stride;
      unfilter(ft, line, prev, bpp);
      prev = line;
      const y = y0 + r * dy;
      for (let c = 0; c < pw; c++) {
        const x = x0 + c * dx;
        const o = (y * width + x) * 4;
        const sample = (k) => {
          // k-th sample of pixel c in this line
          const bit = (c * ch + k) * depth;
          if (depth === 8) return line[bit >> 3];
          if (depth === 16) return (line[bit >> 3] << 8) | line[(bit >> 3) + 1];
          return (line[bit >> 3] >> (8 - depth - (bit & 7))) & max;
        };
        const to8 = (v) => (depth === 16 ? v >> 8 : depth === 8 ? v : Math.round((v * 255) / max));
        if (ctype === 3) {
          const i = sample(0);
          out[o] = plte[i * 3];
          out[o + 1] = plte[i * 3 + 1];
          out[o + 2] = plte[i * 3 + 2];
          out[o + 3] = trns && i < trns.length ? trns[i] : 255;
        } else if (ctype === 0 || ctype === 4) {
          const v = sample(0);
          out[o] = out[o + 1] = out[o + 2] = to8(v);
          out[o + 3] = ctype === 4 ? to8(sample(1)) : v === keyGrey ? 0 : 255;
        } else {
          const r0 = sample(0), g0 = sample(1), b0 = sample(2);
          out[o] = to8(r0);
          out[o + 1] = to8(g0);
          out[o + 2] = to8(b0);
          out[o + 3] = ctype === 6 ? to8(sample(3)) : keyRgb && r0 === keyRgb[0] && g0 === keyRgb[1] && b0 === keyRgb[2] ? 0 : 255;
        }
      }
    }
  }
  return { width, height, data: out };
}

function unfilter(ft, line, prev, bpp) {
  const n = line.length;
  switch (ft) {
    case 0:
      return;
    case 1:
      for (let i = bpp; i < n; i++) line[i] = (line[i] + line[i - bpp]) & 255;
      return;
    case 2:
      for (let i = 0; i < n; i++) line[i] = (line[i] + prev[i]) & 255;
      return;
    case 3:
      for (let i = 0; i < n; i++) line[i] = (line[i] + (((i >= bpp ? line[i - bpp] : 0) + prev[i]) >> 1)) & 255;
      return;
    case 4:
      for (let i = 0; i < n; i++) line[i] = (line[i] + paeth(i >= bpp ? line[i - bpp] : 0, prev[i], i >= bpp ? prev[i - bpp] : 0)) & 255;
      return;
    default:
      throw fail("BAD_INPUT", "The PNG's image data is damaged.");
  }
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/**
 * Encode RGBA pixels as an 8-bit PNG (RGB if fully opaque). Each row gets the
 * filter that compresses best by the usual heuristic. `text` adds tEXt notes
 * (Latin-1 keyword → value), e.g. a comparison's numbers.
 */
export async function encodePng(img, { text = {} } = {}) {
  const { width, height, data } = img;
  const alpha = hasAlpha(img);
  const ch = alpha ? 4 : 3;
  const stride = width * ch;
  const raw = new Uint8Array(height * (stride + 1));
  let prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  const cand = new Uint8Array(stride);
  const best = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * 4;
      const d = x * ch;
      cur[d] = data[s];
      cur[d + 1] = data[s + 1];
      cur[d + 2] = data[s + 2];
      if (alpha) cur[d + 3] = data[s + 3];
    }
    let bestType = 0;
    let bestScore = Infinity;
    for (let ft = 0; ft < 5; ft++) {
      let score = 0;
      for (let i = 0; i < stride; i++) {
        const a = i >= ch ? cur[i - ch] : 0;
        const b = prev[i];
        const c = i >= ch ? prev[i - ch] : 0;
        const v = (cur[i] - (ft === 0 ? 0 : ft === 1 ? a : ft === 2 ? b : ft === 3 ? (a + b) >> 1 : paeth(a, b, c))) & 255;
        cand[i] = v;
        score += v < 128 ? v : 256 - v;
      }
      if (score < bestScore) (bestScore = score), (bestType = ft), best.set(cand);
    }
    const o = y * (stride + 1);
    raw[o] = bestType;
    raw.set(best, o + 1);
    prev = cur.slice();
  }
  const ihdr = new Uint8Array(13);
  const hv = new DataView(ihdr.buffer);
  hv.setUint32(0, width);
  hv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = alpha ? 6 : 2;
  const notes = Object.entries(text).map(([k, v]) => {
    const kb = new TextEncoder().encode(k.slice(0, 79));
    const vb = new TextEncoder().encode(String(v)); // ASCII in practice (JSON of numbers)
    const d = new Uint8Array(kb.length + 1 + vb.length);
    d.set(kb);
    d.set(vb, kb.length + 1);
    return chunk("tEXt", d);
  });
  const parts = [new Uint8Array(SIG), chunk("IHDR", ihdr), ...notes, chunk("IDAT", await zlib(raw, "deflate")), chunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let p = 0;
  for (const part of parts) out.set(part, p), (p += part.length);
  return out;
}
