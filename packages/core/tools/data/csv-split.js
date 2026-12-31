// data.csv-split — split one column into several, e.g. "Ada Lovelace" → first, last.
import { fail } from "../../errors.js";
import { readTable, toCsv, columnIndex, delimiterParam } from "./csv.js";

export const manifest = {
  id: "data.csv-split",
  title: "Column splitter",
  description: "Split one CSV column into several at a separator, e.g. full names into first and last, or dates into parts.",
  category: "data",
  tags: ["csv", "split", "column", "separate", "text to columns", "names", "explode"],
  input: { type: "csv" },
  output: { type: "csv" },
  params: {
    type: "object",
    properties: {
      column: { type: "string", default: "1", description: "Column (name or number)" },
      separator: { type: "string", default: "space", description: "Split at", placeholder: "space, comma, -, /" },
      into: { type: "string", default: "", description: "New names", placeholder: "first, last" },
      parts: { type: "integer", minimum: 0, maximum: 100, default: 0, description: "Max parts (0 = all)" },
      keep: { type: "boolean", default: false, description: "Keep the original column" },
      delimiter: delimiterParam,
    },
  },
  limits: { desktopMB: 200, mobileMB: 30 },
  runtimes: ["browser", "node"],
  examples: ['data csv-split --column name --into "first, last"', 'data csv-split --column date --separator - --into "year, month, day"'],
};

const NAMED = { space: " ", comma: ",", tab: "\t", semicolon: ";", pipe: "|", dash: "-", slash: "/" };

/** Split into at most `parts` pieces (0 = no limit); the last piece keeps the rest. */
export function splitCell(cell, sep, parts = 0) {
  if (cell.trim() === "") return [];
  const pieces = sep === " " ? cell.trim().split(/\s+/) : cell.split(sep).map((s) => s.trim());
  if (parts > 0 && pieces.length > parts) return [...pieces.slice(0, parts - 1), pieces.slice(parts - 1).join(sep)];
  return pieces;
}

export function run(input, { column = "1", separator = "space", into = "", parts = 0, keep = false, ...params } = {}, ctx) {
  const { delim, head, rows } = readTable(input, params, ctx);
  const j = columnIndex(head, column);
  const sep = NAMED[separator.trim().toLowerCase()] ?? separator;
  if (sep === "") throw fail("BAD_PARAM", "Choose what to split at.", "For example space, comma or a character like -.");
  const names = into.split(",").map((s) => s.trim()).filter(Boolean);
  const limit = parts || names.length;
  const split = rows.map((r) => splitCell(r[j] ?? "", sep, limit));
  const width = Math.max(1, limit, ...split.map((s) => s.length));
  const newHead = Array.from({ length: width }, (_, k) => names[k] ?? `${head[j]}_${k + 1}`);
  const place = (arr, inserted) => [...arr.slice(0, keep ? j + 1 : j), ...inserted, ...arr.slice(j + 1)];
  const out = rows.map((r, i) => place(r, Array.from({ length: width }, (_, k) => split[i][k] ?? "")));
  return toCsv(place(head, newHead), out, delim);
}
