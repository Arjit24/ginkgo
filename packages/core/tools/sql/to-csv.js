// sql.to-csv — INSERT statements (or a PostgreSQL COPY … FROM stdin block) → CSV.
import { fail } from "../../errors.js";
import { toText } from "../shared.js";
import { toCsv, DELIMITERS } from "../data/csv.js";
import { lex, phrases, needSql, isConstraintItem } from "./lex.js";

export const manifest = {
  id: "sql.to-csv",
  title: "SQL inserts to CSV",
  description: "Turn the INSERT statements in a SQL dump back into a CSV you can open in a spreadsheet. Also reads PostgreSQL COPY … FROM stdin blocks.",
  category: "sql",
  tags: ["sql", "csv", "insert", "dump", "export", "backup", "mysqldump", "pg_dump", "extract", "spreadsheet", "values"],
  input: { type: "sql" },
  output: { type: "csv" },
  params: {
    type: "object",
    properties: {
      table: { type: "string", default: "", maxLength: 200, description: "Table", placeholder: "the first one" },
      output: { type: "string", enum: Object.keys(DELIMITERS), default: "comma", description: "Write with" },
    },
  },
  limits: { desktopMB: 200, mobileMB: 30 },
  runtimes: ["browser", "node"],
  examples: ["sql to-csv dump.sql", "sql to-csv backup.sql --table customers -o customers.csv"],
};

const up = (t) => (t?.type === "word" ? t.value.toUpperCase() : "");
const isOp = (t, v) => t?.type === "op" && t.value === v;
const nameOf = (t) => (t.type === "qident" ? t.name : t.value);
const bare = (name) => name.split(".").pop().toLowerCase();

/** A '…' literal → its text. */
function unquote(v, backslash) {
  let s = v.replace(/^[NnEeBb]?'/, "").replace(/'$/, "");
  if (backslash || /^[Ee]'/.test(v)) {
    s = s.replace(/\\(.)/gs, (_, c) => ({ n: "\n", r: "\r", t: "\t", 0: "\0", Z: "\x1a" })[c] ?? c);
  }
  return s.replace(/''/g, "'");
}

/** Every table's columns and rows: Map(lower name → { name, head, rows }). */
export function readInserts(text, ctx) {
  const tables = new Map();
  const backslash = /\\'/.test(text) || /`/.test(text); // MySQL-style escapes
  const get = (name) => {
    const key = bare(name);
    if (!tables.has(key)) tables.set(key, { name, head: null, rows: [] });
    return tables.get(key);
  };

  // PostgreSQL COPY t (a, b) FROM stdin; … \.
  const copy = /^COPY\s+([^\s(]+)\s*(?:\(([^)]*)\))?\s+FROM\s+stdin[^;]*;\r?\n([\s\S]*?)^\\\.\s*$/gim;
  for (const m of text.matchAll(copy)) {
    const t = get(m[1].replace(/"/g, ""));
    if (m[2]) t.head ??= m[2].split(",").map((c) => c.trim().replace(/^"|"$/g, ""));
    for (const line of m[3].split(/\r?\n/)) {
      if (!line) continue;
      t.rows.push(line.split("\t").map((c) => (c === "\\N" ? "" : c.replace(/\\(.)/g, (_, x) => ({ n: "\n", r: "\r", t: "\t" })[x] ?? x))));
    }
  }

  const T = phrases(lex(text.replace(copy, ""), { backslash })).filter((t) => t.type !== "space" && t.type !== "comment");
  for (let i = 0; i < T.length; i++) {
    const w = up(T[i]);
    // CREATE TABLE t (col …) gives the column names when INSERTs have none
    if (/^CREATE .*TABLE/.test(w)) {
      let k = i + 1;
      const parts = [];
      while (T[k] && (T[k].type === "word" || T[k].type === "qident") && !isOp(T[k], "(")) { parts.push(nameOf(T[k])); k++; if (isOp(T[k], ".")) k++; else break; }
      if (!isOp(T[k], "(") || !parts.length) continue;
      const cols = [];
      let d = 0;
      let start = true;
      for (k++; k < T.length; k++) {
        if (isOp(T[k], "(")) d++;
        else if (isOp(T[k], ")")) { if (d-- === 0) break; }
        else if (d === 0 && isOp(T[k], ",")) { start = true; continue; }
        if (start && d === 0) {
          start = false;
          if (!isConstraintItem([T[k], T[k + 1]])) cols.push(nameOf(T[k]));
        }
      }
      const t = get(parts.join("."));
      t.ddl = cols;
      i = k;
      continue;
    }
    if (!/^(INSERT INTO|INSERT|REPLACE|REPLACE INTO|INSERT OVERWRITE)$/.test(w)) continue;
    let k = i + 1;
    while (/^(IGNORE|INTO|LOW_PRIORITY|DELAYED|HIGH_PRIORITY|TABLE)$/.test(up(T[k]))) k++;
    const parts = [];
    while (T[k] && (T[k].type === "word" || T[k].type === "qident")) {
      parts.push(nameOf(T[k]));
      if (isOp(T[k + 1], ".")) k += 2;
      else { k++; break; }
    }
    if (!parts.length) continue;
    const t = get(parts.join("."));
    let cols = null;
    if (isOp(T[k], "(")) {
      cols = [];
      for (k++; k < T.length && !isOp(T[k], ")"); k++) if (T[k].type === "word" || T[k].type === "qident") cols.push(nameOf(T[k]));
      k++;
    }
    if (up(T[k]) !== "VALUES" && up(T[k]) !== "VALUE") continue; // INSERT … SELECT
    if (cols) t.head ??= cols;
    k++;
    // ( v, v ), ( … ) …
    while (isOp(T[k], "(")) {
      const row = [];
      let cell = [];
      let d = 0;
      for (k++; k < T.length; k++) {
        const x = T[k];
        if (isOp(x, "(")) d++;
        if (isOp(x, ")") && d-- === 0) break;
        if (d === 0 && isOp(x, ",")) { row.push(cellText(cell, backslash)); cell = []; continue; }
        cell.push(x);
      }
      row.push(cellText(cell, backslash));
      t.rows.push(row);
      if (t.rows.length % 5000 === 0) ctx?.checkCancelled?.();
      k++;
      if (isOp(T[k], ",")) k++;
      else break;
    }
    i = k - 1;
  }
  return tables;
}

function cellText(toks, backslash) {
  if (!toks.length) return "";
  if (toks.length === 1) {
    const t = toks[0];
    if (t.type === "string") return /^[Xx]'/.test(t.value) ? t.value : unquote(t.value, backslash);
    if (up(t) === "NULL") return "";
    if (up(t) === "TRUE" || up(t) === "FALSE") return t.value.toLowerCase();
  }
  // -1, DATE '2024-01-01', NOW()…
  if (toks.length === 2 && toks[1].type === "string" && /^(DATE|TIMESTAMP|TIME)$/.test(up(toks[0]))) return unquote(toks[1].value, backslash);
  return toks.map((t) => t.value).join(toks.length === 2 && isOp(toks[0], "-") ? "" : " ").replace(/\s+([(),.])/g, "$1").replace(/([(.])\s+/g, "$1");
}

export function run(input, { table = "", output = "comma" } = {}, ctx) {
  const text = toText(input);
  needSql(text);
  const tables = readInserts(text, ctx);
  const withRows = [...tables.values()].filter((t) => t.rows.length);
  if (!withRows.length) throw fail("BAD_INPUT", "There are no INSERT … VALUES rows here.", "Paste INSERT statements or a SQL dump.");
  const want = table.trim();
  const t = want ? withRows.find((x) => x.name.toLowerCase() === want.toLowerCase() || bare(x.name) === bare(want)) : withRows[0];
  if (!t) throw fail("BAD_PARAM", `There are no rows for a table called "${want}".`, `Tables with rows: ${withRows.map((x) => x.name).join(", ")}.`);
  const width = Math.max(...t.rows.map((r) => r.length));
  const head = t.head ?? (t.ddl?.length === width ? t.ddl : Array.from({ length: width }, (_, j) => t.ddl?.[j] ?? `column${j + 1}`));
  return toCsv(head, t.rows.map((r) => (r.length < head.length ? [...r, ...Array(head.length - r.length).fill("")] : r)), DELIMITERS[output] ?? ",");
}
