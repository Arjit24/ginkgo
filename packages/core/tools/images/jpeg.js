// A dependency-free JPEG decoder and encoder, so the CLI and MCP can open and
// save photos without a canvas. Both are plain synchronous functions.
//
// decodeJpeg(bytes, { maxPixels }) → { width, height, data: Uint8ClampedArray (RGBA, 8-bit) }
//   Baseline, extended and progressive Huffman files; any sampling factors; grey,
//   YCbCr, RGB, CMYK and YCCK. EXIF rotation and colour profiles are left to the caller.
// encodeJpeg(image, quality 1–100) → Uint8Array (baseline, Huffman tables fitted to the image)

import { fail } from "../../errors.js";
import { MAX_SIDE } from "./pixels.js";

// Zigzag position → place in the 8 × 8 block. The 16 extra entries catch runs
// that go past the end in damaged files.
const ZIGZAG = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
  63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63,
]);

const damaged = (what = "The JPEG file is cut off or damaged.") => fail("BAD_INPUT", what);
const isRestart = (m) => m >= 0xd0 && m <= 0xd7;

// ── decode: Huffman codes ──

const FAST = 9; // codes up to this long are found with one table lookup

/** A DHT table → lookup data. Entries are (code length << 8) | symbol. */
function huffmanTable(counts, symbols) {
  const fast = new Uint16Array(1 << FAST);
  const limit = new Int32Array(18); // first 16-bit value past the codes of each length
  const base = new Int32Array(18); // symbol index = (code >> (16 - length)) + base
  let code = 0;
  let k = 0;
  for (let len = 1; len <= 16; len++) {
    base[len] = k - code;
    for (let i = 0; i < counts[len - 1]; i++, k++, code++) {
      if (len <= FAST) fast.fill((len << 8) | symbols[k], code << (FAST - len), (code + 1) << (FAST - len));
    }
    if (code > 1 << len) throw damaged();
    limit[len] = code << (16 - len);
    code <<= 1;
  }
  return { fast, limit, base, symbols };
}

function longCode(t, v) {
  for (let len = FAST + 1; len <= 16; len++) if (v < t.limit[len]) return (len << 8) | t.symbols[(v >> (16 - len)) + t.base[len]];
  return 16 << 8; // no such code: damaged data, read as 0
}

/** The next 16 bits at bit position p. */
const peek = (d, p) => (((d[p >>> 3] << 16) | (d[(p >>> 3) + 1] << 8) | d[(p >>> 3) + 2]) >> (8 - (p & 7))) & 0xffff;
const nextCode = (t, v) => t.fast[v >> (16 - FAST)] || longCode(t, v);
/** The top s bits of v as a signed JPEG value. */
const signed = (v, s) => ((v >>= 16 - s), v < 1 << (s - 1) ? v - (1 << s) + 1 : v);

// ── decode: blocks ──
// Each reader takes the scan state s (s.d bytes, s.p bit position), the component
// and where its coefficients go. The data is padded, so a block can't read past it.

/** A whole block of a sequential file. Returns the last coefficient that was set. */
function readBlock(s, c, out) {
  const d = s.d;
  let p = s.p;
  let e = nextCode(c.dc, peek(d, p));
  p += e >> 8;
  let n = e & 15;
  if (n) (c.pred += signed(peek(d, p), n)), (p += n);
  out[0] = c.pred;
  const ac = c.ac;
  let last = 0;
  for (let k = 1; k < 64; k++) {
    e = nextCode(ac, peek(d, p));
    p += e >> 8;
    n = e & 15;
    k += (e >> 4) & 15;
    if (n) {
      out[ZIGZAG[k]] = signed(peek(d, p), n);
      p += n;
      last = k;
    } else if ((e & 0xf0) !== 0xf0) break;
  }
  s.p = p;
  return last;
}

function dcFirst(s, c, out, o) {
  const e = nextCode(c.dc, peek(s.d, s.p));
  const n = e & 15;
  s.p += e >> 8;
  if (n) (c.pred += signed(peek(s.d, s.p), n)), (s.p += n);
  out[o] = c.pred << s.al;
}

function dcRefine(s, c, out, o) {
  if (peek(s.d, s.p++) >> 15) out[o] |= 1 << s.al;
}

function acFirst(s, c, out, o) {
  if (s.eobrun) return void s.eobrun--;
  const { d, se, al } = s;
  let p = s.p;
  for (let k = s.ss; k <= se; k++) {
    const e = nextCode(c.ac, peek(d, p));
    const n = e & 15;
    const r = (e >> 4) & 15;
    p += e >> 8;
    if (n) {
      k += r;
      out[o + ZIGZAG[k]] = signed(peek(d, p), n) << al;
      p += n;
    } else if (r === 15) k += 15;
    else {
      // the rest of this block, and of the next eobrun blocks, is zero
      s.eobrun = (1 << r) - 1;
      if (r) (s.eobrun += peek(d, p) >> (16 - r)), (p += r);
      break;
    }
  }
  s.p = p;
}

/** One more bit of precision: for coefficients already set, and for newly set ones. */
function acRefine(s, c, out, o) {
  const { d, se } = s;
  const bit = 1 << s.al;
  let p = s.p;
  let k = s.ss;
  while (k <= se) {
    let run = 64; // in an end-of-block run: only correct what's there
    let value = 0;
    if (!s.eobrun) {
      const e = nextCode(c.ac, peek(d, p));
      p += e >> 8;
      run = (e >> 4) & 15;
      if (e & 15) value = peek(d, p++) >> 15 ? bit : -bit;
      else if (run < 15) {
        s.eobrun = 1 << run;
        if (run) (s.eobrun += peek(d, p) >> (16 - run)), (p += run);
        run = 64;
      }
    }
    for (; k <= se; k++) {
      const i = o + ZIGZAG[k];
      const v = out[i];
      if (v) {
        if (peek(d, p++) >> 15 && !(v & bit)) out[i] = v > 0 ? v + bit : v - bit;
      } else if (run-- === 0) {
        if (value) out[i] = value;
        k++;
        break;
      }
    }
    if (s.eobrun) {
      s.eobrun--;
      break;
    }
  }
  s.p = p;
}

// ── decode: inverse DCT ──

const work = new Int32Array(64);

/** Coefficients × quant table → 8 × 8 pixels: the integer method of libjpeg ("islow"), so results match it. */
function idct(c, o, q, out, p, stride) {
  const w = work;
  const mul = Math.imul;
  for (let i = 0; i < 8; i++) {
    const a = o + i;
    const c1 = c[a + 8], c2 = c[a + 16], c3 = c[a + 24], c4 = c[a + 32], c5 = c[a + 40], c6 = c[a + 48], c7 = c[a + 56];
    if (!(c1 | c2 | c3 | c4 | c5 | c6 | c7)) {
      w[i] = w[i + 8] = w[i + 16] = w[i + 24] = w[i + 32] = w[i + 40] = w[i + 48] = w[i + 56] = (c[a] * q[i]) << 2;
      continue;
    }
    const s0 = c[a] * q[i], s4 = c4 * q[i + 32], s2 = c2 * q[i + 16], s6 = c6 * q[i + 48];
    const z = mul(s2 + s6, 4433);
    const e2 = z - mul(s6, 15137), e3 = z + mul(s2, 6270);
    const e0 = (s0 + s4) << 13, e1 = (s0 - s4) << 13;
    const t0 = e0 + e3 + 1024, t3 = e0 - e3 + 1024, t1 = e1 + e2 + 1024, t2 = e1 - e2 + 1024;
    const o0 = c7 * q[i + 56], o1 = c5 * q[i + 40], o2 = c3 * q[i + 24], o3 = c1 * q[i + 8];
    const z5 = mul(o0 + o2 + o1 + o3, 9633);
    const z1 = mul(o0 + o3, -7373), z2 = mul(o1 + o2, -20995);
    const z3 = mul(o0 + o2, -16069) + z5, z4 = mul(o1 + o3, -3196) + z5;
    const u0 = mul(o0, 2446) + z1 + z3, u1 = mul(o1, 16819) + z2 + z4;
    const u2 = mul(o2, 25172) + z2 + z3, u3 = mul(o3, 12299) + z1 + z4;
    w[i] = (t0 + u3) >> 11;
    w[i + 56] = (t0 - u3) >> 11;
    w[i + 8] = (t1 + u2) >> 11;
    w[i + 48] = (t1 - u2) >> 11;
    w[i + 16] = (t2 + u1) >> 11;
    w[i + 40] = (t2 - u1) >> 11;
    w[i + 24] = (t3 + u0) >> 11;
    w[i + 32] = (t3 - u0) >> 11;
  }
  const half = (1 << 17) + (128 << 18); // rounding, and back from −128…127 to 0…255
  for (let i = 0; i < 64; i += 8, p += stride) {
    const o3 = w[i + 1], s2 = w[i + 2], o2 = w[i + 3], s4 = w[i + 4], o1 = w[i + 5], s6 = w[i + 6], o0 = w[i + 7];
    const e0 = ((w[i] + s4) << 13) + half, e1 = ((w[i] - s4) << 13) + half;
    if (!(o3 | s2 | o2 | s4 | o1 | s6 | o0)) {
      const v = e0 >> 18;
      out[p] = out[p + 1] = out[p + 2] = out[p + 3] = out[p + 4] = out[p + 5] = out[p + 6] = out[p + 7] = v;
      continue;
    }
    const z = mul(s2 + s6, 4433);
    const e2 = z - mul(s6, 15137), e3 = z + mul(s2, 6270);
    const t0 = e0 + e3, t3 = e0 - e3, t1 = e1 + e2, t2 = e1 - e2;
    const z5 = mul(o0 + o2 + o1 + o3, 9633);
    const z1 = mul(o0 + o3, -7373), z2 = mul(o1 + o2, -20995);
    const z3 = mul(o0 + o2, -16069) + z5, z4 = mul(o1 + o3, -3196) + z5;
    const u0 = mul(o0, 2446) + z1 + z3, u1 = mul(o1, 16819) + z2 + z4;
    const u2 = mul(o2, 25172) + z2 + z3, u3 = mul(o3, 12299) + z1 + z4;
    out[p] = (t0 + u3) >> 18;
    out[p + 7] = (t0 - u3) >> 18;
    out[p + 1] = (t1 + u2) >> 18;
    out[p + 6] = (t1 - u2) >> 18;
    out[p + 2] = (t2 + u1) >> 18;
    out[p + 5] = (t2 - u1) >> 18;
    out[p + 3] = (t3 + u0) >> 18;
    out[p + 4] = (t3 - u0) >> 18;
  }
}

/** A block with only its average set, which is most of a smooth image. */
function flatBlock(v, out, p, stride) {
  v = ((v + 4) >> 3) + 128;
  for (let y = 0; y < 8; y++, p += stride)
    out[p] = out[p + 1] = out[p + 2] = out[p + 3] = out[p + 4] = out[p + 5] = out[p + 6] = out[p + 7] = v;
}

// ── decode: the file ──

function readFrame(d, marker, maxPixels) {
  if (marker !== 0xc0 && marker !== 0xc1 && marker !== 0xc2)
    throw fail("UNSUPPORTED", `This is ${marker > 0xc8 ? "an arithmetic-coded" : marker === 0xc3 ? "a lossless" : "a hierarchical"} JPEG, a rare kind that can't be opened here.`, "Save it again as a normal JPEG first.");
  if (d.length < 6 || d.length < 6 + d[5] * 3) throw damaged();
  if (d[0] !== 8) throw fail("UNSUPPORTED", `This JPEG has ${d[0]} bits per colour; only 8 can be opened here.`, "Save it again as a normal JPEG first.");
  const height = (d[1] << 8) | d[2];
  const width = (d[3] << 8) | d[4];
  if (!width || !height) throw damaged("The JPEG file doesn't say how big the picture is.");
  if (width > MAX_SIDE || height > MAX_SIDE || width * height > (maxPixels ?? Infinity))
    throw fail("TOO_LARGE", `The JPEG is ${width} × ${height} pixels, too large to open.`);
  if (![1, 3, 4].includes(d[5])) throw fail("UNSUPPORTED", `This JPEG has ${d[5]} colour channels, which can't be opened here.`);
  const comps = [];
  for (let i = 6; i < 6 + d[5] * 3; i += 3) {
    const [h, v] = [d[i + 1] >> 4, d[i + 1] & 15];
    if (!h || !v || h > 4 || v > 4 || d[i + 2] > 3) throw damaged();
    comps.push({ id: d[i], h, v, tq: d[i + 2], q: null, pred: 0, dc: null, ac: null });
  }
  const hMax = Math.max(...comps.map((c) => c.h));
  const vMax = Math.max(...comps.map((c) => c.v));
  const mcusX = Math.ceil(width / (8 * hMax));
  const mcusY = Math.ceil(height / (8 * vMax));
  for (const c of comps) {
    c.w = Math.ceil((width * c.h) / hMax); // real samples; the plane is padded to whole MCUs
    c.hgt = Math.ceil((height * c.v) / vMax);
    c.bw = mcusX * c.h;
    c.bh = mcusY * c.v;
  }
  return { width, height, comps, hMax, vMax, mcusX, mcusY, progressive: marker === 0xc2, ready: false };
}

/** Memory for the pixels, only once there is a scan. Grey, so missing parts show as grey. */
function allocate(frame) {
  if (frame.ready) return;
  for (const c of frame.comps) {
    c.plane = new Uint8ClampedArray(c.bw * c.bh * 64).fill(128);
    if (frame.progressive) c.coefs = new Int16Array(c.bw * c.bh * 64);
  }
  frame.ready = true;
}

const PAD = 512; // more than the longest possible block, so reads never leave the buffer

/**
 * Decode one scan whose data starts at `pos`. Returns { pos, blocks }: where the
 * next marker is, and how many blocks were read.
 */
function readScan(bytes, pos, buf, frame, comps, { ss, se, ah, al, restart }) {
  const s = { d: buf, p: 0, ss, se, al, eobrun: 0 };
  const { progressive } = frame;
  const read = !ss ? (ah ? dcRefine : dcFirst) : ah ? acRefine : acFirst;
  const block = new Int16Array(64);
  // One component: its own blocks in rows. Several: MCUs, with h × v blocks of each.
  const single = comps.length === 1 ? comps[0] : null;
  const across = single ? Math.ceil(single.w / 8) : frame.mcusX;
  const total = across * (single ? Math.ceil(single.hgt / 8) : frame.mcusY);
  const interval = restart || total;
  let end = 0; // bits in the buffer
  let blocks = 0;

  const one = (c, bx, by) => {
    if (progressive) read(s, c, c.coefs, (by * c.bw + bx) * 64);
    else {
      const last = readBlock(s, c, block);
      const at = by * c.bw * 64 + bx * 8;
      if (s.p <= end) {
        if (last) idct(block, 0, c.q, c.plane, at, c.bw * 8);
        else flatBlock(block[0] * c.q[0], c.plane, at, c.bw * 8);
      }
      if (last) block.fill(0);
    }
    if (s.p > end) return false; // out of data
    blocks++;
    return true;
  };
  const mcu = (n) => {
    const y = (n / across) | 0;
    const x = n - y * across;
    if (single) return one(single, x, y);
    for (const c of comps)
      for (let v = 0; v < c.v; v++) for (let h = 0; h < c.h; h++) if (!one(c, x * c.h + h, y * c.v + v)) return false;
    return true;
  };

  for (let part = 0; ; ) {
    // Copy up to the next marker without the stuffed zeros, so reading bits is simple.
    let n = 0;
    let marker = 0;
    while (pos < bytes.length) {
      const b = bytes[pos++];
      if (b !== 0xff) {
        buf[n++] = b;
        continue;
      }
      while (bytes[pos] === 0xff) pos++; // fill bytes
      const m = bytes[pos++];
      if (m === 0) buf[n++] = 0xff;
      else if (m >= 0xc0 && !(isRestart(m) && !restart)) {
        marker = m;
        break;
      } // anything else is a stray marker: ignored
    }
    buf.fill(0, n, n + PAD);
    end = Math.min(n, 0x0fffffff) * 8; // bit positions stay within 31 bits
    s.p = s.eobrun = 0;
    for (const c of comps) c.pred = 0;
    for (let i = part * interval, stop = Math.min(total, i + interval); i < stop; i++) if (!mcu(i)) break;
    if (!isRestart(marker)) return { pos: marker ? pos - 2 : pos, blocks };
    // Restart markers count 0–7: when some went missing, leave their part out.
    const skipped = (marker - 0xd0 - part) & 7;
    part += skipped < 6 ? skipped + 1 : 1;
    if (part * interval >= total) return { pos, blocks };
  }
}

function finishProgressive(c) {
  const { coefs, plane, bw, bh, q } = c;
  if (!q) return;
  for (let by = 0, o = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++, o += 64) {
      let k = 1;
      while (k < 64 && !coefs[o + k]) k++;
      const at = by * bw * 64 + bx * 8;
      if (k < 64) idct(coefs, o, q, plane, at, bw * 8);
      else flatBlock(coefs[o] * q[0], plane, at, bw * 8);
    }
  }
  c.coefs = null;
}

/** Fill c.line with row y of a component at full width. Halved colour is smoothed as libjpeg does. */
function upsample(c, frame, y) {
  const { plane, w, hgt, line } = c;
  const stride = c.bw * 8;
  const width = frame.width;
  const sx = frame.hMax / c.h;
  const sy = frame.vMax / c.v;
  const row = Math.min(hgt - 1, Math.floor(y / sy));
  const o = row * stride;
  if (sx === 1 && sy === 1) return line.set(plane.subarray(o, o + width));
  if ((sx !== 1 && sx !== 2) || (sy !== 1 && sy !== 2)) {
    for (let x = 0; x < width; x++) line[x] = plane[o + Math.min(w - 1, Math.floor(x / sx))];
    return;
  }
  // ¾ of the nearest sample, ¼ of the next nearest, in each halved direction
  const near = sy === 1 ? row : Math.max(0, Math.min(hgt - 1, y & 1 ? row + 1 : row - 1));
  const f = near * stride;
  if (sx === 1) {
    const round = y & 1 ? 2 : 1;
    for (let x = 0; x < width; x++) line[x] = (3 * plane[o + x] + plane[f + x] + round) >> 2;
    return;
  }
  const [shift, r0, r1] = sy === 1 ? [2, 1, 2] : [4, 8, 7];
  const k = sy === 1 ? 0 : 1; // weight of the other row
  const m = sy === 1 ? 1 : 3;
  let prev = m * plane[o] + k * plane[f];
  let cur = prev;
  for (let x = 0, i = 0; i < w; i++, x += 2) {
    const j = i + 1 < w ? i + 1 : i;
    const next = m * plane[o + j] + k * plane[f + j];
    line[x] = (3 * cur + prev + r0) >> shift;
    line[x + 1] = (3 * cur + next + r1) >> shift;
    prev = cur;
    cur = next;
  }
}

// YCbCr → RGB, 16-bit fixed point
const RED = new Int32Array(256), GREEN_R = new Int32Array(256), GREEN_B = new Int32Array(256), BLUE = new Int32Array(256);
for (let i = 0; i < 256; i++) {
  RED[i] = Math.round(1.402 * (i - 128));
  BLUE[i] = Math.round(1.772 * (i - 128));
  GREEN_R[i] = Math.round(-0.714136 * 65536 * (i - 128)) + 32768;
  GREEN_B[i] = Math.round(-0.344136 * 65536 * (i - 128));
}

function toRgba(frame, adobe, jfif) {
  const { width, height, comps } = frame;
  const out = new Uint8ClampedArray(width * height * 4);
  for (const c of comps) c.line = new Uint8ClampedArray(width + 8);
  const [a, b, c, k] = comps.map((x) => x.line);
  const n = comps.length;
  const named = comps.map((x) => String.fromCharCode(x.id)).join("") === "RGB";
  const ycc = n === 4 ? adobe === 2 : jfif || (adobe >= 0 ? adobe !== 0 : !named);
  for (let y = 0, o = 0; y < height; y++) {
    for (const x of comps) upsample(x, frame, y);
    const start = o;
    if (n === 1) for (let x = 0; x < width; x++, o += 4) (out[o] = out[o + 1] = out[o + 2] = a[x]), (out[o + 3] = 255);
    else if (ycc)
      for (let x = 0; x < width; x++, o += 4) {
        const l = a[x], cb = b[x], cr = c[x];
        out[o] = l + RED[cr];
        out[o + 1] = l + ((GREEN_B[cb] + GREEN_R[cr]) >> 16);
        out[o + 2] = l + BLUE[cb];
        out[o + 3] = 255;
      }
    else for (let x = 0; x < width; x++, o += 4) (out[o] = a[x]), (out[o + 1] = b[x]), (out[o + 2] = c[x]), (out[o + 3] = 255);
    if (n === 4) {
      // Ink amounts are stored inverted (255 = no ink), as Adobe does and browsers
      // assume; the YCbCr of a YCCK file holds them the right way round.
      const flip = ycc ? 255 : 0;
      for (let x = 0, i = start; x < width; x++, i += 4) {
        out[i] = ((out[i] ^ flip) * k[x]) / 255;
        out[i + 1] = ((out[i + 1] ^ flip) * k[x]) / 255;
        out[i + 2] = ((out[i + 2] ^ flip) * k[x]) / 255;
      }
    }
  }
  return { width, height, data: out };
}

/** Decode a JPEG to 8-bit RGBA. A file cut short gives what is there, and grey for the rest. */
export function decodeJpeg(bytes, { maxPixels } = {}) {
  if (!(bytes?.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)) throw damaged("This isn't a JPEG file.");
  const quant = [];
  const dc = [];
  const ac = [];
  let frame = null;
  let buf = null;
  let restart = 0;
  let adobe = -1;
  let jfif = false;
  let blocks = 0;
  let scans = 0;

  const segment = (m, d) => {
    if (m === 0xdb) {
      for (let p = 0; p < d.length; ) {
        const wide = d[p] >> 4 ? 2 : 1;
        const id = d[p++] & 15;
        if (id > 3 || p + 64 * wide > d.length) throw damaged();
        const t = (quant[id] = new Int32Array(64)); // a new one: earlier scans keep theirs
        for (let k = 0; k < 64; k++, p += wide) t[ZIGZAG[k]] = wide === 2 ? (d[p] << 8) | d[p + 1] : d[p];
      }
    } else if (m === 0xc4) {
      for (let p = 0; p < d.length; ) {
        const id = d[p] & 15;
        const counts = d.subarray(p + 1, p + 17);
        const n = counts.reduce((a, v) => a + v, 0);
        if (id > 3 || d[p] >> 4 > 1 || n > 256 || p + 17 + n > d.length) throw damaged();
        (d[p] >> 4 ? ac : dc)[id] = huffmanTable(counts, d.slice(p + 17, p + 17 + n));
        p += 17 + n;
      }
    } else if (m === 0xdd && d.length >= 2) restart = (d[0] << 8) | d[1];
    else if (m === 0xe0 && d[0] === 0x4a && d[1] === 0x46 && d[2] === 0x49 && d[3] === 0x46) jfif = true;
    else if (m === 0xee && d.length >= 12 && String.fromCharCode(...d.subarray(0, 5)) === "Adobe") adobe = d[11];
    else if (m >= 0xc0 && m <= 0xcf && m !== 0xc8 && m !== 0xcc) {
      if (frame) throw damaged();
      frame = readFrame(d, m, maxPixels);
    }
  };

  const scan = (d, pos) => {
    const n = d[0];
    if (!frame || !n || n > 4 || d.length < 4 + 2 * n) throw damaged();
    const [ss, se, ah, al] = [d[1 + 2 * n], d[2 + 2 * n], d[3 + 2 * n] >> 4, d[3 + 2 * n] & 15];
    const { progressive } = frame;
    if (progressive && (ss > se || se > 63 || (!ss && se) || (ss && n > 1) || al > 13)) throw damaged();
    const comps = [];
    for (let i = 0; i < n; i++) {
      const c = frame.comps.find((x) => x.id === d[1 + 2 * i] && !comps.includes(x));
      if (!c) throw damaged();
      c.dc = dc[d[2 + 2 * i] >> 4];
      c.ac = ac[d[2 + 2 * i] & 15];
      c.q ??= quant[c.tq];
      const needDc = !progressive || (!ss && !ah);
      const needAc = !progressive || ss;
      if (!c.q || (needDc && !c.dc) || (needAc && !c.ac)) throw damaged("The JPEG file is missing the tables needed to read it.");
      comps.push(c);
    }
    allocate(frame);
    buf ??= new Uint8Array(bytes.length - pos + PAD);
    const r = readScan(bytes, pos, buf, frame, comps, { ss: progressive ? ss : 0, se, ah, al, restart });
    blocks += r.blocks;
    return r.pos;
  };

  try {
    // 500 scans is far more than any real file has, but stops a small file that would take hours.
    for (let p = 2; p + 1 < bytes.length && scans < 500; ) {
      if (bytes[p] !== 0xff || bytes[p + 1] === 0xff) { p++; continue; } // junk or fill bytes between segments
      const m = bytes[p + 1];
      p += 2;
      if (m === 0xd9) break;
      if (m < 0xc0 || isRestart(m) || m === 0xd8) continue;
      const len = (bytes[p] << 8) | bytes[p + 1];
      if (!(len >= 2) || p + len > bytes.length) throw damaged();
      const d = bytes.subarray(p + 2, p + len);
      p += len;
      if (m === 0xda) (p = scan(d, p)), scans++;
      else segment(m, d);
    }
  } catch (e) {
    if (!blocks || e?.code !== "BAD_INPUT") throw e; // damage after some of the picture: show that part
  }
  if (!blocks) throw damaged(frame ? "The JPEG file is cut off before the picture starts." : undefined);
  buf = null;
  if (frame.progressive) frame.comps.forEach(finishProgressive);
  return toRgba(frame, adobe, jfif);
}

// ── encode ──

// The example quant tables of the JPEG standard (quality 50), row by row
const LUMA = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];
const CHROMA = [
  17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
];

/** A quant table for a quality, scaled as libjpeg does. */
function quantTable(base, quality) {
  const s = quality < 50 ? Math.floor(5000 / quality) : 200 - 2 * quality;
  return base.map((v) => Math.max(1, Math.min(255, Math.floor((v * s + 50) / 100))));
}

const AAN = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => (i ? Math.cos((i * Math.PI) / 16) * Math.SQRT2 : 1));

/** What to multiply fdct()'s output by to get quantised coefficients. */
const divisors = (q) => Float64Array.from(q, (v, i) => 1 / (v * 8 * AAN[i >> 3] * AAN[i & 7]));

/** The 8 × 8 forward DCT of src at p, scaled (AAN: the scale factors are in the divisors). */
function fdct(src, p, stride, w) {
  for (let i = 0; i < 64; i += 8, p += stride) {
    const a = src[p], b = src[p + 1], c = src[p + 2], d = src[p + 3], e = src[p + 4], f = src[p + 5], g = src[p + 6], h = src[p + 7];
    butterfly(w, i, 1, a + h, b + g, c + f, d + e, d - e, c - f, b - g, a - h);
  }
  for (let i = 0; i < 8; i++) {
    const a = w[i], b = w[i + 8], c = w[i + 16], d = w[i + 24], e = w[i + 32], f = w[i + 40], g = w[i + 48], h = w[i + 56];
    butterfly(w, i, 8, a + h, b + g, c + f, d + e, d - e, c - f, b - g, a - h);
  }
}

function butterfly(w, o, n, t0, t1, t2, t3, t4, t5, t6, t7) {
  const a = t0 + t3, d = t0 - t3, b = t1 + t2, c = t1 - t2;
  const z1 = (c + d) * 0.707106781186548;
  w[o] = a + b;
  w[o + 4 * n] = a - b;
  w[o + 2 * n] = d + z1;
  w[o + 6 * n] = d - z1;
  const u = t4 + t5, v = t5 + t6, x = t6 + t7;
  const z5 = (u - x) * 0.38268343236509;
  const z2 = 0.541196100146197 * u + z5;
  const z4 = 1.30656296487638 * x + z5;
  const z3 = v * 0.707106781186548;
  const z11 = t7 + z3, z13 = t7 - z3;
  w[o + 5 * n] = z13 + z2;
  w[o + 3 * n] = z13 - z2;
  w[o + n] = z11 + z4;
  w[o + 7 * n] = z11 - z4;
}

/** The best Huffman code for these symbol counts, at most 16 bits long (JPEG standard, K.2). */
function bestCode(counts) {
  const freq = Float64Array.from(counts);
  freq[256] = 1; // a dummy, so that no real code is all ones
  const size = new Uint8Array(257);
  const next = new Int16Array(257).fill(-1); // chains of symbols that share a branch
  for (;;) {
    let a = -1; // rarest; of equals the later one
    let b = -1; // second rarest
    for (let i = 0; i < 257; i++) {
      if (!freq[i]) continue;
      if (a < 0 || freq[i] <= freq[a]) (b = a), (a = i);
      else if (b < 0 || freq[i] <= freq[b]) b = i;
    }
    if (b < 0) break;
    freq[b] += freq[a];
    freq[a] = 0;
    let i = b;
    for (size[i]++; next[i] >= 0; size[i]++) i = next[i];
    next[i] = a;
    for (i = a; i >= 0; i = next[i]) size[i]++;
  }
  const lengths = new Int32Array(258);
  for (const n of size) if (n) lengths[n]++;
  for (let i = 257; i > 16; i--)
    while (lengths[i]) {
      // move a pair up: one takes its parent's place, the other splits a shorter code
      let j = i - 2;
      while (!lengths[j]) j--;
      lengths[i] -= 2;
      lengths[i - 1]++;
      lengths[j + 1] += 2;
      lengths[j]--;
    }
  let last = 16;
  while (!lengths[last]) last--;
  lengths[last]--; // the dummy
  const symbols = [];
  for (let n = 1; n < 257; n++) for (let i = 0; i < 256; i++) if (size[i] === n) symbols.push(i);
  // symbol → code and its length
  const code = new Uint16Array(256);
  const len = new Uint8Array(256);
  for (let n = 1, c = 0, k = 0; n <= 16; n++, c <<= 1) for (let i = 0; i < lengths[n]; i++) (code[symbols[k]] = c++), (len[symbols[k++]] = n);
  return { counts: lengths.subarray(1, 17), symbols, code, len };
}

/** Symbols and their extra bits, collected first so the codes can be fitted to the image. */
class Tokens {
  list = new Uint32Array(1 << 16);
  n = 0;
  counts = [0, 1, 2, 3].map(() => new Uint32Array(257)); // DC and AC of luma, DC and AC of chroma
  coefs = new Int32Array(64);

  /** Quantise a transformed block and add its tokens. Returns its DC value. */
  block(w, div, table, pred) {
    if (this.n + 72 > this.list.length) {
      const bigger = new Uint32Array(this.list.length * 2);
      bigger.set(this.list);
      this.list = bigger;
    }
    const { list, coefs } = this;
    const count = this.counts[table + 1];
    let n = this.n;
    let last = 0;
    for (let k = 0; k < 64; k++) {
      const i = ZIGZAG[k];
      if ((coefs[k] = ((w[i] * div[i] + 16384.5) | 0) - 16384)) last = k; // rounds to nearest
    }
    const diff = coefs[0] - pred;
    let s = 32 - Math.clz32(diff < 0 ? -diff : diff);
    this.counts[table][s]++;
    // token: table, symbol, extra bits (negative values are stored minus one)
    list[n++] = (table << 24) | (s << 16) | ((diff < 0 ? diff - 1 : diff) & ((1 << s) - 1));
    const tag = (table + 1) << 24;
    let run = 0;
    for (let k = 1; k <= last; k++) {
      const v = coefs[k];
      if (!v) {
        run++;
        continue;
      }
      for (; run > 15; run -= 16) (list[n++] = tag | 0xf00000), count[0xf0]++;
      s = 32 - Math.clz32(v < 0 ? -v : v);
      const symbol = (run << 4) | s;
      count[symbol]++;
      list[n++] = tag | (symbol << 16) | ((v < 0 ? v - 1 : v) & ((1 << s) - 1));
      run = 0;
    }
    if (last < 63) (list[n++] = tag), count[0]++; // end of block
    this.n = n;
    return coefs[0];
  }

  /** Write everything after `head`, then the end marker. */
  write(head, codes) {
    let bits = 0;
    codes.forEach((c, t) => c.len.forEach((n, sym) => (bits += this.counts[t][sym] * (n + (sym & 15)))));
    const out = new Uint8Array(head.length + Math.ceil(bits / 8) * 2 + 4); // at worst every byte needs a stuffed zero
    out.set(head);
    let p = head.length;
    let acc = 0;
    let have = 0;
    for (let i = 0; i < this.n; i++) {
      const t = this.list[i];
      const c = codes[t >>> 24];
      const symbol = (t >>> 16) & 255;
      acc = (acc << c.len[symbol]) | c.code[symbol];
      have += c.len[symbol];
      for (; have >= 8; have -= 8) {
        out[p] = acc >>> (have - 8);
        if (out[p++] === 0xff) out[p++] = 0;
      }
      const s = symbol & 15;
      acc = (acc << s) | (t & 0xffff);
      have += s;
      for (; have >= 8; have -= 8) {
        out[p] = acc >>> (have - 8);
        if (out[p++] === 0xff) out[p++] = 0;
      }
    }
    if (have) out[p++] = (acc << (8 - have)) | (0xff >> have); // padded with ones
    if (out[p - 1] === 0xff) out[p++] = 0;
    out[p++] = 0xff;
    out[p++] = 0xd9;
    return out.slice(0, p);
  }
}

function isGrey({ data }) {
  for (let i = 0; i < data.length; i += 4) if (data[i] !== data[i + 1] || data[i] !== data[i + 2]) return false;
  return true;
}

/**
 * Encode as a baseline JPEG. Colour is stored at half size below quality 90, as
 * most software does; grey images get one channel. Transparency is ignored.
 */
export function encodeJpeg(img, quality = 90) {
  const { width, height, data } = img;
  quality = Math.max(1, Math.min(100, Math.round(quality) || 90));
  const grey = isGrey(img);
  const hs = grey || quality >= 90 ? 1 : 2; // luma blocks per chroma block, across and down
  const vs = hs;
  const tables = [quantTable(LUMA, quality), ...(grey ? [] : [quantTable(CHROMA, quality)])];
  const [divY, divC] = tables.map(divisors);

  // One row of MCUs at a time, padded to whole blocks by repeating the last pixel
  const [mw, mh] = [8 * hs, 8 * vs];
  const mcus = Math.ceil(width / mw);
  const stride = mcus * mw;
  const strip = () => new Float32Array(stride * mh);
  const Y = strip();
  const [Cb, Cr] = grey ? [] : [strip(), strip()];
  const small = mcus * 8;
  const halve = hs * vs > 1;
  const [cbs, crs] = halve ? [new Float32Array(small * 8), new Float32Array(small * 8)] : [Cb, Cr];
  const tokens = new Tokens();
  const w = new Float64Array(64);
  let predY = 0, predB = 0, predR = 0;

  const shrink = (src, dst) => {
    const k = 1 / (hs * vs);
    for (let y = 0, o = 0; y < 8; y++)
      for (let x = 0; x < small; x++) {
        let sum = 0;
        for (let v = 0; v < vs; v++) for (let h = 0, i = (y * vs + v) * stride + x * hs; h < hs; h++) sum += src[i + h];
        dst[o++] = sum * k;
      }
  };

  for (let top = 0; top < height; top += mh) {
    for (let y = 0; y < mh; y++) {
      const o = y * stride;
      if (top + y >= height) {
        for (const s of grey ? [Y] : [Y, Cb, Cr]) s.copyWithin(o, o - stride, o);
        continue;
      }
      let i = (top + y) * width * 4;
      if (grey) for (let x = 0; x < width; x++, i += 4) Y[o + x] = data[i] - 128;
      else
        for (let x = 0; x < width; x++, i += 4) {
          const r = data[i], g = data[i + 1], b = data[i + 2];
          Y[o + x] = 0.299 * r + 0.587 * g + 0.114 * b - 128;
          Cb[o + x] = -0.168735892 * r - 0.331264108 * g + 0.5 * b;
          Cr[o + x] = 0.5 * r - 0.418687589 * g - 0.081312411 * b;
        }
      for (const s of grey ? [Y] : [Y, Cb, Cr]) s.fill(s[o + width - 1], o + width, o + stride);
    }
    if (halve) shrink(Cb, cbs), shrink(Cr, crs);
    for (let m = 0; m < mcus; m++) {
      for (let v = 0; v < vs; v++)
        for (let h = 0; h < hs; h++) {
          fdct(Y, v * 8 * stride + m * mw + h * 8, stride, w);
          predY = tokens.block(w, divY, 0, predY);
        }
      if (grey) continue;
      fdct(cbs, m * 8, small, w);
      predB = tokens.block(w, divC, 2, predB);
      fdct(crs, m * 8, small, w);
      predR = tokens.block(w, divC, 2, predR);
    }
  }

  const codes = tokens.counts.slice(0, grey ? 2 : 4).map(bestCode);
  const segment = (marker, body) => [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255, ...body];
  const head = [
    0xff, 0xd8,
    ...segment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]), // JFIF 1.1, square pixels
    ...segment(0xdb, tables.flatMap((t, i) => [i, ...t.map((_, k) => t[ZIGZAG[k]])])),
    ...segment(0xc0, [8, height >> 8, height & 255, width >> 8, width & 255, ...(grey ? [1, 1, 0x11, 0] : [3, 1, (hs << 4) | vs, 0, 2, 0x11, 1, 3, 0x11, 1])]),
    ...segment(0xc4, codes.flatMap((c, i) => [((i & 1) << 4) | (i >> 1), ...c.counts, ...c.symbols])),
    ...segment(0xda, grey ? [1, 1, 0, 0, 63, 0] : [3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0]),
  ];
  return tokens.write(head, codes);
}
