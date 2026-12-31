// Image file facts and metadata, straight from the bytes (no decoding):
// format and size, EXIF (camera, dates, GPS…), XMP, colour profile and text notes.
// stripMetadata() removes them without re-encoding, so quality is untouched.
// Pure: works on Uint8Array in any runtime.

import { fail } from "../../errors.js";
import { pngChunks, isPng } from "./png.js";

const ascii = (b, s, n) => String.fromCharCode(...b.subarray(s, s + n));

export const MIME = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", bmp: "image/bmp", avif: "image/avif", svg: "image/svg+xml" };
export const EXT = { png: "png", jpeg: "jpg", webp: "webp", gif: "gif", bmp: "bmp", avif: "avif", svg: "svg" };

/** "png" | "jpeg" | "webp" | "gif" | "bmp" | "avif" | "svg" | null */
export function imageFormat(b) {
  if (!b || b.length < 4) return null;
  if (isPng(b)) return "png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b.length >= 12 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") return "webp";
  if (ascii(b, 0, 4) === "GIF8") return "gif";
  if (b[0] === 0x42 && b[1] === 0x4d) return "bmp";
  if (b.length >= 12 && ascii(b, 4, 4) === "ftyp" && /avi[fs]/.test(ascii(b, 8, 4))) return "avif";
  const head = new TextDecoder().decode(b.subarray(0, 512)).trimStart();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(head)) return "svg";
  return null;
}

// ── EXIF (TIFF) ──

const TAGS = {
  0x010f: "Make", 0x0110: "Model", 0x0112: "Orientation", 0x011a: "XResolution", 0x011b: "YResolution",
  0x0128: "ResolutionUnit", 0x0131: "Software", 0x0132: "DateTime", 0x013b: "Artist", 0x8298: "Copyright",
  0x010e: "ImageDescription", 0x0100: "ImageWidth", 0x0101: "ImageHeight",
  0x829a: "ExposureTime", 0x829d: "FNumber", 0x8822: "ExposureProgram", 0x8827: "ISO", 0x9003: "DateTimeOriginal",
  0x9004: "DateTimeDigitized", 0x9010: "OffsetTime", 0x9011: "OffsetTimeOriginal", 0x9201: "ShutterSpeedValue",
  0x9202: "ApertureValue", 0x9204: "ExposureBiasValue", 0x9207: "MeteringMode", 0x9209: "Flash", 0x920a: "FocalLength",
  0x9286: "UserComment", 0xa002: "PixelXDimension", 0xa003: "PixelYDimension", 0xa405: "FocalLengthIn35mmFilm",
  0xa420: "ImageUniqueID", 0xa430: "CameraOwnerName", 0xa431: "BodySerialNumber", 0xa432: "LensSpecification",
  0xa433: "LensMake", 0xa434: "LensModel", 0xa435: "LensSerialNumber", 0xa401: "CustomRendered", 0xa402: "ExposureMode",
  0xa403: "WhiteBalance", 0xa406: "SceneCaptureType", 0xa001: "ColorSpace",
};
const GPS_TAGS = {
  0x0000: "GPSVersionID", 0x0001: "GPSLatitudeRef", 0x0002: "GPSLatitude", 0x0003: "GPSLongitudeRef", 0x0004: "GPSLongitude",
  0x0005: "GPSAltitudeRef", 0x0006: "GPSAltitude", 0x0007: "GPSTimeStamp", 0x000c: "GPSSpeedRef", 0x000d: "GPSSpeed",
  0x0010: "GPSImgDirectionRef", 0x0011: "GPSImgDirection", 0x001d: "GPSDateStamp",
};
const SIZES = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };

/** Parse a TIFF/EXIF block (starting at "II*\0" or "MM\0*") → { ifd0, exif, gps } of name → value. */
export function parseExif(b) {
  if (b.length < 8) return null;
  const le = b[0] === 0x49 && b[1] === 0x49;
  if (!le && !(b[0] === 0x4d && b[1] === 0x4d)) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const u16 = (p) => v.getUint16(p, le);
  const u32 = (p) => v.getUint32(p, le);
  const out = { ifd0: {}, exif: {}, gps: {} };

  function value(type, count, p) {
    const size = SIZES[type] ?? 1;
    const at = size * count <= 4 ? p : u32(p);
    if (at + size * count > b.length) return undefined;
    if (type === 2) return ascii(b, at, count).replace(/\0+$/, "").trim();
    if (type === 7) {
      const bytes = b.subarray(at, at + count);
      // UserComment: 8-byte charset code, then text
      const txt = count > 8 && /^(ASCII|UNICODE)/.test(ascii(bytes, 0, 7)) ? ascii(bytes, 8, count - 8) : null;
      return txt ? txt.replace(/\0+$/, "").trim() : count <= 8 ? [...bytes] : `(${count} bytes)`;
    }
    const one = (q) => {
      switch (type) {
        case 1: case 6: return type === 6 ? v.getInt8(q) : b[q];
        case 3: return u16(q);
        case 8: return v.getInt16(q, le);
        case 4: return u32(q);
        case 9: return v.getInt32(q, le);
        case 5: { const d = u32(q + 4); return d ? u32(q) / d : 0; }
        case 10: { const d = v.getInt32(q + 4, le); return d ? v.getInt32(q, le) / d : 0; }
        case 11: return v.getFloat32(q, le);
        case 12: return v.getFloat64(q, le);
        default: return undefined;
      }
    };
    if (count === 1) return one(at);
    const list = [];
    for (let i = 0; i < Math.min(count, 64); i++) list.push(one(at + i * size));
    return list;
  }

  function readIfd(off, names, into, seen = new Set()) {
    if (!off || off + 2 > b.length || seen.has(off)) return 0;
    seen.add(off);
    const n = u16(off);
    for (let i = 0; i < n; i++) {
      const e = off + 2 + i * 12;
      if (e + 12 > b.length) break;
      const tag = u16(e);
      const type = u16(e + 2);
      const count = u32(e + 4);
      if (tag === 0x8769 && names === TAGS) readIfd(u32(e + 8), TAGS, out.exif, seen);
      else if (tag === 0x8825 && names === TAGS) readIfd(u32(e + 8), GPS_TAGS, out.gps, seen);
      else if (names[tag]) {
        try {
          const val = value(type, count, e + 8);
          if (val !== undefined && val !== "") into[names[tag]] = val;
        } catch {
          /* skip a damaged entry */
        }
      }
    }
    return off + 2 + n * 12 + 4 <= b.length ? u32(off + 2 + n * 12) : 0;
  }
  readIfd(u32(4), TAGS, out.ifd0);
  return out;
}

function gpsDecimal(gps) {
  const dms = (a) => (Array.isArray(a) ? a[0] + (a[1] ?? 0) / 60 + (a[2] ?? 0) / 3600 : a);
  if (gps.GPSLatitude === undefined || gps.GPSLongitude === undefined) return null;
  let lat = dms(gps.GPSLatitude);
  let lon = dms(gps.GPSLongitude);
  if (/S/i.test(gps.GPSLatitudeRef ?? "")) lat = -lat;
  if (/W/i.test(gps.GPSLongitudeRef ?? "")) lon = -lon;
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || (lat === 0 && lon === 0)) return null;
  const out = { latitude: +lat.toFixed(6), longitude: +lon.toFixed(6) };
  if (typeof gps.GPSAltitude === "number") out.altitude = +(gps.GPSAltitudeRef === 1 ? -gps.GPSAltitude : gps.GPSAltitude).toFixed(1);
  return out;
}

// ── per-format block finders ──

/** JPEG segments before the image data: [{ marker, start, end, data }]. */
function jpegSegments(b) {
  const segs = [];
  let p = 2;
  while (p + 4 <= b.length) {
    if (b[p] !== 0xff) break;
    const marker = b[p + 1];
    if (marker === 0xff) { p++; continue; } // fill byte
    if (marker === 0xd9 || marker === 0xda) { segs.push({ marker, start: p, end: b.length, data: null }); break; }
    if (marker >= 0xd0 && marker <= 0xd7) { p += 2; continue; }
    const len = (b[p + 2] << 8) | b[p + 3];
    if (len < 2 || p + 2 + len > b.length) throw fail("BAD_INPUT", "The JPEG file is cut off or damaged.");
    segs.push({ marker, start: p, end: p + 2 + len, data: b.subarray(p + 4, p + 2 + len) });
    p += 2 + len;
  }
  return segs;
}

/** RIFF chunks of a WebP: [{ type, start, end, data }]. */
function webpChunks(b) {
  const out = [];
  let p = 12;
  while (p + 8 <= b.length) {
    const type = ascii(b, p, 4);
    const len = b[p + 4] | (b[p + 5] << 8) | (b[p + 6] << 16) | (b[p + 7] << 24);
    const end = Math.min(b.length, p + 8 + len + (len & 1));
    out.push({ type, start: p, end, data: b.subarray(p + 8, Math.min(b.length, p + 8 + len)) });
    p = end;
  }
  return out;
}

const XMP_JPEG = "http://ns.adobe.com/xap/1.0/\0";

/** Everything we can tell about an image file without decoding its pixels. */
export function readMetadata(b) {
  const format = imageFormat(b);
  if (!format) throw fail("BAD_INPUT", "This doesn't look like an image file.", "Supported: PNG, JPEG, WebP, GIF, BMP, AVIF and SVG.");
  const info = { format, mime: MIME[format], bytes: b.length, width: null, height: null, exif: null, xmp: null, iccProfile: false, text: {}, blocks: [] };
  let tiff = null;
  const block = (name, size) => info.blocks.push({ name, bytes: size });

  if (format === "jpeg") {
    for (const s of jpegSegments(b)) {
      const m = s.marker;
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m) && s.data?.length >= 5) {
        info.height = (s.data[1] << 8) | s.data[2];
        info.width = (s.data[3] << 8) | s.data[4];
      } else if (m === 0xe1 && ascii(s.data, 0, 6) === "Exif\0\0") (tiff ??= s.data.subarray(6)), block("EXIF", s.data.length);
      else if (m === 0xe1 && ascii(s.data, 0, XMP_JPEG.length) === XMP_JPEG) (info.xmp = new TextDecoder().decode(s.data.subarray(XMP_JPEG.length))), block("XMP", s.data.length);
      else if (m === 0xe2 && ascii(s.data, 0, 12) === "ICC_PROFILE\0") (info.iccProfile = true), block("Colour profile", s.data.length);
      else if (m === 0xfe) (info.text.Comment = new TextDecoder().decode(s.data)), block("Comment", s.data.length);
      else if (m >= 0xe3 && m <= 0xef) block(`APP${m - 0xe0}${m === 0xed ? " (IPTC/Photoshop)" : ""}`, s.data.length);
    }
  } else if (format === "png") {
    for (const c of pngChunks(b)) {
      if (c.type === "IHDR") {
        const v = new DataView(c.data.buffer, c.data.byteOffset, 8);
        info.width = v.getUint32(0);
        info.height = v.getUint32(4);
      } else if (c.type === "eXIf") (tiff = c.data), block("EXIF", c.data.length);
      else if (c.type === "iCCP") (info.iccProfile = true), block("Colour profile", c.data.length);
      else if (c.type === "tEXt" || c.type === "iTXt" || c.type === "zTXt") {
        const nul = c.data.indexOf(0);
        const key = ascii(c.data, 0, Math.max(0, nul));
        if (key === "XML:com.adobe.xmp") {
          info.xmp = new TextDecoder().decode(c.data.subarray(nul + 5)).replace(/^[^<]*/, "");
          block("XMP", c.data.length);
        } else {
          if (c.type === "tEXt") info.text[key] = new TextDecoder("latin1").decode(c.data.subarray(nul + 1));
          else if (c.type === "iTXt" && c.data[nul + 1] === 0) {
            let q = nul + 3;
            q = c.data.indexOf(0, q) + 1; // language
            q = c.data.indexOf(0, q) + 1; // translated keyword
            info.text[key] = new TextDecoder().decode(c.data.subarray(q));
          } else info.text[key] = "(compressed text)";
          block(`Text: ${key}`, c.data.length);
        }
      } else if (c.type === "tIME") block("Last changed time", c.data.length);
    }
  } else if (format === "webp") {
    for (const c of webpChunks(b)) {
      const d = c.data;
      if (c.type === "VP8X" && d.length >= 10) {
        info.width = 1 + (d[4] | (d[5] << 8) | (d[6] << 16));
        info.height = 1 + (d[7] | (d[8] << 8) | (d[9] << 16));
      } else if (c.type === "VP8 " && d.length >= 10 && info.width === null) {
        info.width = (d[6] | (d[7] << 8)) & 0x3fff;
        info.height = (d[8] | (d[9] << 8)) & 0x3fff;
      } else if (c.type === "VP8L" && d.length >= 5 && info.width === null) {
        const bits = d[1] | (d[2] << 8) | (d[3] << 16) | (d[4] << 24);
        info.width = (bits & 0x3fff) + 1;
        info.height = ((bits >>> 14) & 0x3fff) + 1;
      } else if (c.type === "EXIF") {
        tiff = ascii(d, 0, 6) === "Exif\0\0" ? d.subarray(6) : d;
        block("EXIF", d.length);
      } else if (c.type === "XMP ") (info.xmp = new TextDecoder().decode(d)), block("XMP", d.length);
      else if (c.type === "ICCP") (info.iccProfile = true), block("Colour profile", d.length);
    }
  } else if (format === "gif" && b.length >= 10) {
    info.width = b[6] | (b[7] << 8);
    info.height = b[8] | (b[9] << 8);
  } else if (format === "bmp" && b.length >= 26) {
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    info.width = v.getInt32(18, true);
    info.height = Math.abs(v.getInt32(22, true));
  }

  if (tiff) {
    const e = parseExif(tiff);
    if (e) {
      const all = { ...e.ifd0, ...e.exif };
      const gps = gpsDecimal(e.gps);
      info.exif = { ...all, ...(Object.keys(e.gps).length ? { GPS: e.gps } : {}) };
      info.orientation = all.Orientation ?? 1;
      info.location = gps;
    }
  }
  if (info.xmp && info.xmp.length > 4000) info.xmp = info.xmp.slice(0, 4000) + "…";
  info.privacy = privacyNotes(info);
  return info;
}

/** Plain-language list of what the metadata gives away. */
function privacyNotes(info) {
  const e = info.exif ?? {};
  const notes = [];
  if (info.location) notes.push(`Where it was taken: ${info.location.latitude}, ${info.location.longitude}`);
  else if (e.GPS) notes.push("Some GPS data");
  const when = e.DateTimeOriginal ?? e.DateTime;
  if (when) notes.push(`When it was taken: ${when}`);
  const cam = [e.Make, e.Model].filter(Boolean).join(" ");
  if (cam) notes.push(`Camera or phone: ${cam}`);
  if (e.BodySerialNumber || e.LensSerialNumber) notes.push("The camera's serial number");
  if (e.CameraOwnerName || e.Artist) notes.push(`A name: ${e.CameraOwnerName ?? e.Artist}`);
  if (e.Software) notes.push(`Software: ${e.Software}`);
  if (info.xmp) notes.push("XMP data (editing history, ratings, sometimes names)");
  if (Object.keys(info.text).length) notes.push(`Text notes: ${Object.keys(info.text).join(", ")}`);
  return notes;
}

// ── strip ──

/** A minimal EXIF block holding only the orientation, so a stripped photo still shows the right way up. */
function orientationExif(orientation) {
  const b = new Uint8Array(6 + 8 + 2 + 12 + 4);
  b.set([0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0]);
  return b;
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) out.set(p, o), (o += p.length);
  return out;
}

/**
 * Remove metadata without re-encoding. Keeps what changes how the picture looks:
 * the colour profile (unless keepColorProfile is false) and the orientation.
 * Returns { bytes, removed: [names] }.
 */
export function stripMetadata(b, { keepColorProfile = true } = {}) {
  const format = imageFormat(b);
  const removed = [];
  if (format === "jpeg") {
    const parts = [b.subarray(0, 2)];
    let orientation = 1;
    for (const s of jpegSegments(b)) {
      const m = s.marker;
      const isExif = m === 0xe1 && ascii(s.data, 0, 6) === "Exif\0\0";
      const isIcc = m === 0xe2 && ascii(s.data, 0, 12) === "ICC_PROFILE\0";
      if (isExif) orientation = parseExif(s.data.subarray(6))?.ifd0.Orientation ?? 1;
      const keep = m === 0xe0 || m === 0xee || (isIcc && keepColorProfile) || m < 0xe0 || (m > 0xef && m !== 0xfe);
      if (keep) parts.push(b.subarray(s.start, s.end));
      else removed.push(isExif ? "EXIF" : isIcc ? "Colour profile" : m === 0xfe ? "Comment" : m === 0xe1 ? "XMP" : `APP${m - 0xe0}`);
    }
    if (orientation > 1 && orientation <= 8) {
      const ex = orientationExif(orientation);
      const seg = concat([new Uint8Array([0xff, 0xe1, (ex.length + 2) >> 8, (ex.length + 2) & 255]), ex]);
      // after APP0 if there is one
      const at = parts.length > 1 && parts[1][1] === 0xe0 ? 2 : 1;
      parts.splice(at, 0, seg);
    }
    return { bytes: concat(parts), removed: [...new Set(removed)] };
  }
  if (format === "png") {
    const drop = new Set(["tEXt", "zTXt", "iTXt", "eXIf", "tIME"]);
    if (!keepColorProfile) drop.add("iCCP");
    const parts = [b.subarray(0, 8)];
    for (const c of pngChunks(b)) {
      if (drop.has(c.type)) removed.push(c.type === "eXIf" ? "EXIF" : c.type === "iCCP" ? "Colour profile" : c.type === "tIME" ? "Last changed time" : "Text notes");
      else parts.push(b.subarray(c.start, c.end));
    }
    return { bytes: concat(parts), removed: [...new Set(removed)] };
  }
  if (format === "webp") {
    const chunks = webpChunks(b);
    const drop = new Set(["EXIF", "XMP "]);
    if (!keepColorProfile) drop.add("ICCP");
    const parts = [];
    for (const c of chunks) {
      if (drop.has(c.type)) {
        removed.push(c.type === "EXIF" ? "EXIF" : c.type === "ICCP" ? "Colour profile" : "XMP");
        continue;
      }
      let piece = b.slice(c.start, c.end);
      if (c.type === "VP8X") {
        // clear the flags for what was removed (ICC 0x20, EXIF 0x08, XMP 0x04)
        piece[8] &= ~(0x08 | 0x04 | (keepColorProfile ? 0 : 0x20));
      }
      parts.push(piece);
    }
    const body = concat(parts);
    const out = new Uint8Array(12 + body.length);
    out.set(b.subarray(0, 12));
    out.set(body, 12);
    new DataView(out.buffer).setUint32(4, out.length - 8, true);
    return { bytes: out, removed: [...new Set(removed)] };
  }
  throw fail(
    "UNSUPPORTED",
    `Removing metadata works on JPEG, PNG and WebP, not ${format ? format.toUpperCase() : "this file"}.`,
    "Convert the image instead: converting writes a new file without metadata."
  );
}
