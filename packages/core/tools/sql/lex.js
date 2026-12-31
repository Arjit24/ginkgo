// A forgiving SQL lexer shared by the SQL tools (format, case, dialect, dbt…).
// Unlike the strict engine in data/sql-engine.js it never throws: it reads any
// dialect (Postgres, MySQL, SQL Server, Snowflake, BigQuery, SQLite), keeps
// comments and dbt/Jinja blocks, and marks unfinished strings instead of failing.
//
// Token: { type, value, line }
//   type: "space" | "comment" | "string" | "qident" | "number" | "word" | "jinja" | "op" | "param"
//   qident tokens also carry { quote: '"' | '`' | '[', name } — the unquoted name.
//   word tokens that were merged from a phrase (GROUP BY, LEFT OUTER JOIN…) carry { phrase: true }.

import { fail } from "../../errors.js";
import { toText } from "../shared.js";

const OPS3 = ["->>", "#>>", "<=>", "!~*", "..."];
const OPS2 = ["<=", ">=", "<>", "!=", "||", "::", "->", "#>", "=>", ":=", "!~", "~*", "**", "<<", ">>", "&&", "@>", "<@", "+=", "-="];

/**
 * Split SQL text into tokens. Never throws.
 * opts.backslash: backslash escapes in '…' strings (MySQL, BigQuery).
 */
export function lex(input, opts = {}) {
  const s = toText(input);
  const out = [];
  let i = 0;
  let line = 1;
  const push = (type, start, extra) => {
    const value = s.slice(start, i);
    out.push({ type, value, line, ...extra });
    for (let k = 0; k < value.length; k++) if (value.charCodeAt(k) === 10) line++;
  };
  const lastSig = () => {
    for (let k = out.length - 1; k >= 0; k--) if (out[k].type !== "space" && out[k].type !== "comment") return out[k];
    return null;
  };

  while (i < s.length) {
    const c = s[i];
    const start = i;
    const two = s.slice(i, i + 2);

    if (/\s/.test(c)) {
      while (i < s.length && /\s/.test(s[i])) i++;
      push("space", start);
    } else if (two === "--" || (c === "#" && (i + 1 >= s.length || /\s/.test(s[i + 1])))) {
      // -- comment, or MySQL "# comment" (#temp tables and Postgres #> operators are not comments)
      while (i < s.length && s[i] !== "\n") i++;
      push("comment", start);
    } else if (two === "/*") {
      const end = s.indexOf("*/", i + 2);
      i = end < 0 ? s.length : end + 2;
      push("comment", start, end < 0 ? { open: true } : undefined);
    } else if (c === "{" && /[{%#]/.test(s[i + 1] ?? "")) {
      const close = { "{": "}}", "%": "%}", "#": "#}" }[s[i + 1]];
      const end = s.indexOf(close, i + 2);
      i = end < 0 ? s.length : end + 2;
      push("jinja", start, end < 0 ? { open: true } : undefined);
    } else if (c === "'" || /^[NnEeBbXxRr]'/.test(two) || /^[Uu]&'/.test(s.slice(i, i + 3))) {
      i = s.indexOf("'", i) + 1;
      const backslash = /^[Ee]/.test(c) || (opts.backslash && !/^[Rr]/.test(c));
      let closed = false;
      while (i < s.length) {
        if (backslash && s[i] === "\\") { i += 2; continue; }
        if (s[i] === "'") {
          if (s[i + 1] === "'") { i += 2; continue; }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      push("string", start, closed ? undefined : { open: true });
    } else if (c === "$" && /^\$([A-Za-z_]\w*)?\$/.test(s.slice(i))) {
      const tag = s.slice(i).match(/^\$([A-Za-z_]\w*)?\$/)[0];
      const end = s.indexOf(tag, i + tag.length);
      i = end < 0 ? s.length : end + tag.length;
      push("string", start, end < 0 ? { open: true, dollar: tag } : { dollar: tag });
    } else if (c === '"' || c === "`") {
      i++;
      let name = "";
      let closed = false;
      while (i < s.length) {
        if (s[i] === c) {
          if (s[i + 1] === c) { name += c; i += 2; continue; }
          i++;
          closed = true;
          break;
        }
        name += s[i++];
      }
      push("qident", start, { quote: c, name, ...(closed ? {} : { open: true }) });
    } else if (c === "[" && isBracketIdent(s, i, lastSig())) {
      const end = s.indexOf("]", i);
      i = end + 1;
      push("qident", start, { quote: "[", name: s.slice(start + 1, end) });
    } else if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(s[i + 1] ?? ""))) {
      if (/^0x[0-9a-f]/i.test(s.slice(i, i + 3))) {
        i += 2;
        while (/[0-9a-f]/i.test(s[i] ?? "")) i++;
      } else {
        while (/[0-9_]/.test(s[i] ?? "")) i++;
        if (s[i] === "." && s[i + 1] !== ".") { i++; while (/[0-9_]/.test(s[i] ?? "")) i++; }
        if (/[eE]/.test(s[i] ?? "") && /^[eE][+-]?[0-9]/.test(s.slice(i, i + 3))) { i += 2; while (/[0-9]/.test(s[i] ?? "")) i++; }
      }
      // 1abc is a word in MySQL; keep "1st_col" together
      if (/[\p{L}_]/u.test(s[i] ?? "")) {
        while (/[\p{L}\p{N}_$]/u.test(s[i] ?? "")) i++;
        push("word", start);
      } else push("number", start);
    } else if (/[\p{L}_@#]/u.test(c) || (c === "$" && /[\p{L}_]/u.test(s[i + 1] ?? ""))) {
      // words, @variables, @@globals, #temp tables, $vars
      i++;
      if (c === "@" && s[i] === "@") i++;
      while (i < s.length && /[\p{L}\p{N}_$#@]/u.test(s[i])) i++;
      push(c === "@" || c === "$" ? "param" : "word", start);
    } else if (c === "?" || (c === "$" && /[0-9]/.test(s[i + 1] ?? "")) || (c === ":" && /[\p{L}_]/u.test(s[i + 1] ?? "") && s[i - 1] !== ":")) {
      i++;
      while (/[\p{L}\p{N}_]/u.test(s[i] ?? "")) i++;
      push("param", start);
    } else {
      const three = s.slice(i, i + 3);
      i += OPS3.includes(three) ? 3 : OPS2.includes(two) ? 2 : 1;
      push("op", start);
    }
  }
  return out;
}

// [name] is a SQL Server quoted name; arr[1] and ARRAY[1,2] are subscripts.
function isBracketIdent(s, i, prev) {
  const m = s.slice(i).match(/^\[([^\]\n]*)\]/);
  if (!m || !m[1] || /^\s*[0-9:-]/.test(m[1])) return false;
  if (!prev) return true;
  if (prev.type === "op") return prev.value !== ")" && prev.value !== "]";
  if (prev.type === "number") return true; // SELECT TOP 10 [name]
  if (prev.type === "word") return KEYWORDS.has(prev.value.toUpperCase()) && prev.value.toUpperCase() !== "ARRAY";
  return false;
}

/** Tokens without spaces and comments. */
export const sig = (tokens) => tokens.filter((t) => t.type !== "space" && t.type !== "comment");

// Words treated as keywords when changing case or formatting. Kept to reserved
// and clause words: common column names (name, type, date, value, status…) are left out.
export const KEYWORDS = new Set(`
ADD ALL ALTER ANALYZE AND ANY ARRAY AS ASC AUTO_INCREMENT AUTOINCREMENT BEGIN BETWEEN BIGINT BINARY BIT BLOB BOOLEAN BOOL BOTH BY
CASCADE CASE CAST CHAR CHARACTER CHECK CLUSTER COLLATE COLUMN COMMENT COMMIT CONSTRAINT CREATE CROSS CURRENT_DATE CURRENT_TIME
CURRENT_TIMESTAMP CURRENT_USER DATABASE DATETIME DATETIME2 DECIMAL DECLARE DEFAULT DELETE DESC DISTINCT DOUBLE DROP ELSE END ESCAPE
EXCEPT EXEC EXECUTE EXISTS EXPLAIN FALSE FETCH FIRST FLOAT FOLLOWING FOR FOREIGN FROM FULL FUNCTION GENERATED GO GRANT GROUP HAVING
IDENTITY IF ILIKE IN INDEX INNER INSERT INT INTEGER INTERSECT INTERVAL INTO IS JOIN KEY LAST LATERAL LEADING LEFT LIKE LIMIT MATERIALIZED
MERGE MINUS NATURAL NCHAR NEXT NOT NOTNULL NULL NULLS NUMERIC NVARCHAR OF OFFSET ON ONLY OR ORDER OUTER OVER PARTITION PRECEDING PRECISION
PRIMARY PROCEDURE QUALIFY RANGE REAL RECURSIVE REFERENCES REGEXP RENAME REPLACE RETURNING RETURNS REVOKE RIGHT RLIKE ROLLBACK ROW ROWS
SCHEMA SELECT SERIAL BIGSERIAL SET SIMILAR SMALLINT TABLE TEMP TEMPORARY TEXT THEN TIES TIMESTAMP TIMESTAMPTZ TINYINT TO TOP TRAILING
TRANSACTION TRIGGER TRUE TRUNCATE UNBOUNDED UNION UNIQUE UNSIGNED UPDATE USE USING VALUES VARCHAR VARCHAR2 VARYING VIEW WHEN WHERE
WINDOW WITH WITHIN WITHOUT ZONE
`.trim().split(/\s+/));

// Common built-in functions: their case is changed with keywords when written as name(…).
export const FUNCTIONS = new Set(`
ABS AVG CEIL CEILING COALESCE CONCAT CONCAT_WS CONVERT COUNT DATE DATE_ADD DATE_DIFF DATE_FORMAT DATE_PART DATE_SUB DATE_TRUNC DATEADD
DATEDIFF DATEPART DAY DENSE_RANK EXTRACT FIRST_VALUE FLOOR FORMAT GETDATE GREATEST GROUP_CONCAT HOUR IFNULL IIF INSTR ISNULL JSON_EXTRACT
LAG LAST_VALUE LEAD LEAST LEFT LEN LENGTH LISTAGG LN LOG LOWER LPAD LTRIM MAX MEDIAN MIN MINUTE MOD MONTH NOW NTILE NULLIF NVL NVL2
PERCENTILE_CONT POSITION POWER RANK REGEXP_REPLACE REPLACE RIGHT ROUND ROW_NUMBER RPAD RTRIM SECOND SIGN SPLIT_PART SQRT STDDEV STDEV
STRFTIME STRING_AGG SUBSTR SUBSTRING SUM SYSDATE TO_CHAR TO_DATE TO_NUMBER TO_TIMESTAMP TRIM TRUNC TRY_CAST UPPER YEAR
`.trim().split(/\s+/));

// Type names (cased after AS in CAST; other words after AS are aliases).
export const TYPES = new Set(["INT", "INTEGER", "BIGINT", "SMALLINT", "TINYINT", "DECIMAL", "NUMERIC", "FLOAT", "REAL", "DOUBLE", "DOUBLE PRECISION",
  "VARCHAR", "NVARCHAR", "CHAR", "NCHAR", "TEXT", "DATE", "DATETIME", "DATETIME2", "TIMESTAMP", "TIMESTAMPTZ", "BOOLEAN", "BOOL", "BIT",
  "BINARY", "BLOB", "SIGNED", "UNSIGNED", "STRING", "INT64", "FLOAT64", "NUMBER", "VARCHAR2", "TIME", "JSON", "JSONB", "UUID", "BYTES",
  "CHARACTER VARYING", "SERIAL", "BIGSERIAL", "MONEY", "VARIANT", "CLOB", "NTEXT", "UNIQUEIDENTIFIER", "SMALLDATETIME", "DATETIMEOFFSET"]);

// Keywords that start an expression or are values: never column names.
const NEVER_NAME = new Set(["CASE", "NOT", "EXISTS", "DISTINCT", "ALL", "ANY", "INTERVAL", "NULL", "TRUE", "FALSE", "DEFAULT", "SELECT", "WITH",
  "VALUES", "CURRENT_DATE", "CURRENT_TIME", "CURRENT_TIMESTAMP", "CURRENT_USER", "ARRAY", "ROW", "CAST", "TRY_CAST", "PRIMARY", "FOREIGN",
  "CONSTRAINT", "UNIQUE", "CHECK", "INDEX", "LIKE", "IN", "IS", "BETWEEN", "AND", "OR", "ON", "AS", "BY", "FROM", "WHERE", "JOIN", "THEN", "ELSE", "WHEN", "END"]);
// What may come before a column name…
const NAME_AFTER = new Set(["SELECT", "WHERE", "BY", "AND", "OR", "ON", "SET", "HAVING", "THEN", "ELSE", "WHEN", "DISTINCT", "RETURNING", "NOT"]);
// …and after it.
const NAME_BEFORE = new Set(["FROM", "WHERE", "GROUP", "ORDER", "HAVING", "LIMIT", "UNION", "ASC", "DESC", "AND", "OR", "JOIN", "IS", "IN", "LIKE",
  "ILIKE", "BETWEEN", "NOT", "THEN", "WHEN", "ELSE", "END", "AS", "NULLS", "OFFSET", "LEFT", "RIGHT", "INNER", "FULL", "CROSS", "EXCEPT", "INTERSECT"]);
const NAME_OP_BEFORE = /^(,|\(|=|<|>|<=|>=|<>|!=|\+|-|\*|\/|%|\|\|)$/;
const NAME_OP_AFTER = /^(,|\)|;|=|<|>|<=|>=|<>|!=|\+|-|\*|\/|%|\|\||::)$/;

/**
 * Is this keyword token (order, date, key, text…) being used as a column name?
 * Judged from its neighbours: "select id, order, date from t" → yes; "order by 1" → no.
 */
export function keywordAsName(prev, t, next) {
  if (t?.type !== "word" || t.phrase) return false;
  const w = t.value.toUpperCase();
  if (!KEYWORDS.has(w) && !TYPES.has(w)) return false;
  if (NEVER_NAME.has(w) || !prev) return false;
  const pw = prev.type === "word" ? prev.value.toUpperCase() : "";
  if (pw === "AS") {
    // CAST(x AS DATE) is a type; "SELECT d AS date" is an alias
    return !(next?.type === "op" && /^[)(\[]$/.test(next.value));
  }
  const before = (prev.type === "op" && NAME_OP_BEFORE.test(prev.value)) || NAME_AFTER.has(pw) || /\s(BY|DISTINCT)$/.test(pw);
  if (!before) return false;
  if (!next) return true;
  if (next.type === "op") return NAME_OP_AFTER.test(next.value);
  if (next.type === "word") return NAME_BEFORE.has(next.value.toUpperCase().split(" ")[0]) || TYPES.has(next.value.toUpperCase());
  return false;
}

const CONSTRAINT_WORDS = new Set(["PRIMARY", "FOREIGN", "CONSTRAINT", "UNIQUE", "CHECK", "INDEX", "KEY", "FULLTEXT", "SPATIAL", "EXCLUDE", "PERIOD"]);

/**
 * Is one item of CREATE TABLE ( … ) a table constraint (PRIMARY KEY (id), KEY idx (a)…)
 * rather than a column? `item` is its tokens without spaces. "key TEXT" and
 * "unique BOOLEAN" are columns: a type follows the name.
 */
export function isConstraintItem(item) {
  const first = item[0];
  if (first?.type !== "word") return false;
  if (!CONSTRAINT_WORDS.has(first.value.toUpperCase().split(" ")[0])) return false;
  const second = item[1];
  if (first.phrase) return true; // PRIMARY KEY, FOREIGN KEY
  return !(second?.type === "word" && TYPES.has(second.value.toUpperCase()));
}

/** A LIMIT / TOP / OFFSET count: a number or a parameter ("LIMIT 10", "TOP (@n)"). */
export const isCount = (t) => t?.type === "number" || t?.type === "param" || (t?.type === "op" && t.value === "(");

export const isKeyword = (w) => KEYWORDS.has(String(w).toUpperCase());

// Multi-word keywords that act as one: merged by phrases() so tools can match them.
export const PHRASES = [
  "LEFT OUTER JOIN", "RIGHT OUTER JOIN", "FULL OUTER JOIN", "LEFT JOIN", "RIGHT JOIN", "FULL JOIN", "INNER JOIN", "CROSS JOIN",
  "NATURAL JOIN", "CROSS APPLY", "OUTER APPLY", "LEFT ANTI JOIN", "LEFT SEMI JOIN",
  "GROUP BY", "ORDER BY", "PARTITION BY", "UNION ALL", "UNION DISTINCT", "INSERT INTO", "INSERT OVERWRITE", "DELETE FROM", "MERGE INTO",
  "CREATE OR REPLACE VIEW", "CREATE OR REPLACE TABLE", "CREATE TABLE IF NOT EXISTS", "CREATE TABLE", "CREATE VIEW", "CREATE TEMPORARY TABLE",
  "CREATE TEMP TABLE", "CREATE MATERIALIZED VIEW", "DROP TABLE IF EXISTS", "DROP TABLE", "DROP VIEW IF EXISTS", "DROP VIEW",
  "ALTER TABLE", "PRIMARY KEY", "FOREIGN KEY", "NOT NULL", "IS NOT", "NOT IN", "NOT LIKE", "NOT EXISTS", "NOT BETWEEN", "WITHIN GROUP",
  "ON CONFLICT", "DO UPDATE", "DO NOTHING", "WHEN MATCHED", "WHEN NOT MATCHED", "FETCH FIRST", "FETCH NEXT", "NULLS FIRST", "NULLS LAST",
  "WITH RECURSIVE", "SELECT DISTINCT", "SELECT ALL", "UNION", "IF EXISTS", "IF NOT EXISTS", "ROWS BETWEEN", "RANGE BETWEEN",
  "UNBOUNDED PRECEDING", "UNBOUNDED FOLLOWING", "CURRENT ROW", "DOUBLE PRECISION", "CHARACTER VARYING",
].map((p) => p.split(" "));

/**
 * Merge phrase words into one word token (value keeps the original spacing
 * collapsed to single spaces). Spaces between them are dropped; comments
 * inside a phrase stop the merge. Returns a new token list.
 */
export function phrases(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== "word") { out.push(t); continue; }
    let best = null;
    for (const p of PHRASES) {
      if (p.length < 2 || (best && best.p.length >= p.length)) continue;
      if (p[0] !== t.value.toUpperCase()) continue;
      const idx = [i];
      let j = i;
      let ok = true;
      for (let k = 1; k < p.length; k++) {
        j++;
        while (tokens[j]?.type === "space") j++;
        if (tokens[j]?.type !== "word" || tokens[j].value.toUpperCase() !== p[k]) { ok = false; break; }
        idx.push(j);
      }
      if (ok) best = { p, idx };
    }
    if (!best) { out.push(t); continue; }
    out.push({ type: "word", value: best.idx.map((k) => tokens[k].value).join(" "), line: t.line, phrase: true });
    i = best.idx.at(-1);
  }
  return out;
}

/** Tokens back to text. */
export const join = (tokens) => tokens.map((t) => t.value).join("");

/** Split a token list at top-level semicolons. Each part excludes the ";". */
export function statements(tokens) {
  const parts = [[]];
  let depth = 0;
  for (const t of tokens) {
    if (t.type === "op" && t.value === "(") depth++;
    if (t.type === "op" && t.value === ")") depth = Math.max(0, depth - 1);
    if (t.type === "op" && t.value === ";" && depth === 0) parts.push([]);
    else parts.at(-1).push(t);
  }
  return parts.filter((p) => sig(p).length);
}

/** Throw a friendly error when there's no SQL at all. */
export function needSql(text) {
  if (!String(text).trim()) throw fail("BAD_INPUT", "There's no SQL here.", "Paste a query or drop a .sql file.");
}

// ---- names ----

export { NAME_STYLES, caseName } from "../shared.js";

// ---- dialects ----

export const DIALECTS = {
  postgres: { label: "PostgreSQL", quote: '"' },
  mysql: { label: "MySQL / MariaDB", quote: "`" },
  sqlserver: { label: "SQL Server", quote: "[" },
  sqlite: { label: "SQLite", quote: '"' },
  snowflake: { label: "Snowflake", quote: '"' },
  bigquery: { label: "BigQuery", quote: "`" },
  oracle: { label: "Oracle", quote: '"' },
  ansi: { label: "Standard SQL", quote: '"' },
};
export const DIALECT_NAMES = Object.keys(DIALECTS);

/** A bare name that needs no quotes in any dialect. */
export const isPlainName = (s) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s) && !isKeyword(s);

/** Quote a name for a dialect: "x", `x` or [x]. */
export function quoteName(name, dialect = "ansi") {
  const q = DIALECTS[dialect]?.quote ?? '"';
  if (q === "[") return `[${String(name).replace(/]/g, "]]")}]`;
  return q + String(name).replaceAll(q, q + q) + q;
}

/** Quote only when needed (spaces, symbols, keywords, leading digit). */
export const safeName = (name, dialect) => (isPlainName(name) ? name : quoteName(name, dialect));
