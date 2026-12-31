// data.csv-merge — put the rows of several CSV files into one, matched by column name.
import { fail } from "../../errors.js";
import { readTable, toCsv, delimiterParam, DELIMITERS } from "./csv.js";

export const manifest = {
  id: "data.csv-merge",
  title: "Merge CSVs",
  description: "Put the rows of several CSV files into one, one after the other. Columns are matched by name, so their order can differ.",
  category: "data",
  tags: ["csv", "merge", "combine", "join", "append", "stack", "concat", "together", "excel", "monthly"],
  input: { type: "csv", multiple: true, together: true, min: 1, max: 500 },
  output: { type: "csv" },
  params: {
    type: "object",
    properties: {
      columns: { type: "string", enum: ["same", "all"], default: "same", description: "Columns" },
      source: { type: "boolean", default: false, description: "Add a column with each row's file name" },
      delimiter: delimiterParam,
      output: { type: "string", enum: ["same", ...Object.keys(DELIMITERS)], default: "same", description: "Write with" },
    },
  },
  limits: { desktopMB: 300, mobileMB: 40 },
  runtimes: ["browser", "node"],
  examples: ["data csv-merge january.csv february.csv march.csv", "data csv-merge --source january.csv february.csv"],
};

const norm = (h) => h.trim().toLowerCase();

/**
 * Where each column of `cols` goes in `head`: the same name, else the same name in
 * other letter case or spacing. Two columns never share a place ("Amount", "amount").
 */
function match(cols, head) {
  const place = cols.map((c) => head.indexOf(c));
  const used = new Set(place);
  cols.forEach((c, k) => {
    if (place[k] >= 0) return;
    place[k] = head.findIndex((h, j) => !used.has(j) && norm(h) === norm(c));
    used.add(place[k]);
  });
  return { place, extra: cols.filter((_, k) => place[k] < 0), missing: head.filter((_, j) => !used.has(j)) };
}

/** A name that isn't a column yet: "file", "file_2"… */
function freeName(head, want) {
  const taken = new Set(head.map(norm));
  let name = want;
  for (let i = 2; taken.has(name); i++) name = `${want}_${i}`;
  return name;
}

export function run(inputs, params = {}, ctx) {
  const files = [inputs].flat().map((input, i) => {
    const name = ctx?.inputNames?.[i] ?? `File ${i + 1}`;
    try {
      return { name, ...readTable(input, params, ctx) };
    } catch (e) {
      throw fail("BAD_INPUT", `${name}: ${e.message}`, e.hint);
    }
  });
  if (!files.length) throw fail("BAD_INPUT", "There are no files to merge.", "Give two or more CSV files.");
  const [first] = files;
  const head = [...first.head];
  for (const f of files.slice(1)) {
    const { extra, missing } = match(f.head, head);
    if (params.columns === "all") head.push(...extra);
    else if (missing.length || extra.length) {
      const how = [missing.length && `it has no ${missing.join(", ")}`, extra.length && `it also has ${extra.join(", ")}`].filter(Boolean).join(", and ");
      throw fail("BAD_INPUT", `${f.name} has different columns from ${first.name}: ${how}.`, 'Leave it out, or keep every column (columns: "all") with blanks where a file has none.');
    }
  }
  const source = params.source ? freeName(head, "file") : null;
  const rows = files.flatMap((f) => {
    const { place } = match(f.head, head);
    return f.rows.map((r) => {
      const out = Array(head.length).fill("");
      place.forEach((j, k) => (out[j] = r[k] ?? ""));
      return source ? [f.name, ...out] : out;
    });
  });
  return toCsv(source ? [source, ...head] : head, rows, params.output && params.output !== "same" ? DELIMITERS[params.output] : first.delim);
}
