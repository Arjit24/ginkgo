// sql.from-csv — CSV → CREATE TABLE (types worked out from the data) + INSERT statements.
import { fail } from "../../errors.js";
import { readTable, delimiterParam } from "../data/csv.js";
import { caseName } from "../shared.js";
import { safeName, DIALECT_NAMES } from "./lex.js";

export const manifest = {
  id: "sql.from-csv",
  title: "CSV to SQL",
  description: "Turn a CSV into a CREATE TABLE with column types worked out from the data, plus INSERT statements, for the database you use.",
  category: "sql",
  tags: ["sql", "csv", "insert", "create table", "ddl", "import", "load", "seed", "schema", "types", "postgres", "mysql", "sql server", "sqlite"],
  input: { type: "csv" },
  output: { type: "sql" },
  params: {
    type: "object",
    properties: {
      dialect: { type: "string", enum: DIALECT_NAMES, default: "postgres", description: "Database" },
      table: { type: "string", default: "", maxLength: 128, description: "Table name", placeholder: "from the file name" },
      names: { type: "string", enum: ["snake", "keep"], default: "snake", description: "Column names" },
      create: { type: "boolean", default: true, description: "CREATE TABLE" },
      drop: { type: "boolean", default: false, description: "DROP TABLE first" },
      inserts: { type: "boolean", default: true, description: "INSERT rows" },
      batch: { type: "integer", minimum: 1, maximum: 1000, default: 100, description: "Rows per INSERT" },
      delimiter: delimiterParam,
    },
  },
  limits: { desktopMB: 100, mobileMB: 20 },
  runtimes: ["browser", "node"],
  examples: ["sql from-csv sales.csv --dialect mysql", "sql from-csv people.csv --table staff --inserts false", "data csv-clean | sql from-csv --dialect sqlite"],
};

const INT = /^[+-]?(0|[1-9]\d*)$/;
const DEC = /^[+-]?(0|[1-9]\d*)?\.\d+$|^[+-]?(0|[1-9]\d*)\.\d*$/;
const FLOAT = /^[+-]?(\d+\.?\d*|\.\d+)[eE][+-]?\d+$/;
const BOOL = /^(true|false)$/i;
const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const STAMP = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])[ T]([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?$/;

/** Work out one column's kind from its non-empty cells. */
export function inferColumn(cells) {
  const vals = cells.filter((c) => c !== "");
  const info = { kind: "text", nullable: vals.length < cells.length, maxLen: 0, precision: 0, scale: 0, big: false };
  for (const v of cells) info.maxLen = Math.max(info.maxLen, [...v].length);
  if (!vals.length) return info;
  const all = (re) => vals.every((v) => re.test(v));
  if (all(INT)) {
    info.kind = "int";
    info.big = vals.some((v) => Math.abs(Number(v)) > 2147483647);
  } else if (vals.every((v) => INT.test(v) || DEC.test(v))) {
    info.kind = "decimal";
    for (const v of vals) {
      const [i, f = ""] = v.replace(/^[+-]/, "").split(".");
      info.scale = Math.max(info.scale, f.length);
      info.precision = Math.max(info.precision, i.replace(/^0+(?=.)/, "").length);
    }
    info.precision += info.scale;
    if (info.precision > 38) info.kind = "float";
  } else if (vals.every((v) => INT.test(v) || DEC.test(v) || FLOAT.test(v))) info.kind = "float";
  else if (all(BOOL)) info.kind = "bool";
  else if (all(DATE)) info.kind = "date";
  else if (all(STAMP) || vals.every((v) => DATE.test(v) || STAMP.test(v))) info.kind = "timestamp";
  return info;
}

// Column type per database.
const roundLen = (n) => [10, 20, 50, 100, 255, 500, 1000, 2000, 4000].find((x) => x >= n) ?? n;
const TYPE = {
  postgres: { int: (c) => (c.big ? "BIGINT" : "INTEGER"), decimal: (c) => `NUMERIC(${c.precision}, ${c.scale})`, float: () => "DOUBLE PRECISION", bool: () => "BOOLEAN", date: () => "DATE", timestamp: () => "TIMESTAMP", text: () => "TEXT" },
  mysql: { int: (c) => (c.big ? "BIGINT" : "INT"), decimal: (c) => `DECIMAL(${c.precision}, ${c.scale})`, float: () => "DOUBLE", bool: () => "BOOLEAN", date: () => "DATE", timestamp: () => "DATETIME", text: (c) => (c.maxLen > 255 ? "TEXT" : `VARCHAR(${roundLen(c.maxLen || 1)})`) },
  sqlserver: { int: (c) => (c.big ? "BIGINT" : "INT"), decimal: (c) => `DECIMAL(${c.precision}, ${c.scale})`, float: () => "FLOAT", bool: () => "BIT", date: () => "DATE", timestamp: () => "DATETIME2", text: (c) => (c.maxLen > 4000 ? "NVARCHAR(MAX)" : `NVARCHAR(${roundLen(c.maxLen || 1)})`) },
  sqlite: { int: () => "INTEGER", decimal: () => "REAL", float: () => "REAL", bool: () => "INTEGER", date: () => "TEXT", timestamp: () => "TEXT", text: () => "TEXT" },
  snowflake: { int: () => "INTEGER", decimal: (c) => `NUMBER(${c.precision}, ${c.scale})`, float: () => "FLOAT", bool: () => "BOOLEAN", date: () => "DATE", timestamp: () => "TIMESTAMP_NTZ", text: () => "VARCHAR" },
  bigquery: { int: () => "INT64", decimal: () => "NUMERIC", float: () => "FLOAT64", bool: () => "BOOL", date: () => "DATE", timestamp: () => "TIMESTAMP", text: () => "STRING" },
  oracle: { int: (c) => (c.big ? "NUMBER(19)" : "NUMBER(10)"), decimal: (c) => `NUMBER(${c.precision}, ${c.scale})`, float: () => "BINARY_DOUBLE", bool: () => "NUMBER(1)", date: () => "DATE", timestamp: () => "TIMESTAMP", text: (c) => (c.maxLen > 4000 ? "CLOB" : `VARCHAR2(${roundLen(c.maxLen || 1)} CHAR)`) },
  ansi: { int: (c) => (c.big ? "BIGINT" : "INTEGER"), decimal: (c) => `DECIMAL(${c.precision}, ${c.scale})`, float: () => "DOUBLE PRECISION", bool: () => "BOOLEAN", date: () => "DATE", timestamp: () => "TIMESTAMP", text: (c) => `VARCHAR(${roundLen(c.maxLen || 1)})` },
};
export const columnType = (info, dialect) => TYPE[dialect][info.kind](info);

/** One cell as a SQL literal for a column kind. */
export function literal(v, info, dialect) {
  if (v === "") return "NULL";
  switch (info.kind) {
    case "int":
    case "decimal":
    case "float":
      return v.replace(/^\+/, "");
    case "bool": {
      const t = /^true$/i.test(v);
      return ["sqlserver", "sqlite", "oracle"].includes(dialect) ? (t ? "1" : "0") : t ? "TRUE" : "FALSE";
    }
    case "date":
      return dialect === "oracle" ? `DATE '${v}'` : `'${v}'`;
    case "timestamp":
    {
      // Oracle and MySQL want "YYYY-MM-DD HH:MM:SS" without a time zone
      if (dialect !== "oracle" && dialect !== "mysql") return `'${v}'`;
      let s = v.replace("T", " ").replace(/(Z|[+-]\d{2}:?\d{2})$/, "");
      if (/ \d\d:\d\d$/.test(s)) s += ":00";
      return dialect === "oracle" ? `TIMESTAMP '${s}'` : `'${s}'`;
    }
    default:
      return text(v, dialect);
  }
}

function text(v, dialect) {
  let s = v.replace(/'/g, "''");
  if (dialect === "mysql") s = s.replace(/\\/g, "\\\\");
  if (dialect === "bigquery") s = s.replace(/\\/g, "\\\\").replace(/\r/g, "\\r").replace(/\n/g, "\\n");
  return (dialect === "sqlserver" && /[^\x00-\x7f]/.test(v) ? "N'" : "'") + s + "'";
}

/** "Sales 2024.csv" → "sales_2024" */
export function tableFromFile(name) {
  const stem = String(name ?? "").split(/[\\/]/).pop().replace(/\.[^.]+$/, "");
  const t = caseName(stem, "snake");
  return t ? (/^\d/.test(t) ? `t_${t}` : t) : "";
}

export function run(input, p = {}, ctx) {
  const { dialect = "postgres", names = "snake", create = true, drop = false, inserts = true, batch = 100, delimiter = "auto" } = p;
  if (!create && !inserts && !drop) throw fail("BAD_PARAM", "Nothing to write: CREATE TABLE and INSERT are both off.", "Turn one of them on.");
  const { head, rows } = readTable(input, { delimiter }, ctx);
  const table = (p.table ?? "").trim() || tableFromFile(ctx?.inputNames?.[0]) || "data";
  const q = (n) => safeName(n, dialect);

  const seen = {};
  const cols = head.map((h, j) => {
    let n = names === "snake" ? caseName(h, "snake") : h.trim();
    if (!n) n = `column_${j + 1}`;
    if (/^\d/.test(n) && names === "snake") n = `c_${n}`;
    seen[n.toLowerCase()] = (seen[n.toLowerCase()] ?? 0) + 1;
    return seen[n.toLowerCase()] > 1 ? `${n}_${seen[n.toLowerCase()]}` : n;
  });
  const infos = cols.map((_, j) => inferColumn(rows.map((r) => r[j] ?? "")));
  const out = [`-- ${rows.length.toLocaleString("en-US")} row${rows.length === 1 ? "" : "s"}${ctx?.inputNames?.[0] ? ` from ${ctx.inputNames[0]}` : ""}`];

  if (drop) out.push(dialect === "oracle" ? `DROP TABLE ${q(table)};` : `DROP TABLE IF EXISTS ${q(table)};`);
  if (create) {
    const width = Math.max(...cols.map((c) => q(c).length));
    const defs = cols.map((c, j) => `  ${q(c).padEnd(width)} ${columnType(infos[j], dialect)}${infos[j].nullable || !rows.length ? "" : " NOT NULL"}`);
    out.push(`CREATE TABLE ${q(table)} (\n${defs.join(",\n")}\n);`);
  }
  if (inserts && rows.length) {
    const colList = `${q(table)} (${cols.map(q).join(", ")})`;
    const lit = (r) => `(${r.map((v, j) => literal(v ?? "", infos[j], dialect)).join(", ")})`;
    const block = [];
    const per = dialect === "oracle" ? 1 : dialect === "sqlserver" ? Math.min(batch, 1000) : batch;
    for (let i = 0; i < rows.length; i += per) {
      if (i % (per * 50) === 0) ctx?.progress?.(i / rows.length);
      const chunk = rows.slice(i, i + per);
      block.push(chunk.length === 1 ? `INSERT INTO ${colList} VALUES ${lit(chunk[0])};` : `INSERT INTO ${colList} VALUES\n  ${chunk.map(lit).join(",\n  ")};`);
    }
    out.push(block.join(per === 1 ? "\n" : "\n\n"));
  }
  return out.join("\n\n");
}
