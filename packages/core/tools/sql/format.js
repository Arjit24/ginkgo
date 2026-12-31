// sql.format — pretty-print or minify SQL in any dialect.
import { lex, phrases, KEYWORDS, FUNCTIONS, TYPES, keywordAsName, needSql } from "./lex.js";
import { toText } from "../shared.js";

export const manifest = {
  id: "sql.format",
  title: "SQL formatter",
  description: "Make SQL readable: one clause per line, indented subqueries and CTEs, consistent keyword case. Or squeeze it onto one line.",
  category: "sql",
  tags: ["sql", "format", "beautify", "pretty", "prettify", "indent", "minify", "query", "postgres", "mysql", "snowflake", "bigquery", "dbt"],
  input: { type: "sql" },
  output: { type: "sql" },
  params: {
    type: "object",
    properties: {
      keywords: { type: "string", enum: ["upper", "lower", "keep"], default: "upper", description: "Keywords" },
      indent: { type: "string", enum: ["2", "4", "tab"], default: "2", description: "Indent" },
      commas: { type: "string", enum: ["end", "start"], default: "end", description: "Commas" },
      style: { type: "string", enum: ["pretty", "one-line"], default: "pretty", description: "Layout" },
    },
  },
  limits: { desktopMB: 20, mobileMB: 5 },
  runtimes: ["browser", "node"],
  examples: ["sql format query.sql", "sql format --keywords lower --commas start", "sql format --style one-line"],
};

const up = (t) => t.value.toUpperCase();
const isOp = (t, v) => t?.type === "op" && t.value === v;
const isWord = (t, ...v) => t?.type === "word" && (v.length === 0 || v.includes(up(t)));
const WORDISH = new Set(["word", "number", "qident", "string", "param", "jinja"]);

// Clause words that start a new line at the current level.
const CLAUSE = new Set([
  "SELECT", "SELECT DISTINCT", "SELECT ALL", "FROM", "WHERE", "GROUP BY", "HAVING", "ORDER BY", "LIMIT", "OFFSET", "FETCH FIRST", "FETCH NEXT",
  "QUALIFY", "WINDOW", "WITH", "WITH RECURSIVE", "INSERT INTO", "INSERT OVERWRITE", "VALUES", "UPDATE", "DELETE FROM", "RETURNING",
  "MERGE INTO", "ON CONFLICT", "WHEN MATCHED", "WHEN NOT MATCHED", "CREATE TABLE", "CREATE TABLE IF NOT EXISTS", "CREATE OR REPLACE TABLE",
  "CREATE TEMPORARY TABLE", "CREATE TEMP TABLE", "CREATE VIEW", "CREATE OR REPLACE VIEW", "CREATE MATERIALIZED VIEW", "ALTER TABLE",
  "DROP TABLE", "DROP TABLE IF EXISTS", "DROP VIEW", "DROP VIEW IF EXISTS", "TRUNCATE",
]);
const SET_OPS = new Set(["UNION", "UNION ALL", "UNION DISTINCT", "INTERSECT", "EXCEPT", "MINUS"]);
const LIST_CLAUSE = new Set(["SELECT", "SELECT DISTINCT", "SELECT ALL", "SET", "VALUES"]);
const BOOL_CLAUSE = new Set(["WHERE", "HAVING", "ON", "QUALIFY", "WHEN"]);
const isJoin = (w) => /(^|\s)(JOIN|APPLY)$/.test(w);
const isCreateTable = (w) => /^CREATE .*TABLE/.test(w);
// Keywords written like functions: CAST(x AS INT), VARCHAR(20)…
// Keywords that are values, so a "-" after them is subtraction.
const VALUE_WORDS = new Set(["CURRENT_DATE", "CURRENT_TIME", "CURRENT_TIMESTAMP", "CURRENT_USER", "NULL", "TRUE", "FALSE", "END"]);
const TIGHT_PAREN = new Set(["CAST", "TRY_CAST", "CHAR", "VARCHAR", "NVARCHAR", "VARCHAR2", "NCHAR", "DECIMAL", "NUMERIC", "FLOAT", "CHARACTER",
  "TIMESTAMP", "ROW", "IF", "BINARY", "DATETIME2", "INTERVAL"]);

/** Change a word's case if it's a keyword (or a function name followed by "("). */
function casedWord(t, prev, next, mode) {
  if (mode === "keep" || t.type !== "word") return t.value;
  if (isOp(prev, ".") || isOp(next, ".")) return t.value; // table.column — a name
  if (isWord(prev, "AS") && !TYPES.has(up(t)) && !isOp(next, "(")) return t.value; // an alias
  if (keywordAsName(prev, t, next)) return t.value; // select order, date from t
  const parts = t.value.split(" ");
  const kw = t.phrase || KEYWORDS.has(parts[0].toUpperCase()) || (FUNCTIONS.has(up(t)) && isOp(next, "("));
  if (!kw) return t.value;
  const v = parts.join(" ");
  return mode === "upper" ? v.toUpperCase() : v.toLowerCase();
}

function needSpace(a, b, before) {
  if (!a) return false;
  if (b.type === "op" && [",", ";", ")", "]", ".", "::"].includes(b.value)) return false;
  if (a.type === "op" && ["(", "[", ".", "::"].includes(a.value)) return false;
  if (isOp(b, "[") && (a.type === "word" || a.type === "qident" || isOp(a, ")"))) return false;
  if (isOp(b, "(")) {
    if (a.type === "qident" || a.type === "param") return false;
    if ((a.type === "word" || a.type === "qident") && before?.type === "word" && /(^|\s)(INTO|TABLE|EXISTS|VIEW|ON)$/i.test(before.value) && !FUNCTIONS.has(up(a)))
      return true;
    if (a.type === "word") return a.phrase || (KEYWORDS.has(up(a)) && !FUNCTIONS.has(up(a)) && !TIGHT_PAREN.has(up(a)));
  }
  // unary minus/plus: "= -1", "(-1", ", -x"
  if (a.type === "op" && (a.value === "-" || a.value === "+") && (!before || (before.type === "op" && !")]".includes(before.value)) || (before.type === "word" && KEYWORDS.has(up(before)) && !VALUE_WORDS.has(up(before)))))
    return false;
  return true;
}

export function format(input, { keywords = "upper", indent = "2", commas = "end", style = "pretty" } = {}) {
  const text = toText(input);
  needSql(text);
  const tokens = phrases(lex(text));
  const ind = indent === "tab" ? "\t" : " ".repeat(Number(indent));
  // Does the list after a SELECT/SET/VALUES at token i have more than one item?
  const listHasComma = (i) => {
    let depth = 0;
    for (let k = i + 1; k < tokens.length; k++) {
      const t = tokens[k];
      if (isOp(t, "(")) depth++;
      else if (isOp(t, ")")) { if (--depth < 0) return false; }
      else if (depth === 0 && isOp(t, ",")) return true;
      else if (depth === 0 && (isOp(t, ";") || (t.type === "word" && (CLAUSE.has(up(t)) || SET_OPS.has(up(t)) || isJoin(up(t)))))) return false;
    }
    return false;
  };
  const sigNext = (i) => { for (let k = i + 1; k < tokens.length; k++) if (tokens[k].type !== "space" && tokens[k].type !== "comment") return tokens[k]; return null; };

  if (style === "one-line") {
    let out = "";
    let a = null;
    let b4 = null;
    for (let i = 0; i < tokens.length; i++) {
      let t = tokens[i];
      if (t.type === "space") continue;
      if (t.type === "comment") {
        if (/^(--|#)/.test(t.value)) t = { ...t, value: `/* ${t.value.replace(/^(--|#)\s?/, "").replace(/\*\//g, "* /").trim()} */` };
        else t = { ...t, value: t.value.replace(/\s*\n\s*/g, " ") };
      }
      const v = t.type === "word" ? casedWord(t, a, sigNext(i), keywords) : t.value;
      if (needSpace(a, t, b4) || (a && t.type === "comment") || (a?.type === "comment")) out += " ";
      out += v;
      b4 = a;
      a = t;
      if (isOp(t, ";")) a = null;
      if (isOp(t, ";")) out += "\n";
    }
    return out.trim();
  }

  // ---- pretty ----
  let out = "";
  let atStart = true;
  let lineLevel = 0;
  let pending = null; // level of a newline waiting to happen
  let blank = false;
  let leadComma = false;
  let prev = null;
  let before = null;
  let between = false;
  const frames = [{ kind: "top", base: 0, clause: null, cases: [] }];
  const frame = () => frames.at(-1);
  const block = () => frame().kind === "top" || frame().kind === "sub";

  const nl = (level) => { pending = level; };
  const flush = () => {
    if (pending === null) return;
    if (out) out = out.replace(/[ \t]+$/, "") + "\n" + (blank ? "\n" : "");
    out += ind.repeat(Math.max(0, pending));
    lineLevel = Math.max(0, pending);
    atStart = true;
    pending = null;
    blank = false;
  };
  const emit = (t, value = t.value) => {
    flush();
    if (leadComma) { out += ", "; leadComma = false; atStart = true; }
    if (!atStart && (needSpace(prev, t, before) || prev?.type === "comment")) out += " ";
    out += value;
    atStart = false;
    before = prev;
    prev = t;
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === "space") continue;
    const next = sigNext(i);
    const f = frame();

    if (t.type === "comment" || (t.type === "jinja" && /^\{[%#]/.test(t.value))) {
      const prevTok = tokens[i - 1];
      const ownLine = !out || (prevTok?.type === "space" && prevTok.value.includes("\n")) || t.type === "jinja";
      if (ownLine && !atStart) nl(lineLevel);
      emit(t);
      if (t.type === "jinja" || /^(--|#)/.test(t.value) || t.value.includes("\n")) nl(lineLevel);
      continue;
    }

    if (t.type === "word") {
      const w = up(t);
      const v = casedWord(t, prev, next, keywords);
      if (block()) {
        if (SET_OPS.has(w)) {
          nl(f.base); emit(t, v); nl(f.base);
          f.clause = w;
          continue;
        }
        const isSetClause = w === "SET" && f.clause === "UPDATE";
        if (CLAUSE.has(w) || isJoin(w) || isSetClause) {
          if (out) nl(f.base);
          emit(t, v);
          f.clause = isJoin(w) ? "JOIN" : w;
          between = false;
          if (LIST_CLAUSE.has(w)) {
            // keep TOP n / DISTINCT ON (…) beside SELECT
            if (isWord(next, "TOP")) {
              let k = i + 1;
              while (tokens[k].type === "space") k++;
              emit(tokens[k], casedWord(tokens[k], prev, sigNext(k), keywords));
              i = k;
              const n = sigNext(i);
              if (n && n.type === "number") { while (tokens[++k].type === "space"); emit(tokens[k]); i = k; }
            }
            if (listHasComma(i)) nl(f.base + 1);
          }
          continue;
        }
        if (w === "ON" && f.clause === "JOIN") {
          nl(f.base + 1); emit(t, v); f.clause = "ON";
          continue;
        }
        if ((w === "AND" || w === "OR") && BOOL_CLAUSE.has(f.clause) && !between && !f.cases.length) {
          nl(f.base + 1); emit(t, v);
          continue;
        }
        if (w === "CASE") {
          emit(t, v); f.cases.push(lineLevel);
          continue;
        }
        if (f.cases.length && (w === "WHEN" || w === "ELSE")) {
          nl(f.cases.at(-1) + 1); emit(t, v);
          continue;
        }
        if (f.cases.length && w === "END") {
          nl(f.cases.pop()); emit(t, v);
          continue;
        }
      }
      if (w === "BETWEEN" || w === "NOT BETWEEN") between = true;
      else if (w === "AND" && between) between = false;
      emit(t, v);
      continue;
    }

    if (t.type === "op") {
      if (t.value === "(") {
        if (isWord(next, "SELECT", "SELECT DISTINCT", "SELECT ALL", "WITH", "WITH RECURSIVE")) {
          emit(t);
          frames.push({ kind: "sub", base: lineLevel + 1, clause: null, cases: [] });
          nl(lineLevel + 1);
          continue;
        }
        if (block() && f.clause && isCreateTable(f.clause) && !f.sawParen) {
          f.sawParen = true;
          emit(t);
          frames.push({ kind: "ddl", base: lineLevel, clause: null, cases: [] });
          nl(lineLevel + 1);
          continue;
        }
        emit(t);
        frames.push({ kind: "inline", base: lineLevel, clause: null, cases: [] });
        continue;
      }
      if (t.value === ")") {
        const closing = frames.length > 1 ? frames.pop() : f;
        if (closing.kind === "sub") nl(closing.base - 1);
        else if (closing.kind === "ddl") nl(closing.base);
        emit(t);
        continue;
      }
      if (t.value === "," ) {
        let level = null;
        if (f.kind === "ddl") level = f.base + 1;
        else if (block() && !f.cases.length) {
          if (LIST_CLAUSE.has(f.clause)) level = f.base + 1;
          else if (f.clause === "WITH" || f.clause === "WITH RECURSIVE") level = f.base;
        }
        if (level === null) { emit(t); continue; }
        if (commas === "start") { nl(level); leadComma = true; prev = t; }
        else { emit(t); nl(level); }
        continue;
      }
      if (t.value === ";") {
        frames.length = 1;
        Object.assign(frames[0], { clause: null, cases: [], sawParen: false });
        pending = null;
        emit(t);
        nl(0);
        blank = true;
        between = false;
        prev = null;
        continue;
      }
    }
    emit(t);
  }
  return out.replace(/[ \t]+$/gm, "").trim();
}

export function run(input, params) {
  return format(input, params);
}
