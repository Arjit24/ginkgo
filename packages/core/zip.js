// A small ZIP writer with no dependencies. Files are stored without compression
// (fine for text like dbt models; every unzip tool reads it). Pure: no DOM, no Node APIs.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC-32 of bytes (the checksum ZIP uses). Give the last result as `before` to go on from it. */
export function crc32(bytes, before = 0) {
  let c = before ^ 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// MS-DOS date and time, as stored in ZIP headers.
function dosTime(d) {
  const year = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/** Keep paths relative and tidy: no leading "/", no "..", forward slashes. */
function cleanPath(p) {
  const parts = String(p).replace(/\\/g, "/").split("/").filter((x) => x && x !== "." && x !== "..");
  if (!parts.length) throw new Error(`Bad file name in zip: "${p}"`);
  return parts.join("/");
}

/** The most a zip can hold, in bytes: its sizes are 32-bit numbers here. */
export const ZIP_MAX = 0xffffffff;

/**
 * Build a ZIP archive.
 * @param {{ path: string, data: string | Uint8Array }[]} files
 * @param {{ date?: Date }} [opts]
 * @returns {Uint8Array}
 */
export function zip(files, opts) {
  const parts = zipParts(files, opts);
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) out.set(p, at), (at += p.length);
  return out;
}

/**
 * The same archive as a list of parts, for `new Blob(parts)`. A file's data can then also
 * be a Blob, which the browser can keep out of memory; give its `size` and `crc` with it.
 */
export function zipParts(files, { date = new Date() } = {}) {
  const enc = new TextEncoder();
  const { time, date: day } = dosTime(date);
  const entries = [];
  const seen = new Set();
  let offset = 0;
  for (const f of files) {
    const path = cleanPath(f.path);
    if (seen.has(path)) throw new Error(`Two files called "${path}" in one zip.`);
    seen.add(path);
    const name = enc.encode(path);
    const data = typeof f.data === "string" ? enc.encode(f.data) : f.data;
    const size = f.size ?? data.length;
    entries.push({ name, data, size, crc: f.crc ?? crc32(data), offset });
    offset += 30 + name.length + size;
  }
  if (offset > ZIP_MAX || entries.length > 0xffff) throw new Error("Too much for one zip (over 4 GB or 65,535 files).");

  const centralSize = entries.reduce((n, e) => n + 46 + e.name.length, 0);
  let out;
  let view;
  let p;
  const block = (size) => {
    out = new Uint8Array(size);
    view = new DataView(out.buffer);
    p = 0;
    return out;
  };
  const u16 = (v) => { view.setUint16(p, v, true); p += 2; };
  const u32 = (v) => { view.setUint32(p, v, true); p += 4; };
  const bytes = (b) => { out.set(b, p); p += b.length; };
  const FLAGS = 0x0800; // file names are UTF-8

  const parts = [];
  for (const e of entries) {
    parts.push(block(30 + e.name.length), e.data);
    u32(0x04034b50); u16(20); u16(FLAGS); u16(0); u16(time); u16(day);
    u32(e.crc); u32(e.size); u32(e.size); u16(e.name.length); u16(0);
    bytes(e.name);
  }
  parts.push(block(centralSize + 22));
  for (const e of entries) {
    u32(0x02014b50); u16(20); u16(20); u16(FLAGS); u16(0); u16(time); u16(day);
    u32(e.crc); u32(e.size); u32(e.size); u16(e.name.length);
    u16(0); u16(0); u16(0); u16(0); u32(0); u32(e.offset);
    bytes(e.name);
  }
  u32(0x06054b50); u16(0); u16(0); u16(entries.length); u16(entries.length);
  u32(centralSize); u32(offset); u16(0);
  return parts;
}

/** The file names in a zip (from its central directory), e.g. to show what a result holds. */
export function zipNames(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
    if (v.getUint32(i, true) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) return [];
  const count = v.getUint16(end + 10, true);
  let p = v.getUint32(end + 16, true);
  const names = [];
  const dec = new TextDecoder();
  for (let k = 0; k < count && p + 46 <= bytes.length && v.getUint32(p, true) === 0x02014b50; k++) {
    const n = v.getUint16(p + 28, true);
    const extra = v.getUint16(p + 30, true);
    const comment = v.getUint16(p + 32, true);
    names.push(dec.decode(bytes.subarray(p + 46, p + 46 + n)));
    p += 46 + n + extra + comment;
  }
  return names;
}
