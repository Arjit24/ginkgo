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

/** CRC-32 of bytes (the checksum ZIP uses). */
export function crc32(bytes) {
  let c = 0xffffffff;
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

/**
 * Build a ZIP archive.
 * @param {{ path: string, data: string | Uint8Array }[]} files
 * @param {{ date?: Date }} [opts]
 * @returns {Uint8Array}
 */
export function zip(files, { date = new Date() } = {}) {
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
    entries.push({ name, data, crc: crc32(data), offset });
    offset += 30 + name.length + data.length;
  }
  if (offset > 0xffffffff || entries.length > 0xffff) throw new Error("Too much for one zip (over 4 GB or 65,535 files).");

  const centralSize = entries.reduce((n, e) => n + 46 + e.name.length, 0);
  const out = new Uint8Array(offset + centralSize + 22);
  const view = new DataView(out.buffer);
  let p = 0;
  const u16 = (v) => { view.setUint16(p, v, true); p += 2; };
  const u32 = (v) => { view.setUint32(p, v, true); p += 4; };
  const bytes = (b) => { out.set(b, p); p += b.length; };
  const FLAGS = 0x0800; // file names are UTF-8

  for (const e of entries) {
    u32(0x04034b50); u16(20); u16(FLAGS); u16(0); u16(time); u16(day);
    u32(e.crc); u32(e.data.length); u32(e.data.length); u16(e.name.length); u16(0);
    bytes(e.name); bytes(e.data);
  }
  const centralStart = p;
  for (const e of entries) {
    u32(0x02014b50); u16(20); u16(20); u16(FLAGS); u16(0); u16(time); u16(day);
    u32(e.crc); u32(e.data.length); u32(e.data.length); u16(e.name.length);
    u16(0); u16(0); u16(0); u16(0); u32(0); u32(e.offset);
    bytes(e.name);
  }
  u32(0x06054b50); u16(0); u16(0); u16(entries.length); u16(entries.length);
  u32(centralSize); u32(centralStart); u16(0);
  return out;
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
