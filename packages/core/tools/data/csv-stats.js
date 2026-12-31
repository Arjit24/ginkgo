// data.csv-stats — profile every column: type, missing values, unique values, numbers, top values.
import { readTable, toNumber, delimiterParam } from "./csv.js";

export const manifest = {
  id: "data.csv-stats",
  title: "CSV analytics",
  description: "Summarise every column of a CSV: type, missing and unique values, min, max, mean, median and the most common values.",
  category: "data",
  tags: ["csv", "analytics", "statistics", "stats", "profile", "summary", "describe", "mean", "median", "eda"],
  input: { type: "csv" },
  output: { type: "json" },
  params: {
    type: "object",
    properties: {
      top: { type: "integer", minimum: 0, maximum: 50, default: 5, description: "Top values" },
      delimiter: delimiterParam,
    },
  },
  limits: { desktopMB: 200, mobileMB: 30 },
  runtimes: ["browser", "node"],
  examples: ["data csv-stats sales.csv", "data csv-stats --top 10"],
};

const ISO_DATE = /^\d{4}-\d{2}(-\d{2})?([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const DMY = /^(\d{1,2})[/.](\d{1,2})[/.](\d{4})$/;
const BOOL = /^(true|false|yes|no)$/i;
const r6 = (x) => Number(x.toFixed(6));

const isDate = (v) => (ISO_DATE.test(v) && !Number.isNaN(Date.parse(v))) || (DMY.test(v) && +v.match(DMY)[1] <= 31 && +v.match(DMY)[2] <= 31);

/** The type that fits every non-empty value. */
export function inferType(values) {
  if (!values.length) return "empty";
  if (values.every((v) => !Number.isNaN(toNumber(v)))) return values.every((v) => Number.isInteger(toNumber(v))) ? "integer" : "number";
  if (values.every((v) => BOOL.test(v))) return "boolean";
  if (values.every(isDate)) return "date";
  return "text";
}

export function profileColumn(name, cells, top = 5) {
  const values = cells.map((c) => c.trim()).filter((c) => c !== "");
  const type = inferType(values);
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  const col = { name, type, count: values.length, missing: cells.length - values.length, unique: counts.size };
  if (type === "integer" || type === "number") {
    const nums = values.map(toNumber).sort((a, b) => a - b);
    const sum = nums.reduce((a, b) => a + b, 0);
    const mean = sum / nums.length;
    const mid = nums.length >> 1;
    Object.assign(col, {
      min: nums[0],
      max: nums.at(-1),
      sum: r6(sum),
      mean: r6(mean),
      median: nums.length % 2 ? nums[mid] : r6((nums[mid - 1] + nums[mid]) / 2),
      stdev: nums.length > 1 ? r6(Math.sqrt(nums.reduce((a, x) => a + (x - mean) ** 2, 0) / (nums.length - 1))) : 0,
    });
  } else if (type === "date" && values.every((v) => ISO_DATE.test(v))) {
    const sorted = [...values].sort();
    Object.assign(col, { earliest: sorted[0], latest: sorted.at(-1) });
  } else if (type === "text") {
    let shortest = Infinity;
    let longest = 0;
    for (const v of values) (shortest = Math.min(shortest, v.length)), (longest = Math.max(longest, v.length));
    Object.assign(col, { shortest, longest });
  }
  if (top) {
    col.top = [...counts]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, top)
      .map(([value, count]) => ({ value, count }));
  }
  return col;
}

export function profile(head, rows, top = 5) {
  return {
    rows: rows.length,
    columns: head.length,
    duplicateRows: rows.length - new Set(rows.map((row) => JSON.stringify(row))).size,
    fields: head.map((name, j) => profileColumn(name, rows.map((row) => row[j] ?? ""), top)),
  };
}

export function run(input, { top = 5, ...params } = {}, ctx) {
  const { head, rows } = readTable(input, params, ctx);
  return JSON.stringify(profile(head, rows, top), null, 2);
}
