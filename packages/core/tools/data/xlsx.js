// Read Excel workbooks (.xlsx, .xlsm) as CSV text, so every spreadsheet tool can
// open them. A workbook is a zip of XML files; this reads the few that hold values.
//
//   const book = await openWorkbook(bytes);   // { sheets: [{ name, hidden }], csv(i) }
//   await workbookInputs(inputs, names, all)  // workbooks among a tool's inputs → CSV text
//
// Formulas give the result Excel saved with them. Dates come out as 2024-01-31 (Excel
// stores a day number plus a format), other numbers without their formatting (0.25, not 25%).
import { fail } from "../../errors.js";
import { toCsv } from "./csv.js";

const MAX_BYTES = 1_000_000_000; // unpacked; more is a mistake or an attack
const MAX_CELLS = 50_000_000;
const utf8 = new TextDecoder();

// ── zip ──

const isZip = (b) => b instanceof Uint8Array && b[0] === 0x50 && b[1] === 0x4b && b[2] === 3 && b[3] === 4;
const isOle = (b) => b instanceof Uint8Array && b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0;
const damaged = () => fail("BAD_INPUT", "This Excel file is damaged and can't be read.", "Open it in Excel and save it again.");

/** A zip's files: Map of path → () => Promise<string>, from the index at its end. */
function zipFiles(b) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let end = b.length - 22;
  while (end >= 0 && v.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw damaged();
  const files = new Map();
  let at = v.getUint32(end + 16, true);
  let total = 0;
  for (let n = v.getUint16(end + 10, true); n > 0; n--) {
    if (at + 46 > b.length || v.getUint32(at, true) !== 0x02014b50) throw damaged();
    const [method, packed, size] = [v.getUint16(at + 10, true), v.getUint32(at + 20, true), v.getUint32(at + 24, true)];
    const [nameLen, extraLen, noteLen, local] = [v.getUint16(at + 28, true), v.getUint16(at + 30, true), v.getUint16(at + 32, true), v.getUint32(at + 42, true)];
    const name = utf8.decode(b.subarray(at + 46, at + 46 + nameLen));
    files.set(name.replace(/^\//, "").toLowerCase(), async () => {
      if ((total += size) > MAX_BYTES) throw fail("TOO_LARGE", "This Excel file unpacks to more than 1 GB.", "Split it, or save the sheet you need as CSV.");
      if (local + 30 > b.length || v.getUint32(local, true) !== 0x04034b50) throw damaged();
      const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
      const data = b.subarray(start, start + packed);
      return utf8.decode(method === 0 ? data : await inflate(data, size));
    });
    at += 46 + nameLen + extraLen + noteLen;
  }
  return files;
}

/** Unpack, never past the size the zip promised. */
async function inflate(data, size) {
  const out = new Uint8Array(size);
  let at = 0;
  try {
    const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
    for (let r; !(r = await reader.read()).done; at += r.value.length) out.set(r.value, at);
  } catch {
    throw damaged();
  }
  if (at !== size) throw damaged();
  return out;
}

// ── XML ──

const ENTITY = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescape = (s) => (s.includes("&") ? s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(\w+));/gi, (m, d, x, name) => (name ? ENTITY[name] ?? m : String.fromCodePoint(d ? +d : parseInt(x, 16)))) : s);
/** Excel writes control characters as _x000D_, and a literal _x000D_ as _x005F_x000D_. */
const text = (s) => unescape(s).replace(/_x([0-9A-F]{4})_/g, (_, x) => String.fromCharCode(parseInt(x, 16))).replace(/\r\n?/g, "\n");
const attr = (tag, name) => {
  const m = new RegExp(`(?:^|\\s)(?:[\\w.-]+:)?${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
  return m ? unescape(m[1] ?? m[2]) : null;
};
/** Attributes of each <name …>, whatever prefix the writer gave it. */
const tags = (xml, name) => [...xml.matchAll(new RegExp(`<(?:[\\w.-]+:)?${name}(\\s[^>]*?)?/?>`, "g"))].map((m) => m[1] ?? "");
/** The text of a <si> or <is>: all its <t> parts, without the reading guides (rPh) Japanese files carry. */
function richText(xml) {
  let out = "";
  if (xml.includes("rPh")) xml = xml.replace(/<(?:[\w.-]+:)?rPh\b[\s\S]*?<\/(?:[\w.-]+:)?rPh>/g, "");
  for (const m of xml.matchAll(/<(?:[\w.-]+:)?t(?:\s[^>]*)?>([^<]*)</g)) out += m[1];
  return text(out);
}

// ── dates ──

/** What a number format shows: "date", "time", "datetime", "elapsed" ([h]:mm), or null for a plain number. */
export function formatKind(id, code) {
  if (code === undefined) {
    if ((id >= 14 && id <= 17) || (id >= 27 && id <= 36) || (id >= 50 && id <= 58)) return "date";
    if (id === 22) return "datetime";
    if (id === 46) return "elapsed";
    return (id >= 18 && id <= 21) || id === 45 || id === 47 ? "time" : null;
  }
  const first = code.replace(/"[^"]*"|\\.|_.|\*./g, "").split(";")[0].toLowerCase();
  if (/\[(h+|m+|s+)\]/.test(first)) return "elapsed";
  const c = first.replace(/\[[^\]]*\]/g, "").replace(/am\/pm|a\/p/g, "h").replace(/general/g, "");
  const time = /[hs]/.test(c);
  const date = /[dy]/.test(c) || (/m/.test(c) && !time);
  return date && time ? "datetime" : date ? "date" : time ? "time" : null;
}

const two = (n) => String(n).padStart(2, "0");

/** A stored day number → "2024-01-31", "2024-01-31 14:30", "14:30" or "27:15". */
export function dateText(serial, kind, from1904 = false) {
  const seconds = Math.round(serial * 86400);
  if (!Number.isFinite(seconds) || seconds < 0 || serial >= 2958466) return null;
  const clock = (s, h = Math.floor(s / 3600)) => `${two(h)}:${two(Math.floor(s / 60) % 60)}${s % 60 ? `:${two(s % 60)}` : ""}`;
  if (kind === "elapsed") return clock(seconds);
  const [day, rest] = [Math.floor(seconds / 86400), seconds % 86400];
  if (kind === "time" && day === 0) return clock(rest);
  if (!from1904 && day === 60) return "1900-02-29"; // a day that never was; Excel keeps it for Lotus 1-2-3
  const epoch = from1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, day < 60 ? 31 : 30);
  const date = new Date(epoch + day * 86400000).toISOString().slice(0, 10);
  return kind === "date" && !rest ? date : `${date} ${clock(rest)}`;
}

// ── sheets ──

/** 15 digits are all Excel keeps: 0.30000000000000004 is 0.3 there too. */
const plainNumber = (v) => {
  const n = Number(v);
  return v === "" || !Number.isFinite(n) ? v : v.length <= 15 ? String(n) : String(Number(n.toPrecision(15)));
};

function columnNumber(letters) {
  let n = 0;
  for (let i = 0; i < letters.length; i++) n = n * 26 + letters.charCodeAt(i) - 64;
  return n - 1;
}

/** Sheet XML → rows of text cells, cut to the part that has values. */
function sheetRows(xml, strings, kinds, from1904) {
  const rows = [];
  const tag = /<((?:[\w.-]+:)?)(row|c)(\s[^>]*?)?(\/?)>/g;
  let [row, col, left, right] = [-1, -1, Infinity, -1];
  for (let m; (m = tag.exec(xml)); ) {
    const [, prefix, name, attrs = "", empty] = m;
    if (name === "row") {
      const r = /\sr="(\d+)"/.exec(attrs);
      row = r ? +r[1] - 1 : row + 1;
      col = -1;
      continue;
    }
    const ref = /\sr="([A-Z]{1,3})(\d+)"/.exec(attrs);
    if (ref) [row, col] = [+ref[2] - 1, columnNumber(ref[1])];
    else col++;
    if (empty) continue;
    const close = xml.indexOf(`</${prefix}c>`, tag.lastIndex);
    if (close < 0) throw damaged();
    const body = xml.slice(tag.lastIndex, close);
    tag.lastIndex = close;
    const type = /\st="(\w+)"/.exec(attrs)?.[1];
    let value;
    if (type === "inlineStr") value = richText(body);
    else {
      const v = /<(?:[\w.-]+:)?v(?:\s[^>]*)?>([^<]*)</.exec(body)?.[1];
      if (v === undefined) continue;
      if (type === "s") value = strings[+v] ?? "";
      else if (type === "b") value = v === "1" || v === "true" ? "TRUE" : "FALSE";
      else if (type === "d") value = v.replace(/T00:00:00(\.0+)?Z?$/, "").replace("T", " ");
      else if (type === "str" || type === "e") value = text(v);
      else {
        const kind = kinds[+(/\ss="(\d+)"/.exec(attrs)?.[1] ?? 0)];
        value = (kind && dateText(Number(v), kind, from1904)) ?? plainNumber(v);
      }
    }
    if (value === "" || row < 0) continue;
    (rows[row] ??= [])[col] = value;
    if (col < left) left = col;
    if (col > right) right = col;
  }
  let top = 0;
  while (top < rows.length && !rows[top]) top++;
  const width = right - left + 1;
  if ((rows.length - top) * width > MAX_CELLS) throw fail("TOO_LARGE", "This sheet has too many cells to open.", "Save the part you need as CSV.");
  return Array.from({ length: rows.length - top }, (_, i) => Array.from({ length: width }, (_, k) => rows[top + i]?.[left + k] ?? ""));
}

/** Where a relationship file points: id → path in the zip. */
function links(xml, folder) {
  const at = (target) => {
    if (target.startsWith("/")) return target.slice(1);
    const parts = folder ? folder.split("/") : [];
    for (const p of target.split("/")) p === ".." ? parts.pop() : p !== "." && parts.push(p);
    return parts.join("/");
  };
  return tags(xml, "Relationship").map((t) => ({ id: attr(t, "Id"), kind: attr(t, "Type")?.split("/").pop(), path: at(attr(t, "Target") ?? "").toLowerCase() }));
}

/**
 * Open a workbook. Throws BAD_INPUT if it isn't one this can read.
 * @returns {Promise<{ sheets: { name: string, hidden: boolean }[], rows(i): Promise<string[][]>, csv(i): Promise<string> }>}
 */
export async function openWorkbook(bytes) {
  if (isOle(bytes)) throw fail("BAD_INPUT", "This is an old .xls file, or an Excel file with a password.", "In Excel, save it as .xlsx without a password, then use that file.");
  if (!isZip(bytes)) throw fail("BAD_INPUT", "This isn't an Excel workbook.", "Use an .xlsx file. CSV files work in the other data tools as they are.");
  const files = zipFiles(bytes);
  const read = async (path) => (files.has(path) ? files.get(path)() : "");
  const main = links(await read("_rels/.rels"), "").find((l) => l.kind === "officeDocument")?.path ?? "xl/workbook.xml";
  const book = main.endsWith(".xml") ? await read(main) : "";
  if (!/<(?:[\w.-]+:)?workbook[\s>]/.test(book)) {
    const what = main.endsWith(".bin") ? "a binary Excel file (.xlsb)" : main.startsWith("word/") ? "a Word document" : main.startsWith("ppt/") ? "a PowerPoint file" : "a zip file, not an Excel workbook";
    throw fail("BAD_INPUT", `This is ${what}.`, "Save the spreadsheet as .xlsx or CSV, then use that file.");
  }
  const folder = main.split("/").slice(0, -1).join("/");
  const rels = links(await read(`${folder ? `${folder}/` : ""}_rels/${main.split("/").pop()}.rels`), folder);
  const sheets = tags(book, "sheet")
    .map((t) => ({ name: attr(t, "name") ?? "", hidden: /hidden/i.test(attr(t, "state") ?? ""), link: rels.find((r) => r.id === attr(t, "id")) }))
    .filter((s) => s.link?.kind === "worksheet");
  if (!sheets.length) throw fail("BAD_INPUT", "This workbook has no sheets with cells.");
  const from1904 = /^(1|true)$/.test(attr(tags(book, "workbookPr")[0] ?? "", "date1904") ?? "");

  // Shared by all sheets, so read once and only when a sheet is.
  let shared = null;
  const load = async () => {
    const [stringsXml, styles] = await Promise.all(["sharedStrings", "styles"].map((k) => read(rels.find((r) => r.kind === k)?.path)));
    const strings = [...stringsXml.matchAll(/<(?:[\w.-]+:)?si(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/(?:[\w.-]+:)?si>)/g)].map((m) => richText(m[1] ?? ""));
    const codes = new Map(tags(styles, "numFmt").map((t) => [+attr(t, "numFmtId"), attr(t, "formatCode") ?? ""]));
    const used = /<(?:[\w.-]+:)?cellXfs[\s\S]*?<\/(?:[\w.-]+:)?cellXfs>/.exec(styles)?.[0] ?? "";
    const kinds = tags(used, "xf").map((t) => +(attr(t, "numFmtId") ?? 0)).map((id) => formatKind(id, codes.get(id)));
    return { strings, kinds };
  };
  const rows = async (i) => {
    const { strings, kinds } = await (shared ??= load());
    return sheetRows(await read(sheets[i].link.path), strings, kinds, from1904);
  };
  return {
    sheets: sheets.map(({ name, hidden }) => ({ name, hidden })),
    rows,
    csv: async (i) => {
      const [head = [], ...rest] = await rows(i);
      return toCsv(head, rest);
    },
  };
}

/** The sheet a tool opens when none was asked for: the first one that shows and isn't empty. → { index, csv } */
export async function firstSheet(book) {
  for (const [index, s] of book.sheets.entries()) {
    if (s.hidden) continue;
    const csv = await book.csv(index);
    if (csv) return { index, csv };
  }
  throw fail("BAD_INPUT", "This workbook is empty.");
}

export const isWorkbook = (v) => isZip(v) || isOle(v);

/**
 * A CSV tool's inputs with workbooks turned into CSV text: their first sheet, or
 * with `all` every sheet that shows, each as an input of its own named after it.
 */
export async function workbookInputs(inputs, names = [], all = false) {
  const list = Array.isArray(inputs) ? inputs : [inputs];
  const out = [];
  for (const [i, input] of list.entries()) {
    if (!isWorkbook(input)) {
      out.push([input, names[i]]);
      continue;
    }
    const book = await openWorkbook(input);
    if (!all) {
      out.push([(await firstSheet(book)).csv, names[i]]);
      continue;
    }
    const found = [];
    for (const [k, s] of book.sheets.entries()) {
      const csv = s.hidden ? "" : await book.csv(k);
      if (csv) found.push([csv, `${s.name}.csv`]);
    }
    if (!found.length) throw fail("BAD_INPUT", "This workbook is empty.");
    if (found.length === 1) found[0][1] = names[i]; // one sheet: the file's name says more than "Sheet1"
    out.push(...found);
  }
  return { inputs: Array.isArray(inputs) || out.length > 1 ? out.map(([x]) => x) : out[0][0], names: out.map(([, n]) => n) };
}
