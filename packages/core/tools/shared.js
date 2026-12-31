// Helpers shared by tools. Pure: no DOM, no Node-only APIs.
import { fail } from "../errors.js";

// Files that are never text, by their first bytes. Read as text they turn into
// an empty or garbled result, so a tool that wants text says what's wrong instead.
const NOT_TEXT = [
  [[0x50, 0x4b, 0x03, 0x04], "an Excel workbook, or another zip-based file such as .docx", "The spreadsheet tools can open .xlsx files; to use one here, turn it into CSV first with Excel to CSV."],
  [[0xd0, 0xcf, 0x11, 0xe0], "an old Excel or Word file", "In Excel, save it as .xlsx: the spreadsheet tools can open that."],
  [[0x25, 0x50, 0x44, 0x46, 0x2d], "a PDF", "The PDF tools can open it."],
  [[0x89, 0x50, 0x4e, 0x47], "a PNG image", "The image tools can open it."],
  [[0xff, 0xd8, 0xff], "a JPEG image", "The image tools can open it."],
];

/** Throws BAD_INPUT if the input is a binary file. Browsers hand files over already read as text, so that is checked too. */
function rejectBinary(input) {
  let hit;
  if (input instanceof Uint8Array) hit = NOT_TEXT.find(([magic]) => magic.every((b, i) => input[i] === b));
  else if (typeof input === "string") {
    if (input.startsWith("PK\u0003\u0004")) hit = NOT_TEXT[0];
    else if (input.startsWith("\ufffd\ufffd\u0011\u0871")) hit = NOT_TEXT[1];
  }
  if (hit) throw fail("BAD_INPUT", `This is ${hit[1]}, not text.`, hit[2]);
}

/** Tool input (string or bytes) → string, without a leading BOM. Binary files are refused. */
export function toText(input) {
  rejectBinary(input);
  const s = input instanceof Uint8Array ? new TextDecoder("utf-8").decode(input) : String(input ?? "");
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

/** Tool input (string or bytes) → bytes (strings as UTF-8). */
export function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  return new TextEncoder().encode(String(input ?? ""));
}

const WORD = /[\p{L}\p{N}]+/gu;

/** Split "fooBar baz-QUX HTTPServer" into ["foo","Bar","baz","QUX","HTTP","Server"]. */
export function words(s) {
  const spaced = String(s)
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2");
  return spaced.match(WORD) ?? [];
}

export const NAME_STYLES = ["snake", "camel", "pascal", "upper", "lower", "kebab", "title"];

/** Change a name's style: "Unit Price" / "unitPrice" → snake "unit_price", camel "unitPrice", upper "UNIT_PRICE"… */
export function caseName(name, style) {
  const w = words(String(name).normalize("NFKD").replace(/\p{M}/gu, ""));
  if (!w.length) return String(name);
  const cap = (x) => x[0].toUpperCase() + x.slice(1).toLowerCase();
  switch (style) {
    case "snake": return w.map((x) => x.toLowerCase()).join("_");
    case "upper": return w.map((x) => x.toUpperCase()).join("_");
    case "camel": return w.map((x, i) => (i ? cap(x) : x.toLowerCase())).join("");
    case "pascal": return w.map(cap).join("");
    case "kebab": return w.map((x) => x.toLowerCase()).join("-");
    case "title": return w.map(cap).join(" ");
    case "lower": return String(name).toLowerCase();
    default: return String(name);
  }
}
