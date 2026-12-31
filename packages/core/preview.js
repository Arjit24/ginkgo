// Previews of input files for the pipe page: a CSV's header and first rows, or
// a text file's first lines; and a check that a batch of CSVs share one header.
// Pure: takes text, returns plain data.

import { readTable } from "./tools/data/csv.js";
import { toToolError } from "./errors.js";

/**
 * A short look at a file's text.
 * type "csv" → { kind: "table", head, rows (first maxRows), columns, totalRows, delim }
 *   (falls back to lines if it doesn't parse as CSV)
 * other      → { kind: "lines", lines (first maxLines), totalLines }
 * `truncated` says the text is only the start of the file, so totals are "at least".
 */
export function previewText(text, { type = "text", maxRows = 10, maxLines = 20, truncated = false } = {}) {
  if (type === "csv") {
    try {
      // A cut-off last line would show as a broken row: drop it.
      const body = truncated ? text.slice(0, Math.max(text.lastIndexOf("\n"), 0)) : text;
      const { head, rows, delim } = readTable(body);
      return { kind: "table", head, rows: rows.slice(0, maxRows), columns: head.length, totalRows: rows.length, delim, truncated };
    } catch (e) {
      const lines = text.split(/\r?\n/);
      return { kind: "lines", lines: lines.slice(0, maxLines), totalLines: lines.length, truncated, error: toToolError(e).message };
    }
  }
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return { kind: "lines", lines: lines.slice(0, maxLines), totalLines: lines.length, truncated };
}

const norm = (h) => h.trim().toLowerCase();

/**
 * Do these CSVs share the first one's columns? files: [{ name, head }].
 * Returns Map name → problem text for each file that differs (the first file is the reference).
 */
export function headerCheck(files) {
  const out = new Map();
  const [ref, ...rest] = files;
  if (!ref) return out;
  const want = ref.head.map(norm);
  for (const f of rest) {
    const got = f.head.map(norm);
    if (got.length === want.length && got.every((h, i) => h === want[i])) continue;
    const missing = ref.head.filter((h) => !got.includes(norm(h)));
    const extra = f.head.filter((h) => !want.includes(norm(h)));
    const parts = [];
    if (missing.length) parts.push(`missing ${missing.join(", ")}`);
    if (extra.length) parts.push(`extra ${extra.join(", ")}`);
    if (!parts.length) parts.push("same columns in a different order");
    out.set(f.name, `Columns differ from ${ref.name}: ${parts.join("; ")}`);
  }
  return out;
}
