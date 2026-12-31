// data.csv-json — CSV (or TSV, semicolon…) to JSON. RFC 4180 quoting, auto-detected delimiter.
import { fail } from "../../errors.js";
import { toText } from "../shared.js";
import { cellNumber } from "../json-numbers.js";

export const DELIMITERS = Object.freeze({ comma: ",", semicolon: ";", tab: "\t", pipe: "|" });

export const manifest = {
  id: "data.csv-json",
  title: "CSV to JSON",
  description: "Turn CSV, TSV or semicolon-separated data into JSON. Handles quoted fields and line breaks inside quotes.",
  category: "data",
  tags: ["csv", "tsv", "spreadsheet", "excel", "convert", "table", "rows"],
  input: { type: "csv" },
  output: { type: "json" },
  params: {
    type: "object",
    properties: {
      delimiter: { type: "string", enum: ["auto", ...Object.keys(DELIMITERS)], default: "auto", description: "Separator" },
      header: { type: "boolean", default: true, description: "First row has column names" },
      types: { type: "boolean", default: true, description: "Convert numbers and true/false" },
    },
  },
  limits: { desktopMB: 100, mobileMB: 20 },
  runtimes: ["browser", "node"],
  examples: ["data csv-json people.csv", "data csv-json --delimiter semicolon --header false"],
};

/** Pick the candidate that appears most often in the first line, outside quotes. */
export function detectDelimiter(text) {
  const counts = Object.fromEntries(Object.values(DELIMITERS).map((d) => [d, 0]));
  let quoted = false;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && (ch === "\n" || ch === "\r")) break;
    else if (!quoted && ch in counts) counts[ch]++;
  }
  const [best, n] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return n > 0 ? best : ",";
}

/** RFC 4180 parser → array of rows (arrays of strings). Blank lines are skipped. */
export function parseCsv(text, delim = ",", ctx) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  let quoteLine = 0;
  let line = 1;
  let atFieldStart = true;

  const endField = () => {
    row.push(field);
    field = "";
    atFieldStart = true;
  };
  const endRow = () => {
    endField();
    if (!(row.length === 1 && row[0] === "")) rows.push(row);
    row = [];
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') (field += '"'), i++;
        else quoted = false;
      } else {
        if (ch === "\n") line++;
        field += ch;
      }
      continue;
    }
    if (ch === '"' && atFieldStart) {
      quoted = true;
      quoteLine = line;
      atFieldStart = false;
    } else if (ch === delim) {
      endField();
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      endRow();
      line++;
      if (ctx && (line & 0x3fff) === 0) ctx.progress(i / text.length);
    } else {
      field += ch;
      atFieldStart = false;
    }
  }
  if (quoted) {
    throw fail("BAD_INPUT", `A quoted field that starts on line ${quoteLine} is never closed.`, 'Add the missing " or remove the stray one.', { line: quoteLine });
  }
  if (field !== "" || row.length) endRow();
  return rows;
}

/** "12" → 12, "true" → true; "007" and numbers too long to keep exactly stay text. */
function convert(v) {
  const n = cellNumber(v);
  if (n !== null) return n;
  if (v === "true") return true;
  if (v === "false") return false;
  return v;
}

/** Column names: trimmed, blanks become column1…, duplicates get _2, _3. */
export function headerNames(cells) {
  const seen = new Map();
  return cells.map((c, i) => {
    const base = c.trim() || `column${i + 1}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n > 1 ? `${base}_${n}` : base;
  });
}

export function run(input, { delimiter = "auto", header = true, types = true } = {}, ctx) {
  const text = toText(input);
  if (!text.trim()) throw fail("BAD_INPUT", "There's no CSV to convert.", "Paste or drop a .csv or .tsv file.");
  const delim = delimiter === "auto" ? detectDelimiter(text) : DELIMITERS[delimiter];
  if (!delim) throw fail("BAD_PARAM", `Unknown separator "${delimiter}".`);

  const rows = parseCsv(text, delim, ctx);
  const cell = types ? convert : (v) => v;

  if (!header) return JSON.stringify(rows.map((r) => r.map(cell)), null, 2);

  const [head = [], ...body] = rows;
  const names = headerNames(head);
  const objects = body.map((r) => {
    const o = {};
    const width = Math.max(names.length, r.length);
    for (let i = 0; i < width; i++) o[names[i] ?? `column${i + 1}`] = i < r.length ? cell(r[i]) : null;
    return o;
  });
  return JSON.stringify(objects, null, 2);
}
