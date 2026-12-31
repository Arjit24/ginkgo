// sql.schema-diff — compare two schemas (CREATE TABLE / CREATE INDEX scripts) and write
// the ALTER statements that turn the first into the second.
import { fail } from "../../errors.js";
import { toText } from "../shared.js";
import { lex, phrases, statements, join, safeName, DIALECTS, isConstraintItem } from "./lex.js";

const NAMES = Object.keys(DIALECTS).filter((d) => d !== "ansi");

export const manifest = {
  id: "sql.schema-diff",
  title: "SQL schema diff",
  description: "Compare two schemas (CREATE TABLE scripts) and get the ALTER TABLE statements that turn the old one into the new one: new tables and columns, type, NULL and default changes, indexes.",
  category: "sql",
  tags: ["sql", "schema", "diff", "compare", "migration", "alter table", "ddl", "database", "changes", "upgrade"],
  input: { type: "sql", multiple: true, min: 2, max: 2 },
  output: { type: "sql" },
  params: {
    type: "object",
    properties: {
      dialect: { type: "string", enum: NAMES, default: "postgres", description: "Database" },
      drops: { type: "string", enum: ["comment", "include", "skip"], default: "comment", description: "Drops" },
    },
  },
  limits: { desktopMB: 10, mobileMB: 3 },
  runtimes: ["browser", "node"],
  examples: ["sql schema-diff old.sql new.sql", "sql schema-diff v1.sql v2.sql --dialect mysql --drops include"],
};

const up = (t) => (t?.type === "word" ? t.value.toUpperCase() : "");
const isOp = (t, v) => t?.type === "op" && t.value === v;
const nameOf = (t) => (t.type === "qident" ? t.name : t.value);
const key = (s) => s.toLowerCase();
const CONSTRAINT_START = /^(NOT NULL|NULL|DEFAULT|PRIMARY KEY|UNIQUE|REFERENCES|CHECK|CONSTRAINT|AUTO_INCREMENT|AUTOINCREMENT|IDENTITY|GENERATED|COLLATE|COMMENT|ON|CHARACTER SET)$/;
const ALIAS = { INTEGER: "INT", INT4: "INT", BOOL: "BOOLEAN", "CHARACTER VARYING": "VARCHAR", INT8: "BIGINT", FLOAT8: "DOUBLE PRECISION", DECIMAL: "NUMERIC", TIMESTAMPTZ: "TIMESTAMP WITH TIME ZONE" };
const normType = (t) => {
  const s = t.toUpperCase().replace(/\s+/g, " ").replace(/\s*([(),])\s*/g, "$1").trim();
  const m = s.match(/^([A-Z ]+?)(\(.*\))?$/);
  return m ? (ALIAS[m[1]] ?? m[1]) + (m[2] ?? "") : s;
};

/** Read a schema script: Map(table key → { name, cols: Map, order: [], pk, sql }), plus indexes. */
export function readSchema(text) {
  const tables = new Map();
  const indexes = new Map();
  for (const st of statements(phrases(lex(text)))) {
    const T = st.filter((t) => t.type !== "space" && t.type !== "comment");
    const w = up(T[0]);
    if (/^CREATE( OR REPLACE)?( TEMP| TEMPORARY)? TABLE/.test(w) || w === "CREATE TABLE IF NOT EXISTS") {
      let k = 1;
      const parts = [];
      while (T[k] && (T[k].type === "word" || T[k].type === "qident")) {
        parts.push(nameOf(T[k]));
        if (isOp(T[k + 1], ".")) k += 2;
        else { k++; break; }
      }
      if (!isOp(T[k], "(")) continue;
      const name = parts.join(".");
      const tbl = { name, cols: new Map(), order: [], pk: [], sql: join(st).trim() };
      // split items
      let d = 0;
      let item = [];
      const items = [];
      for (k++; k < T.length; k++) {
        if (isOp(T[k], "(")) d++;
        if (isOp(T[k], ")")) { if (d-- === 0) break; }
        if (d === 0 && isOp(T[k], ",")) { items.push(item); item = []; continue; }
        item.push(T[k]);
      }
      if (item.length) items.push(item);
      for (const it of items) {
        const head = up(it[0]);
        // table constraints; a column called key or unique is still a column
        if (isConstraintItem(it)) {
          if (/^(PRIMARY KEY|CONSTRAINT)$/.test(head) && it.some((t) => up(t) === "PRIMARY KEY")) {
            const open = it.findIndex((t) => isOp(t, "("));
            tbl.pk = it.slice(open + 1).filter((t) => t.type === "word" || t.type === "qident").map(nameOf);
          }
          continue;
        }
        const col = { name: nameOf(it[0]), type: "", notNull: false, default: null, pk: false, def: "" };
        let j = 1;
        const typeToks = [];
        let pd = 0;
        for (; j < it.length; j++) {
          if (isOp(it[j], "(")) pd++;
          if (isOp(it[j], ")")) pd--;
          if (pd === 0 && CONSTRAINT_START.test(up(it[j]))) break;
          typeToks.push(it[j].value);
        }
        col.type = typeToks.join(" ").replace(/\s*([(),])\s*/g, "$1").replace(/,/g, ", ");
        const rest = it.slice(j);
        col.notNull = rest.some((t) => up(t) === "NOT NULL" || up(t) === "PRIMARY KEY");
        col.pk = rest.some((t) => up(t) === "PRIMARY KEY");
        const di = rest.findIndex((t) => up(t) === "DEFAULT");
        if (di >= 0) {
          const dv = [];
          let dd = 0;
          for (let x = di + 1; x < rest.length; x++) {
            if (isOp(rest[x], "(")) dd++;
            if (isOp(rest[x], ")")) dd--;
            if (dd === 0 && x > di + 1 && CONSTRAINT_START.test(up(rest[x]))) break;
            dv.push(rest[x].value);
          }
          col.default = dv.join(" ").replace(/\s*([()])\s*/g, "$1");
        }
        col.def = it.map((t) => t.value).join(" ").replace(/\s+([),.])/g, "$1").replace(/([(.])\s+/g, "$1").replace(/([\w"`\]])\s+\(/g, "$1(");
        tbl.cols.set(key(col.name), col);
        tbl.order.push(key(col.name));
      }
      if (!tbl.pk.length) tbl.pk = tbl.order.filter((c) => tbl.cols.get(c).pk).map((c) => tbl.cols.get(c).name);
      for (const c of tbl.pk) if (tbl.cols.has(key(c))) tbl.cols.get(key(c)).notNull = true; // key columns are NOT NULL
      tables.set(key(name), tbl);
    } else if (/^CREATE( UNIQUE)? INDEX/.test(w) || (w === "CREATE" && /^(UNIQUE|INDEX)$/.test(up(T[1])))) {
      const on = T.findIndex((t) => up(t) === "ON");
      const nameTok = T.slice(0, on).reverse().find((t) => (t.type === "word" || t.type === "qident") && !/^(CREATE|UNIQUE|INDEX|IF|NOT|EXISTS|CONCURRENTLY|IF NOT EXISTS)$/.test(up(t)));
      if (!nameTok) continue;
      const tableTok = T[on + 1];
      indexes.set(key(nameOf(nameTok)), { name: nameOf(nameTok), table: tableTok ? nameOf(tableTok) : "", sql: join(st).trim().replace(/\s+/g, " ") });
    }
  }
  return { tables, indexes };
}

export function schemaDiff(before, after, { dialect = "postgres", drops = "comment" } = {}) {
  const A = readSchema(before);
  const B = readSchema(after);
  if (!A.tables.size && !B.tables.size) throw fail("BAD_INPUT", "There are no CREATE TABLE statements to compare.", "Give two schema scripts, old first.");
  const q = (n) => n.split(".").map((p) => safeName(p, dialect)).join(".");
  const out = [];
  const notes = [];
  const drop = (sql) => {
    if (drops === "include") out.push(sql);
    else if (drops === "comment") out.push(`-- ${sql}  (drops data: remove the -- to run)`);
  };
  const alter = (t, rest) => `ALTER TABLE ${q(t)} ${rest};`;

  for (const [k, tb] of B.tables) {
    const ta = A.tables.get(k);
    if (!ta) { out.push(tb.sql.replace(/;?\s*$/, ";")); continue; }
    const added = tb.order.filter((c) => !ta.cols.has(c));
    const removed = ta.order.filter((c) => !tb.cols.has(c));
    for (const c of added) {
      const col = tb.cols.get(c);
      const def = col.def;
      if (dialect === "sqlserver") out.push(alter(tb.name, `ADD ${def}`));
      else if (dialect === "oracle") out.push(alter(tb.name, `ADD (${def})`));
      else out.push(alter(tb.name, `ADD COLUMN ${def}`));
      if (col.notNull && col.default == null && !col.pk) notes.push(`${tb.name}.${col.name} is NOT NULL with no DEFAULT: adding it fails if the table has rows.`);
      // possible rename
      const twin = removed.find((r) => normType(ta.cols.get(r).type) === normType(col.type));
      if (twin) notes.push(`${tb.name}: was "${ta.cols.get(twin).name}" renamed to "${col.name}"? If so, use RENAME COLUMN instead of drop + add to keep the data.`);
    }
    for (const c of removed) drop(alter(ta.name, `DROP COLUMN ${q(ta.cols.get(c).name)}`));
    for (const c of tb.order) {
      const a = ta.cols.get(c);
      const b = tb.cols.get(c);
      if (!a) continue;
      const col = q(b.name);
      const typeChanged = normType(a.type) !== normType(b.type);
      const nullChanged = a.notNull !== b.notNull;
      const defChanged = (a.default ?? "") !== (b.default ?? "");
      if (!typeChanged && !nullChanged && !defChanged) continue;
      switch (dialect) {
        case "mysql":
          out.push(alter(tb.name, `MODIFY COLUMN ${b.def}`));
          break;
        case "oracle": {
          const bits = [];
          if (typeChanged) bits.push(b.type);
          if (defChanged) bits.push(`DEFAULT ${b.default ?? "NULL"}`);
          if (nullChanged) bits.push(b.notNull ? "NOT NULL" : "NULL");
          out.push(alter(tb.name, `MODIFY (${col} ${bits.join(" ")})`));
          break;
        }
        case "sqlserver":
          if (typeChanged || nullChanged) out.push(alter(tb.name, `ALTER COLUMN ${col} ${b.type} ${b.notNull ? "NOT NULL" : "NULL"}`));
          if (defChanged) notes.push(`${tb.name}.${b.name}: SQL Server defaults are named constraints; drop the old one and ADD DEFAULT ${b.default ?? "NULL"} FOR ${b.name}.`);
          break;
        case "sqlite":
          notes.push(`${tb.name}.${b.name} changed (${[typeChanged && "type", nullChanged && "NULL", defChanged && "default"].filter(Boolean).join(", ")}): SQLite can't alter a column; rebuild the table.`);
          break;
        default: {
          // postgres, snowflake, bigquery
          const setType = dialect === "postgres" ? "TYPE" : "SET DATA TYPE";
          if (typeChanged) out.push(alter(tb.name, `ALTER COLUMN ${col} ${setType} ${b.type}`));
          if (nullChanged) {
            if (dialect === "bigquery" && b.notNull) notes.push(`${tb.name}.${b.name}: BigQuery can't add NOT NULL to an existing column.`);
            else out.push(alter(tb.name, `ALTER COLUMN ${col} ${b.notNull ? "SET" : "DROP"} NOT NULL`));
          }
          if (defChanged) out.push(alter(tb.name, b.default == null ? `ALTER COLUMN ${col} DROP DEFAULT` : `ALTER COLUMN ${col} SET DEFAULT ${b.default}`));
        }
      }
    }
    if (ta.pk.join(",").toLowerCase() !== tb.pk.join(",").toLowerCase() && (ta.pk.length || tb.pk.length)) {
      notes.push(`${tb.name}: primary key changed from (${ta.pk.join(", ") || "none"}) to (${tb.pk.join(", ") || "none"}).`);
    }
  }
  for (const [k, ta] of A.tables) if (!B.tables.has(k)) drop(`DROP TABLE ${q(ta.name)};`);

  for (const [k, ib] of B.indexes) {
    const ia = A.indexes.get(k);
    if (ia && ia.sql.toLowerCase() === ib.sql.toLowerCase()) continue;
    if (ia) out.push(dropIndex(ia, dialect, q));
    out.push(ib.sql.replace(/;?$/, ";"));
  }
  for (const [k, ia] of A.indexes) if (!B.indexes.has(k)) out.push(dropIndex(ia, dialect, q));

  if (!out.length && !notes.length) return "-- No differences.";
  return [...(notes.length ? ["-- Check:", ...notes.map((n) => `--   ${n}`), ""] : []), ...out].join("\n");
}

function dropIndex(ix, dialect, q) {
  if (dialect === "mysql" || dialect === "sqlserver") return `DROP INDEX ${q(ix.name)} ON ${q(ix.table)};`;
  return `DROP INDEX ${q(ix.name)};`;
}

export function run(input, params) {
  const list = Array.isArray(input) ? input : [input];
  if (list.length !== 2) throw fail("BAD_INPUT", "Give two schemas: the old one first, then the new one.");
  return schemaDiff(toText(list[0]), toText(list[1]), params);
}
