// SQL on CSV: query one or more CSV files with SELECT. Engine: ./sql-engine.js.
import { fail } from "../../errors.js";
import { readTable, toCsv, delimiterParam, DELIMITERS } from "./csv.js";
import { execute, typed, fmt } from "./sql-engine.js";

export const manifest = {
  id: "data.sql",
  category: "data",
  title: "SQL on CSV",
  description: "Query CSV and Excel files with SQL: SELECT, WHERE, JOIN, GROUP BY, ORDER BY, WITH and subqueries. Tables are named after their files, or a workbook's sheets.",
  tags: ["sql", "query", "select", "join", "group by", "filter", "database", "csv", "excel", "xlsx"],
  input: { type: "csv", multiple: true, min: 1, max: 8 },
  output: { type: "csv" },
  params: {
    type: "object",
    properties: {
      query: {
        type: "string",
        default: "SELECT * FROM data LIMIT 100",
        description: "SELECT query. Each file is a table named after it (sales.csv → sales), also t1, t2…; the first is also data",
        placeholder: "SELECT region, SUM(amount) AS total FROM data GROUP BY region ORDER BY total DESC",
      },
      delimiter: delimiterParam,
      output: { type: "string", enum: ["same", ...Object.keys(DELIMITERS)], default: "same", description: "Write with" },
    },
  },
  limits: { desktopMB: 200, mobileMB: 40 },
  runtimes: ["browser", "node"],
  examples: [
    'data sql sales.csv --query "SELECT region, SUM(amount) AS total FROM sales GROUP BY region ORDER BY total DESC"',
    'data sql sales.csv --query "WITH t AS (SELECT region, SUM(amount) AS total FROM sales GROUP BY region) SELECT * FROM t WHERE total > (SELECT AVG(total) FROM t)"',
    'data sql orders.csv people.csv --query "SELECT p.name, COUNT(*) FROM orders o JOIN people p ON o.person_id = p.id GROUP BY p.name"',
  ],
};

/** "Sales 2024.csv" → ["sales_2024", "sales 2024"]; plus t1… and data for the first. */
export function tableNames(fileName, i) {
  const names = [];
  if (fileName) {
    const stem = String(fileName).split(/[\\/]/).pop().replace(/\.[^.]+$/, "").toLowerCase();
    const safe = stem.replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_+|_+$/g, "");
    if (safe) names.push(/^\d/.test(safe) ? `t_${safe}` : safe);
    if (stem && !names.includes(stem)) names.push(stem);
  }
  names.push(`t${i + 1}`);
  if (i === 0) names.push("data");
  return [...new Set(names)];
}

/** Inputs → engine tables. */
export function loadTables(input, { delimiter = "auto" } = {}, names = [], ctx) {
  const list = Array.isArray(input) ? input : [input];
  if (!list.length) throw fail("BAD_INPUT", "Give at least one CSV or Excel file.");
  return list.map((data, i) => {
    const { head, rows, delim } = readTable(data, { delimiter }, ctx);
    return { names: tableNames(names[i], i), head, rows: rows.map((r) => r.map(typed)), delim };
  });
}

export function run(input, p, ctx) {
  const tables = loadTables(input, p, ctx.inputNames, ctx);
  const { columns, rows } = execute(p.query, tables, ctx);
  const delim = p.output === "same" ? tables[0].delim : DELIMITERS[p.output];
  return toCsv(columns, rows.map((r) => r.map(fmt)), delim);
}
