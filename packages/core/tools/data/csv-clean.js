// data.csv-clean — tidy a messy CSV: title lines, spaces, empty rows/columns, duplicates, header names.
import { readTable, toCsv, delimiterParam, DELIMITERS } from "./csv.js";
import { caseName } from "../shared.js";

export const manifest = {
  id: "data.csv-clean",
  title: "CSV cleaner",
  description: "Tidy a messy CSV: skip title lines, trim spaces, drop empty rows, empty columns and duplicates, and clean up column names.",
  category: "data",
  tags: ["csv", "clean", "cleanup", "tidy", "dedupe", "duplicates", "trim", "headers", "normalize", "metadata", "excel export"],
  input: { type: "csv" },
  output: { type: "csv" },
  params: {
    type: "object",
    properties: {
      skipRows: { type: "integer", minimum: 0, maximum: 1000, default: 0, description: "Skip lines at top" },
      trim: { type: "boolean", default: true, description: "Trim spaces" },
      dropEmptyRows: { type: "boolean", default: true, description: "Drop empty rows" },
      dropEmptyColumns: { type: "boolean", default: true, description: "Drop empty columns" },
      dedupe: { type: "boolean", default: true, description: "Drop duplicate rows" },
      headers: { type: "string", enum: ["keep", "snake", "camel", "pascal", "upper", "lower", "kebab", "title"], default: "keep", description: "Column names" },
      delimiter: delimiterParam,
      output: { type: "string", enum: ["same", ...Object.keys(DELIMITERS)], default: "same", description: "Write with" },
    },
  },
  limits: { desktopMB: 200, mobileMB: 30 },
  runtimes: ["browser", "node"],
  examples: ["data csv-clean --skipRows 2", "data csv-clean --headers snake --output comma"],
};

const TRIM = /^[\s ﻿]+|[\s ]+$/g;

/** Returns { head, rows, report } where report says what changed. */
export function clean(head, rows, p = {}) {
  const report = { trimmedCells: 0, emptyRows: 0, emptyColumns: [], duplicateRows: 0, renamedColumns: 0 };
  let H = head.map((h) => h.replace(TRIM, ""));
  let R = p.trim
    ? rows.map((r) =>
        r.map((c) => {
          const t = c.replace(TRIM, "");
          if (t !== c) report.trimmedCells++;
          return t;
        }))
    : rows;
  if (p.dropEmptyRows) {
    const before = R.length;
    R = R.filter((r) => r.some((c) => c.trim() !== ""));
    report.emptyRows = before - R.length;
  }
  if (p.dropEmptyColumns) {
    const keep = H.map((_, j) => R.some((r) => (r[j] ?? "").trim() !== ""));
    report.emptyColumns = H.filter((_, j) => !keep[j]);
    H = H.filter((_, j) => keep[j]);
    R = R.map((r) => r.filter((_, j) => keep[j]));
  }
  if (p.dedupe) {
    const seen = new Set();
    const before = R.length;
    R = R.filter((r) => {
      const k = JSON.stringify(r);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    report.duplicateRows = before - R.length;
  }
  const namer = (name) => caseName(name, p.headers ?? "keep");
  const counts = {};
  const original = H;
  H = H.map((h, j) => namer(h) || `column_${j + 1}`).map((n) => ((counts[n] = (counts[n] ?? 0) + 1) > 1 ? `${n}_${counts[n]}` : n));
  report.renamedColumns = H.filter((n, j) => n !== original[j]).length;
  return { head: H, rows: R, report };
}

export function run(input, params = {}, ctx) {
  const { delim, head, rows } = readTable(input, params, ctx);
  const out = clean(head, rows, params);
  const outDelim = params.output && params.output !== "same" ? DELIMITERS[params.output] : delim;
  return toCsv(out.head, out.rows, outDelim);
}
