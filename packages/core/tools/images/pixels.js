// Pure pixel operations on RGBA images: { width, height, data: Uint8ClampedArray }.
// No DOM and no Node-only APIs, so the same code runs in the browser, in Node and
// in workers. Every function returns a new image and leaves its input alone.

import { fail } from "../../errors.js";

export const MAX_SIDE = 30000;

/** A new image filled with one RGBA colour. */
export function createImage(width, height, fill = [0, 0, 0, 0]) {
  checkSize(width, height);
  const data = new Uint8ClampedArray(width * height * 4);
  if (fill.some((v) => v)) for (let i = 0; i < data.length; i += 4) data.set(fill, i);
  return { width, height, data };
}

function checkSize(w, h) {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1)
    throw fail("BAD_PARAM", `The size must be whole numbers of at least 1 (got ${w} × ${h}).`);
  if (w > MAX_SIDE || h > MAX_SIDE) throw fail("TOO_LARGE", `Images can be at most ${MAX_SIDE} pixels on a side.`);
}

/** The part of the image inside a rectangle, clamped to the image. */
export function crop(img, x, y, w, h) {
  const x0 = Math.max(0, Math.round(x));
  const y0 = Math.max(0, Math.round(y));
  const x1 = Math.min(img.width, Math.round(x + w));
  const y1 = Math.min(img.height, Math.round(y + h));
  if (x1 <= x0 || y1 <= y0)
    throw fail("BAD_PARAM", "The crop area is outside the image.", `The image is ${img.width} × ${img.height} pixels.`);
  const out = createImage(x1 - x0, y1 - y0);
  const row = (x1 - x0) * 4;
  for (let yy = y0; yy < y1; yy++) {
    const from = (yy * img.width + x0) * 4;
    out.data.set(img.data.subarray(from, from + row), (yy - y0) * row);
  }
  return out;
}

/** Rotate clockwise by 0, 90, 180 or 270 degrees. */
export function rotate(img, angle) {
  angle = ((Number(angle) % 360) + 360) % 360;
  if (![0, 90, 180, 270].includes(angle)) throw fail("BAD_PARAM", "Rotate by 90, 180 or 270 degrees.");
  const { width: w, height: h } = img;
  const src = new Uint32Array(img.data.buffer, img.data.byteOffset, w * h);
  const ow = angle % 180 ? h : w;
  const oh = angle % 180 ? w : h;
  const out = createImage(ow, oh);
  const dst = new Uint32Array(out.data.buffer);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let i;
      if (angle === 0) i = y * w + x;
      else if (angle === 90) i = x * ow + (h - 1 - y);
      else if (angle === 180) i = (h - 1 - y) * w + (w - 1 - x);
      else i = (w - 1 - x) * ow + y;
      dst[i] = src[y * w + x];
    }
  }
  return out;
}

/** Mirror left–right ("horizontal") or top–bottom ("vertical"). */
export function flip(img, axis) {
  if (axis !== "horizontal" && axis !== "vertical") throw fail("BAD_PARAM", 'Flip "horizontal" or "vertical".');
  const { width: w, height: h } = img;
  const src = new Uint32Array(img.data.buffer, img.data.byteOffset, w * h);
  const out = createImage(w, h);
  const dst = new Uint32Array(out.data.buffer);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      dst[y * w + x] = axis === "horizontal" ? src[y * w + (w - 1 - x)] : src[(h - 1 - y) * w + x];
  return out;
}

/**
 * Weights for one axis: for each output index, the source indices and weights.
 * Shrinking averages the span each output pixel covers; enlarging is bilinear.
 */
function axisWeights(srcN, dstN) {
  const idx = [];
  const wts = [];
  const scale = srcN / dstN;
  for (let o = 0; o < dstN; o++) {
    const I = [];
    const W = [];
    if (scale > 1) {
      const a = o * scale;
      const b = a + scale;
      for (let s = Math.floor(a); s < Math.ceil(b) && s < srcN; s++) {
        const wgt = Math.min(b, s + 1) - Math.max(a, s);
        if (wgt > 1e-9) I.push(s), W.push(wgt / scale);
      }
    } else {
      const c = Math.min(Math.max((o + 0.5) * scale - 0.5, 0), srcN - 1);
      const s0 = Math.floor(c);
      const s1 = Math.min(s0 + 1, srcN - 1);
      const f = c - s0;
      I.push(s0), W.push(1 - f);
      if (f > 1e-9 && s1 !== s0) I.push(s1), W.push(f);
    }
    idx.push(I);
    wts.push(W);
  }
  return { idx, wts };
}

/** Resize to w × h: area averaging when shrinking, bilinear when enlarging. */
export function resize(img, w, h) {
  w = Math.round(w);
  h = Math.round(h);
  checkSize(w, h);
  if (w === img.width && h === img.height) return { width: w, height: h, data: img.data.slice() };
  const { width: sw, height: sh, data: s } = img;
  // premultiplied float copy
  const pre = new Float32Array(sw * sh * 4);
  for (let i = 0; i < s.length; i += 4) {
    const a = s[i + 3] / 255;
    pre[i] = s[i] * a;
    pre[i + 1] = s[i + 1] * a;
    pre[i + 2] = s[i + 2] * a;
    pre[i + 3] = s[i + 3];
  }
  // pass 1: horizontal (sw → w), keeps sh rows
  const hx = axisWeights(sw, w);
  const mid = new Float32Array(w * sh * 4);
  for (let y = 0; y < sh; y++) {
    const row = y * sw * 4;
    for (let x = 0; x < w; x++) {
      const I = hx.idx[x];
      const W = hx.wts[x];
      let r = 0, g = 0, b = 0, a = 0;
      for (let k = 0; k < I.length; k++) {
        const p = row + I[k] * 4;
        const wt = W[k];
        r += pre[p] * wt; g += pre[p + 1] * wt; b += pre[p + 2] * wt; a += pre[p + 3] * wt;
      }
      const o = (y * w + x) * 4;
      mid[o] = r; mid[o + 1] = g; mid[o + 2] = b; mid[o + 3] = a;
    }
  }
  // pass 2: vertical (sh → h), then un-premultiply
  const vy = axisWeights(sh, h);
  const out = createImage(w, h);
  const d = out.data;
  for (let y = 0; y < h; y++) {
    const I = vy.idx[y];
    const W = vy.wts[y];
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let k = 0; k < I.length; k++) {
        const p = (I[k] * w + x) * 4;
        const wt = W[k];
        r += mid[p] * wt; g += mid[p + 1] * wt; b += mid[p + 2] * wt; a += mid[p + 3] * wt;
      }
      const o = (y * w + x) * 4;
      if (a > 0.0001) {
        const k = 255 / a;
        d[o] = r * k; d[o + 1] = g * k; d[o + 2] = b * k;
      }
      d[o + 3] = a;
    }
  }
  return out;
}

/**
 * The size to resize to. width/height 0 = auto (keeps the aspect ratio).
 * fit: "contain" (inside the box), "cover" (fills the box), "stretch" (exactly the box).
 * Without `enlarge`, never larger than the source.
 */
export function fitSize(srcW, srcH, { width = 0, height = 0, fit = "contain", enlarge = false } = {}) {
  if (!width && !height) return { width: srcW, height: srcH };
  const cap = (s) => (enlarge ? s : Math.min(s, 1));
  const done = (w, h) => ({ width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(h)) });
  if (!width || !height) {
    const s = cap(width ? width / srcW : height / srcH);
    return done(srcW * s, srcH * s);
  }
  if (fit === "stretch") {
    if (enlarge) return done(width, height);
    return done(Math.min(width, srcW), Math.min(height, srcH));
  }
  const sx = width / srcW;
  const sy = height / srcH;
  const s = cap(fit === "cover" ? Math.max(sx, sy) : Math.min(sx, sy));
  return done(srcW * s, srcH * s);
}

/** Resize to cover width × height, then crop the middle to exactly that size. */
export function coverCrop(img, width, height) {
  const s = Math.max(width / img.width, height / img.height);
  const w = Math.max(width, Math.round(img.width * s));
  const h = Math.max(height, Math.round(img.height * s));
  const big = resize(img, w, h);
  return crop(big, Math.floor((w - width) / 2), Math.floor((h - height) / 2), width, height);
}

/** Put the image on an opaque background colour [r, g, b]. */
export function flatten(img, [br, bg, bb] = [255, 255, 255]) {
  const out = createImage(img.width, img.height);
  const s = img.data;
  const d = out.data;
  for (let i = 0; i < s.length; i += 4) {
    const a = s[i + 3] / 255;
    d[i] = s[i] * a + br * (1 - a);
    d[i + 1] = s[i + 1] * a + bg * (1 - a);
    d[i + 2] = s[i + 2] * a + bb * (1 - a);
    d[i + 3] = 255;
  }
  return out;
}

/** Does any pixel have transparency? */
export function hasAlpha(img) {
  const d = img.data;
  for (let i = 3; i < d.length; i += 4) if (d[i] < 255) return true;
  return false;
}

/**
 * Compare two images pixel by pixel. A pixel has changed when one of its RGBA
 * channels differs by more than `threshold` (0–1). Images of different sizes are
 * compared over the larger area; pixels only one of them has count as changed.
 * Returns counts, the changed area's bounds, a 0/1 mask, and an overlay image
 * (image a faded to grey, changed pixels in red).
 */
export function diff(a, b, { threshold = 0.1 } = {}) {
  const width = Math.max(a.width, b.width);
  const height = Math.max(a.height, b.height);
  const limit = Math.max(0, Math.min(1, threshold)) * 255;
  const mask = new Uint8Array(width * height);
  const overlay = createImage(width, height);
  const o = overlay.data;
  let changed = 0;
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inA = x < a.width && y < a.height;
      const inB = x < b.width && y < b.height;
      const pa = (y * a.width + x) * 4;
      const pb = (y * b.width + x) * 4;
      let hit = !inA || !inB;
      if (!hit) {
        for (let c = 0; c < 4; c++) {
          if (Math.abs(a.data[pa + c] - b.data[pb + c]) > limit) {
            hit = true;
            break;
          }
        }
      }
      const i = y * width + x;
      const q = i * 4;
      if (hit) {
        mask[i] = 1;
        changed++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        o[q] = 230; o[q + 1] = 40; o[q + 2] = 60;
      } else {
        const al = a.data[pa + 3] / 255;
        const lum = 0.299 * a.data[pa] + 0.587 * a.data[pa + 1] + 0.114 * a.data[pa + 2];
        const grey = 255 - 0.3 * al * (255 - lum);
        o[q] = o[q + 1] = o[q + 2] = grey;
      }
      o[q + 3] = 255;
    }
  }
  const total = width * height;
  return {
    width,
    height,
    changed,
    total,
    ratio: total ? changed / total : 0,
    bounds: changed ? { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 } : null,
    mask,
    overlay,
  };
}
