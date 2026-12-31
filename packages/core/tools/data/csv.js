// Shared CSV helpers for the data tools: read a table, write one back.
import { fail } from "../../errors.js";
import { toText } from "../shared.js";
import { parseCsv, detectDelimiter, headerNames, DELIMITERS } from "./csv-json.js";

export { parseCsv, detectDelimiter, headerNames, DELIMITERS };

/** The delimiter param, shared by the CSV tools. */
export const delimiterParam = { type: "string", enum: ["auto", ...Object.keys(DELIMITERS)], default: "auto", description: "Separator" };

/** Input → { delim, head: [names], rows: [[cells]] }. Rows are padded to the widest row. */
export function readTable(input, { delimiter = "auto", header = true, skipRows = 0 } = {}, ctx) {
  let text = toText(input);
  if (skipRows) text = text.split(/\r?\n/).slice(skipRows).join("\n");
  if (!text.trim()) throw fail("BAD_INPUT", "There's no CSV here.", "Paste or drop a .csv or .tsv file.");
  const delim = delimiter === "auto" ? detectDelimiter(text) : DELIMITERS[delimiter];
  if (!delim) throw fail("BAD_PARAM", `Unknown separator "${delimiter}".`);
  const all = parseCsv(text, delim, ctx);
  const width = all.reduce((w, r) => Math.max(w, r.length), 0);
  const pad = (r) => (r.length < width ? [...r, ...Array(width - r.length).fill("")] : r);
  const [first = [], ...rest] = all;
  const head = header ? headerNames(pad(first)) : Array.from({ length: width }, (_, i) => `column${i + 1}`);
  const rows = (header ? rest : all).map(pad);
  return { delim, head, rows };
}

const needsQuotes = (cell, delim) => cell.includes(delim) || /["\r\n]/.test(cell) || /^\s|\s$/.test(cell);

/** Rows → CSV text (RFC 4180 quoting, \n line endings). */
export function toCsv(head, rows, delim = ",") {
  const cell = (c) => {
    const s = String(c ?? "");
    return needsQuotes(s, delim) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [head, ...rows].map((r) => r.map(cell).join(delim)).join("\n");
}

/** Find a column by name (any case) or 1-based number. */
export function columnIndex(head, name, what = "column") {
  const s = String(name ?? "").trim();
  const i = head.findIndex((h) => h.toLowerCase() === s.toLowerCase());
  if (i >= 0) return i;
  if (/^\d+$/.test(s) && +s >= 1 && +s <= head.length) return +s - 1;
  throw fail("BAD_PARAM", `There's no ${what} "${s}".`, `Columns: ${head.join(", ")}.`);
}

export const NUMBER = /^[+-]?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?([eE][+-]?\d+)?$|^[+-]?\.\d+$/;
/** "1,234.5" → 1234.5; anything else → NaN. */
export function toNumber(s) {
  const t = String(s).trim();
  return NUMBER.test(t) ? Number(t.replace(/,/g, "")) : NaN;
}
