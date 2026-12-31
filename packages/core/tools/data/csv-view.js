// data.csv-view — look through a CSV: filter rows, sort by a column, leave columns out. Out: the CSV that's left.
import { readTable, toCsv, columnIndex, toNumber, delimiterParam } from "./csv.js";

export const manifest = {
  id: "data.csv-view",
  title: "CSV viewer",
  description: "Open a CSV as a table, search it and sort by any column. Download just the rows you filtered.",
  category: "data",
  tags: ["csv", "tsv", "table", "spreadsheet", "excel", "view", "sort", "filter", "search"],
  input: { type: "csv" },
  output: { type: "csv" },
  params: {
    type: "object",
    properties: {
      filter: { type: "string", default: "", description: "Rows containing", placeholder: "search" },
      column: { type: "string", default: "", description: "Only in column" },
      sortBy: { type: "string", default: "", description: "Sort by column" },
      order: { type: "string", enum: ["asc", "desc"], default: "asc", description: "Order" },
      hide: { type: "string", default: "", description: "Leave out columns", placeholder: "names, with commas between" },
      delimiter: delimiterParam,
    },
  },
  limits: { desktopMB: 200, mobileMB: 30 },
  runtimes: ["browser", "node"],
  examples: ["data csv-view --filter berlin --sortBy population desc", 'data csv-view --hide "Phone, Home address"'],
};

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Compare cells: numbers numerically, everything else naturally. */
export function compareCells(a, b) {
  const x = toNumber(a);
  const y = toNumber(b);
  return !Number.isNaN(x) && !Number.isNaN(y) ? x - y : collator.compare(a, b);
}

/** Filter and sort. Returns the indexes of the rows to show, in order. Blank cells sort last. */
export function query(head, rows, { filter = "", column = "", sortBy = "", order = "asc" } = {}) {
  const needle = filter.trim().toLowerCase();
  const col = column ? columnIndex(head, column) : -1;
  let idx = rows.map((_, i) => i);
  if (needle) idx = idx.filter((i) => (col >= 0 ? [rows[i][col]] : rows[i]).some((c) => c.toLowerCase().includes(needle)));
  if (sortBy) {
    const s = columnIndex(head, sortBy);
    const dir = order === "desc" ? -1 : 1;
    idx.sort((i, j) => {
      const a = rows[i][s].trim();
      const b = rows[j][s].trim();
      if (a === "" || b === "") return (a === "") - (b === "") || i - j;
      return dir * compareCells(a, b) || i - j;
    });
  }
  return idx;
}

/** 'Phone, "City, state"' → ["Phone", "City, state"]: a name with a comma in it goes in quotes, as in a CSV. */
const nameList = (text = "") =>
  [...text.matchAll(/\s*(?:"((?:[^"]|"")*)"|([^,]*))\s*(?:,|$)/g)].map((m) => m[1]?.replaceAll('""', '"') ?? m[2].trim()).filter(Boolean);

export function run(input, params = {}, ctx) {
  const { delim, head, rows } = readTable(input, params, ctx);
  const out = new Set(nameList(params.hide).map((c) => columnIndex(head, c)));
  const kept = query(head, rows, params).map((i) => rows[i]);
  if (!out.size) return toCsv(head, kept, delim);
  const keep = (r) => r.filter((_, j) => !out.has(j));
  return toCsv(keep(head), kept.map(keep), delim);
}
