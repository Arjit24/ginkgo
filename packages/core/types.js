// Shared data types that flow between tools and pipe steps.
// A value of a type is always plain data (string, Uint8Array, object) so the
// same core runs in the browser, in Node, and inside workers.

export const TYPES = Object.freeze({
  pdf: { label: "PDF", mimes: ["application/pdf"], exts: ["pdf"], binary: true },
  image: {
    label: "Image",
    mimes: ["image/png", "image/jpeg", "image/webp", "image/gif", "image/bmp", "image/avif", "image/svg+xml"],
    exts: ["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif", "svg"],
    binary: true,
  },
  text: { label: "Text", mimes: ["text/plain", "text/markdown"], exts: ["txt", "md", "log"], binary: false },
  json: { label: "JSON", mimes: ["application/json"], exts: ["json"], binary: false },
  csv: { label: "CSV", mimes: ["text/csv"], exts: ["csv", "tsv"], binary: false },
  xlsx: { label: "Excel", mimes: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/vnd.ms-excel.sheet.macroenabled.12"], exts: ["xlsx", "xlsm"], binary: true },
  sql: { label: "SQL", mimes: ["application/sql", "text/x-sql"], exts: ["sql"], binary: false },
  audio: { label: "Audio", mimes: ["audio/*"], exts: ["mp3", "wav", "ogg", "m4a", "flac", "aac"], binary: true },
  video: { label: "Video", mimes: ["video/*"], exts: ["mp4", "webm", "mov", "mkv"], binary: true },
  zip: { label: "ZIP", mimes: ["application/zip"], exts: ["zip"], binary: true },
  bytes: { label: "File", mimes: ["application/octet-stream"], exts: [], binary: true },
});

export const TYPE_NAMES = Object.freeze(Object.keys(TYPES));

export const isType = (t) => Object.hasOwn(TYPES, t);

/**
 * Can a value of type `from` be fed to a step that accepts `to`?
 * `bytes` accepts anything; text-like types can be read as text; the registry
 * turns an Excel workbook into CSV for tools that take CSV.
 */
export function isAssignable(from, to) {
  if (from === to || to === "bytes") return true;
  if (to === "csv" && from === "xlsx") return true;
  if (to === "text" && (from === "json" || from === "csv" || from === "sql")) return true;
  return false;
}

const MAGIC = [
  { type: "pdf", bytes: [0x25, 0x50, 0x44, 0x46] }, // %PDF
  { type: "image", bytes: [0x89, 0x50, 0x4e, 0x47] }, // PNG
  { type: "image", bytes: [0xff, 0xd8, 0xff] }, // JPEG
  { type: "image", bytes: [0x47, 0x49, 0x46, 0x38] }, // GIF8
  { type: "audio", bytes: [0x49, 0x44, 0x33] }, // ID3 (mp3)
  { type: "audio", bytes: [0x66, 0x4c, 0x61, 0x43] }, // fLaC
  { type: "audio", bytes: [0x4f, 0x67, 0x67, 0x53] }, // OggS
  { type: "video", bytes: [0x1a, 0x45, 0xdf, 0xa3] }, // EBML (webm/mkv)
  { type: "zip", bytes: [0x50, 0x4b, 0x03, 0x04] }, // PK.. (also .docx/.xlsx, which are zips)
];

function sniff(head) {
  if (!head || head.length < 3) return null;
  for (const m of MAGIC) {
    if (m.bytes.every((b, i) => head[i] === b)) return m.type;
  }
  // RIFF....WEBP / RIFF....WAVE
  if (head.length >= 12 && head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46) {
    const tag = String.fromCharCode(head[8], head[9], head[10], head[11]);
    if (tag === "WEBP") return "image";
    if (tag === "WAVE") return "audio";
  }
  // ....ftyp → mp4/mov/m4a
  if (head.length >= 8 && String.fromCharCode(head[4], head[5], head[6], head[7]) === "ftyp") {
    const brand = String.fromCharCode(...head.slice(8, 12));
    return /M4A/.test(brand) ? "audio" : "video";
  }
  return null;
}

/**
 * Detect a file's type from its first bytes, then MIME type, then extension.
 * @param {{name?: string, mime?: string, head?: Uint8Array}} file
 * @returns {string} one of TYPE_NAMES
 */
export function detectType({ name = "", mime = "", head } = {}) {
  name = String(name ?? "");
  const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
  const byMagic = sniff(head);
  if (byMagic) return byMagic === "zip" && TYPES.xlsx.exts.includes(ext) ? "xlsx" : byMagic;

  for (const [type, def] of Object.entries(TYPES)) {
    if (type === "bytes") continue;
    if (def.exts.includes(ext)) return type;
  }
  if (mime) {
    for (const [type, def] of Object.entries(TYPES)) {
      if (type === "bytes") continue;
      if (def.mimes.some((m) => (m.endsWith("/*") ? mime.startsWith(m.slice(0, -1)) : m === mime))) return type;
    }
    if (mime.startsWith("text/")) return "text";
  }
  return "bytes";
}
