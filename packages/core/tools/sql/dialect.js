// sql.dialect — rewrite SQL from one database's dialect to another's.
// Rule-based, not a full parser: it handles the everyday differences (LIMIT/TOP/FETCH,
// quoting, common functions, date maths, types, auto-increment, string concatenation,
// :: casts, booleans) and adds a "-- check" note for anything it saw but couldn't translate.
import { fail } from "../../errors.js";
import { toText } from "../shared.js";
import { lex, join, needSql, DIALECTS, isConstraintItem, isCount } from "./lex.js";

const NAMES = Object.keys(DIALECTS).filter((d) => d !== "ansi");

export const manifest = {
  id: "sql.dialect",
  title: "SQL dialect changer",
  description: "Rewrite SQL for another database: PostgreSQL, MySQL, SQL Server, SQLite, Snowflake, BigQuery or Oracle. Handles LIMIT/TOP, quotes, common functions, date maths and types, and flags what it couldn't translate.",
  category: "sql",
  tags: ["sql", "dialect", "convert", "translate", "migrate", "port", "postgres", "mysql", "sql server", "t-sql", "sqlite", "snowflake", "bigquery", "oracle"],
  input: { type: "sql" },
  output: { type: "sql" },
  params: {
    type: "object",
    properties: {
      from: { type: "string", enum: ["auto", ...NAMES], default: "auto", description: "From" },
      to: { type: "string", enum: NAMES, default: "postgres", description: "To" },
      notes: { type: "boolean", default: true, description: "Add check notes" },
    },
  },
  limits: { desktopMB: 10, mobileMB: 3 },
  runtimes: ["browser", "node"],
  examples: ["sql dialect query.sql --from sqlserver --to postgres", "sql dialect --to bigquery", "sql dialect --from mysql --to sqlite"],
};

// ---------- token helpers (on a raw token array, spaces included) ----------

const U = (t) => (t && t.type === "word" ? t.value.toUpperCase() : "");
const isOp = (t, v) => t?.type === "op" && t.value === v;
const isSp = (t) => t && (t.type === "space" || t.type === "comment");

function nextSig(T, i) { for (let k = i + 1; k < T.length; k++) if (!isSp(T[k])) return k; return -1; }
function prevSig(T, i) { for (let k = i - 1; k >= 0; k--) if (!isSp(T[k])) return k; return -1; }
function matchParen(T, i) {
  let d = 0;
  for (let k = i; k < T.length; k++) {
    if (isOp(T[k], "(")) d++;
    else if (isOp(T[k], ")") && --d === 0) return k;
  }
  return -1;
}
function matchOpen(T, i) {
  let d = 0;
  for (let k = i; k >= 0; k--) {
    if (isOp(T[k], ")")) d++;
    else if (isOp(T[k], "(") && --d === 0) return k;
  }
  return -1;
}
const text = (T, a, b) => join(T.slice(a, b + 1)).trim();
/** Replace tokens a..b (inclusive) with one text. */
function put(T, a, b, value) {
  T[a] = { ...T[a], type: "word", value, edited: true };
  for (let k = a + 1; k <= b; k++) T[k] = { ...T[k], type: "space", value: "" };
}
/** Remove tokens a..b and one of the spaces around them. */
function drop(T, a, b) {
  put(T, a, b, "");
  const before = T[a - 1];
  const after = T[b + 1];
  if (after?.type === "space" && !after.value.includes("\n") && before?.type === "space") T[b + 1] = { ...after, value: "" };
  else if (before?.type === "space" && (!after || after.type === "op")) T[a - 1] = { ...before, value: "" };
}
/** Top-level comma-separated arguments inside the parens at `open`: [[a, b], …] token ranges. */
function argRanges(T, open) {
  const close = matchParen(T, open);
  const out = [];
  let d = 0;
  let start = open + 1;
  for (let k = open + 1; k < close; k++) {
    if (isOp(T[k], "(")) d++;
    else if (isOp(T[k], ")")) d--;
    else if (d === 0 && isOp(T[k], ",")) { out.push([start, k - 1]); start = k + 1; }
  }
  if (close > open + 1 && text(T, start, close - 1) !== "") out.push([start, close - 1]);
  return { close, args: out };
}
/** Start index of the operand that ends at token i (a name chain, literal, call or (…)). */
function operandStart(T, i) {
  let k = i;
  if (isOp(T[k], ")")) {
    k = matchOpen(T, k);
    const p = prevSig(T, k);
    if (p >= 0 && (T[p].type === "word" || T[p].type === "qident") && !KEYWORD_BEFORE_PAREN.has(U(T[p]))) k = p;
  }
  // dotted chain a.b.c
  for (;;) {
    const p = prevSig(T, k);
    if (p >= 0 && isOp(T[p], ".")) { const q = prevSig(T, p); if (q >= 0) { k = q; continue; } }
    break;
  }
  return k;
}
/** End index of the operand that starts at token i. */
function operandEnd(T, i) {
  let k = i;
  if (isOp(T[k], "-") || isOp(T[k], "+")) k = nextSig(T, k);
  if (isOp(T[k], "(")) return matchParen(T, k);
  if (U(T[k]) === "DATE" || U(T[k]) === "TIMESTAMP" || U(T[k]) === "INTERVAL") {
    const n = nextSig(T, k);
    if (T[n]?.type === "string") { k = n; const u = nextSig(T, k); if (U(T[u]) && /^(DAYS?|MONTHS?|YEARS?|HOURS?|MINUTES?|SECONDS?|WEEKS?)$/.test(U(T[u]))) k = u; return k; }
  }
  for (;;) {
    const n = nextSig(T, k);
    if (n >= 0 && isOp(T[n], "(") && (T[k].type === "word" || T[k].type === "qident")) { k = matchParen(T, n); continue; }
    if (n >= 0 && isOp(T[n], ".")) { const m = nextSig(T, n); if (m >= 0) { k = m; continue; } }
    break;
  }
  return k;
}
const KEYWORD_BEFORE_PAREN = new Set(["IN", "AS", "ON", "AND", "OR", "NOT", "EXISTS", "FROM", "JOIN", "WHERE", "SELECT", "VALUES", "USING", "WHEN", "THEN", "ELSE", "BY", "RETURN", "OVER"]);

// ---------- dialect detection ----------

const SIGNS = {
  sqlserver: [/\bTOP\s*\(?\s*\d/i, /\bGETDATE\s*\(/i, /\bISNULL\s*\(/i, /\bNVARCHAR\b/i, /\[\w[^\]\n]*\]/, /\bDATEADD\s*\(\s*\w+\s*,/i, /(^|\s)@\w+/, /\bIDENTITY\s*\(/i, /\bCHARINDEX\s*\(/i, /\bLEN\s*\(/i],
  mysql: [/`[^`\n]+`/, /\bLIMIT\s+\d+\s*,\s*\d+/i, /\bAUTO_INCREMENT\b/i, /\bIFNULL\s*\(/i, /\bENGINE\s*=/i, /\bDATE_FORMAT\s*\(/i, /\bGROUP_CONCAT\s*\(/i, /\bUNSIGNED\b/i],
  postgres: [/::\s*\w/, /\bILIKE\b/i, /\bSERIAL\b/i, /\bRETURNING\b/i, /\bJSONB\b/i, /\bINTERVAL\s+'[^']+'/i, /\bDATE_TRUNC\s*\(\s*'/i, /\bTIMESTAMPTZ\b/i, /\bSTRING_AGG\s*\(/i],
  oracle: [/\bNVL\s*\(/i, /\bROWNUM\b/i, /\bFROM\s+DUAL\b/i, /\bVARCHAR2\b/i, /\bSYSDATE\b/i, /\bDECODE\s*\(/i, /\bNUMBER\s*\(/i, /\bCONNECT\s+BY\b/i],
  snowflake: [/\bQUALIFY\b/i, /\bIFF\s*\(/i, /\bVARIANT\b/i, /\bFLATTEN\s*\(/i, /\bTIMESTAMP_NTZ\b/i, /\bLISTAGG\s*\(/i],
  bigquery: [/`[\w-]+\.[\w-]+(\.[\w-]+)?`/, /\bSAFE_CAST\s*\(/i, /\bINT64\b/i, /\bFLOAT64\b/i, /\bSTRING\b/i, /\bDATE_DIFF\s*\(/i, /\bEXCEPT\s*\(/i, /\bSTRUCT\s*</i],
  sqlite: [/\bAUTOINCREMENT\b/i, /\bstrftime\s*\(/i, /\bjulianday\s*\(/i, /\bdatetime\s*\(\s*'now'/i],
};

export function detectDialect(sql) {
  let best = null;
  let score = 0;
  for (const [d, signs] of Object.entries(SIGNS)) {
    const s = signs.reduce((n, re) => n + (re.test(sql) ? 1 : 0), 0);
    if (s > score) { best = d; score = s; }
  }
  return best ?? "ansi";
}

// ---------- types ----------

const TYPE_KIND = {
  VARCHAR: "string", NVARCHAR: "string", VARCHAR2: "string", NVARCHAR2: "string", "CHARACTER VARYING": "string", STRING: "string", TEXT: "text",
  NTEXT: "text", CLOB: "text", NCLOB: "text", LONGTEXT: "text", MEDIUMTEXT: "text", TINYTEXT: "text",
  INT: "int", INTEGER: "int", INT4: "int", MEDIUMINT: "int", BIGINT: "bigint", INT8: "bigint", INT64: "bigint", SMALLINT: "smallint", INT2: "smallint", TINYINT: "smallint",
  DECIMAL: "decimal", NUMERIC: "decimal", NUMBER: "decimal", MONEY: "decimal", BIGNUMERIC: "decimal",
  FLOAT: "float", DOUBLE: "float", "DOUBLE PRECISION": "float", REAL: "float", FLOAT64: "float", FLOAT8: "float", BINARY_DOUBLE: "float", FLOAT4: "float",
  BOOLEAN: "bool", BOOL: "bool", BIT: "bool", SIGNED: "bigint", UNSIGNED: "bigint",
  DATE: "date", TIME: "time",
  DATETIME: "datetime", DATETIME2: "datetime", SMALLDATETIME: "datetime", TIMESTAMP: "datetime", TIMESTAMP_NTZ: "datetime",
  TIMESTAMPTZ: "timestamptz", DATETIMEOFFSET: "timestamptz", TIMESTAMP_TZ: "timestamptz", TIMESTAMP_LTZ: "timestamptz",
  JSON: "json", JSONB: "json", VARIANT: "json",
  UUID: "uuid", UNIQUEIDENTIFIER: "uuid",
  BLOB: "binary", BYTEA: "binary", VARBINARY: "binary", BINARY: "binary", BYTES: "binary", RAW: "binary", LONGBLOB: "binary",
  SERIAL: "serial", BIGSERIAL: "bigserial", SMALLSERIAL: "serial",
};
const TYPE_OUT = {
  string: { postgres: "VARCHAR", mysql: "VARCHAR", sqlserver: "VARCHAR", sqlite: "TEXT", snowflake: "VARCHAR", bigquery: "STRING", oracle: "VARCHAR2" },
  text: { postgres: "TEXT", mysql: "TEXT", sqlserver: "NVARCHAR(MAX)", sqlite: "TEXT", snowflake: "VARCHAR", bigquery: "STRING", oracle: "CLOB" },
  int: { postgres: "INTEGER", mysql: "INT", sqlserver: "INT", sqlite: "INTEGER", snowflake: "INTEGER", bigquery: "INT64", oracle: "NUMBER(10)" },
  bigint: { postgres: "BIGINT", mysql: "BIGINT", sqlserver: "BIGINT", sqlite: "INTEGER", snowflake: "BIGINT", bigquery: "INT64", oracle: "NUMBER(19)" },
  smallint: { postgres: "SMALLINT", mysql: "SMALLINT", sqlserver: "SMALLINT", sqlite: "INTEGER", snowflake: "SMALLINT", bigquery: "INT64", oracle: "NUMBER(5)" },
  decimal: { postgres: "NUMERIC", mysql: "DECIMAL", sqlserver: "DECIMAL", sqlite: "NUMERIC", snowflake: "NUMBER", bigquery: "NUMERIC", oracle: "NUMBER" },
  float: { postgres: "DOUBLE PRECISION", mysql: "DOUBLE", sqlserver: "FLOAT", sqlite: "REAL", snowflake: "FLOAT", bigquery: "FLOAT64", oracle: "BINARY_DOUBLE" },
  bool: { postgres: "BOOLEAN", mysql: "BOOLEAN", sqlserver: "BIT", sqlite: "INTEGER", snowflake: "BOOLEAN", bigquery: "BOOL", oracle: "NUMBER(1)" },
  date: { postgres: "DATE", mysql: "DATE", sqlserver: "DATE", sqlite: "TEXT", snowflake: "DATE", bigquery: "DATE", oracle: "DATE" },
  time: { postgres: "TIME", mysql: "TIME", sqlserver: "TIME", sqlite: "TEXT", snowflake: "TIME", bigquery: "TIME", oracle: "VARCHAR2(8)" },
  datetime: { postgres: "TIMESTAMP", mysql: "DATETIME", sqlserver: "DATETIME2", sqlite: "TEXT", snowflake: "TIMESTAMP_NTZ", bigquery: "DATETIME", oracle: "TIMESTAMP" },
  timestamptz: { postgres: "TIMESTAMPTZ", mysql: "TIMESTAMP", sqlserver: "DATETIMEOFFSET", sqlite: "TEXT", snowflake: "TIMESTAMP_TZ", bigquery: "TIMESTAMP", oracle: "TIMESTAMP WITH TIME ZONE" },
  json: { postgres: "JSONB", mysql: "JSON", sqlserver: "NVARCHAR(MAX)", sqlite: "TEXT", snowflake: "VARIANT", bigquery: "JSON", oracle: "CLOB" },
  uuid: { postgres: "UUID", mysql: "CHAR(36)", sqlserver: "UNIQUEIDENTIFIER", sqlite: "TEXT", snowflake: "VARCHAR(36)", bigquery: "STRING", oracle: "VARCHAR2(36)" },
  binary: { postgres: "BYTEA", mysql: "BLOB", sqlserver: "VARBINARY(MAX)", sqlite: "BLOB", snowflake: "BINARY", bigquery: "BYTES", oracle: "BLOB" },
};
// MySQL's CAST(… AS type) takes only a few type names.
const MYSQL_CAST = { string: "CHAR", text: "CHAR", int: "SIGNED", bigint: "SIGNED", smallint: "SIGNED", bool: "SIGNED", float: "DOUBLE", datetime: "DATETIME", timestamptz: "DATETIME", json: "JSON", uuid: "CHAR(36)", binary: "BINARY" };

/** One type (name + optional "(args)") → the target's type. Returns null to keep it. */
function mapType(name, args, to, from, { inCast = false, nationalOk = false } = {}) {
  let kind = TYPE_KIND[name];
  if (!kind) return null;
  if (name === "TIMESTAMP" && (from === "bigquery" || /WITH TIME ZONE/.test(args ?? ""))) kind = "timestamptz";
  if (name === "NUMBER" && !args && to !== "oracle") kind = "decimal";
  if (name === "NUMBER" && args && /^\(\s*\d+\s*\)$/.test(args)) kind = +args.match(/\d+/)[0] > 9 ? "bigint" : "int";
  if (name === "TINYINT" && /^\(\s*1\s*\)$/.test(args ?? "")) kind = "bool";
  if (name === "BIT" && from === "mysql" && args && !/^\(\s*1\s*\)$/.test(args)) return null;
  const max = /\(\s*MAX\s*\)/i.test(args ?? "");
  if ((kind === "string" && (!args || max)) || (kind === "string" && name === "STRING")) kind = args && !max ? "string" : "text";
  if (kind === "serial" || kind === "bigserial") return null; // handled with identity
  if (inCast && to === "mysql") {
    if (kind === "decimal") return `DECIMAL${args && !/MAX/i.test(args) ? args : ""}`;
    return MYSQL_CAST[kind] ?? TYPE_OUT[kind].mysql;
  }
  let out = TYPE_OUT[kind][to];
  if (!out) return null;
  const n = (name === "NVARCHAR" || name === "NCHAR" || name === "NVARCHAR2") && nationalOk;
  if (kind === "string" && args && !max) {
    if (to === "bigquery") return "STRING";
    if (to === "sqlite") return "TEXT";
    return (to === "sqlserver" && n ? "NVARCHAR" : out) + args.replace(/\s*(CHAR|BYTE)\s*\)/i, ")");
  }
  if (kind === "decimal" && args && !/[a-z]/i.test(args)) {
    if (to === "bigquery" || to === "sqlite") return out;
    return out + args;
  }
  if (kind === "binary" && args && /^\(\s*\d+\s*\)$/.test(args) && (to === "mysql" || to === "sqlserver")) return "VARBINARY" + args;
  if (kind === "float" && name === "DOUBLE PRECISION" && to === "postgres") out = "DOUBLE PRECISION";
  return out;
}

// ---------- date units ----------

const UNIT = { D: "day", DD: "day", DAY: "day", DAYS: "day", M: "month", MM: "month", MONTH: "month", MONTHS: "month", Y: "year", YY: "year", YYYY: "year", YEAR: "year", YEARS: "year",
  HH: "hour", HOUR: "hour", HOURS: "hour", MI: "minute", N: "minute", MINUTE: "minute", MINUTES: "minute", SS: "second", S: "second", SECOND: "second", SECONDS: "second",
  WK: "week", WW: "week", WEEK: "week", WEEKS: "week", QQ: "quarter", Q: "quarter", QUARTER: "quarter", QUARTERS: "quarter" };
const unitOf = (s) => UNIT[String(s).replace(/['"]/g, "").trim().toUpperCase()] ?? null;
const ORACLE_TRUNC = { year: "'YYYY'", quarter: "'Q'", month: "'MM'", week: "'IW'", day: "'DD'", hour: "'HH'", minute: "'MI'" };
const SQLITE_PART = { year: "%Y", month: "%m", day: "%d", hour: "%H", minute: "%M", second: "%S" };
const isNum = (s) => /^[+-]?\d+(\.\d+)?$/.test(String(s).trim());

function addDate(d, n, unit, to) {
  const U2 = unit.toUpperCase();
  switch (to) {
    case "sqlserver":
    case "snowflake":
      return `DATEADD(${unit}, ${n}, ${d})`;
    case "mysql":
      return `DATE_ADD(${d}, INTERVAL ${n} ${U2})`;
    case "bigquery":
      return `DATE_ADD(${d}, INTERVAL ${n} ${U2})`;
    case "postgres":
      return isNum(n) ? `(${d} + INTERVAL '${n} ${unit}')` : `(${d} + (${n}) * INTERVAL '1 ${unit}')`;
    case "oracle":
      if (unit === "week") return isNum(n) ? `(${d} + INTERVAL '${+n * 7}' DAY)` : `(${d} + (${n}) * 7)`;
      if (unit === "quarter") return `ADD_MONTHS(${d}, (${n}) * 3)`;
      if (unit === "month" || unit === "year") return `ADD_MONTHS(${d}, ${unit === "year" ? `(${n}) * 12` : n})`;
      return isNum(n) ? `(${d} + INTERVAL '${n}' ${U2})` : `(${d} + NUMTODSINTERVAL(${n}, '${U2}'))`;
    case "sqlite": {
      const k = unit === "week" ? ["days", 7] : unit === "quarter" ? ["months", 3] : [unit + "s", 1];
      if (isNum(n)) { const v = +n * k[1]; return `datetime(${d}, '${v >= 0 ? "+" : ""}${v} ${k[0]}')`; }
      return `datetime(${d}, (${n}) * ${k[1]} || ' ${k[0]}')`;
    }
    default:
      return `(${d} + INTERVAL '${n}' ${U2})`;
  }
}

function diffDate(unit, a, b, to, note) {
  const U2 = unit.toUpperCase();
  switch (to) {
    case "sqlserver":
    case "snowflake":
      return `DATEDIFF(${unit}, ${a}, ${b})`;
    case "mysql":
      return unit === "day" ? `DATEDIFF(${b}, ${a})` : `TIMESTAMPDIFF(${U2}, ${a}, ${b})`;
    case "bigquery":
      return `DATE_DIFF(${b}, ${a}, ${U2})`;
    case "postgres":
      if (unit === "day") return `(CAST(${b} AS DATE) - CAST(${a} AS DATE))`;
      if (unit === "year") return `(EXTRACT(YEAR FROM ${b}) - EXTRACT(YEAR FROM ${a}))`;
      if (unit === "month") return `((EXTRACT(YEAR FROM ${b}) - EXTRACT(YEAR FROM ${a})) * 12 + EXTRACT(MONTH FROM ${b}) - EXTRACT(MONTH FROM ${a}))`;
      if (unit === "hour" || unit === "minute" || unit === "second") return `FLOOR(EXTRACT(EPOCH FROM (${b} - ${a})) / ${unit === "hour" ? 3600 : unit === "minute" ? 60 : 1})`;
      break;
    case "oracle":
      if (unit === "day") return `(TRUNC(${b}) - TRUNC(${a}))`;
      if (unit === "month") return `FLOOR(MONTHS_BETWEEN(${b}, ${a}))`;
      if (unit === "year") return `FLOOR(MONTHS_BETWEEN(${b}, ${a}) / 12)`;
      break;
    case "sqlite":
      if (unit === "day") return `CAST(julianday(${b}) - julianday(${a}) AS INTEGER)`;
      if (unit === "hour" || unit === "minute" || unit === "second") return `CAST((julianday(${b}) - julianday(${a})) * ${unit === "hour" ? 24 : unit === "minute" ? 1440 : 86400} AS INTEGER)`;
      break;
  }
  note(`date difference in ${unit}s has no direct equivalent; left as DATEDIFF`);
  return `DATEDIFF(${unit}, ${a}, ${b})`;
}

function extract(part, d, to) {
  const P = part.toUpperCase();
  if (to === "sqlserver") return `DATEPART(${part}, ${d})`;
  if (to === "sqlite" && SQLITE_PART[part]) return `CAST(strftime('${SQLITE_PART[part]}', ${d}) AS INTEGER)`;
  return `EXTRACT(${P} FROM ${d})`;
}

// ---------- the rewrite ----------

export function convert(input, { from = "auto", to = "postgres", notes: withNotes = true } = {}) {
  let sql = toText(input);
  needSql(sql);
  if (!NAMES.includes(to)) throw fail("BAD_PARAM", `Unknown target "${to}".`, `Choose one of: ${NAMES.join(", ")}.`);
  const src = from === "auto" ? detectDialect(sql) : from;
  const notes = [];
  const seen = new Set();
  const noteAt = (line) => (msg) => {
    const key = msg;
    if (seen.has(key)) return;
    seen.add(key);
    notes.push(line ? `line ${line}: ${msg}` : msg);
  };

  const pass = (fn, opts = {}) => {
    const T = lex(sql, { backslash: opts.backslash ?? false });
    fn(T);
    sql = join(T);
  };
  const lexBackslash = src === "mysql" || src === "bigquery";
  const qTo = DIALECTS[to].quote;

  // 1. strings and quoted names
  pass((T) => {
    T.forEach((t, i) => {
      if (t.type === "qident") {
        if (src === "mysql" && t.quote === '"') return put(T, i, i, `'${t.name.replace(/\\(.)/g, "$1").replace(/'/g, "''")}'`);
        if (src === "bigquery" && t.quote === "`" && t.name.includes(".") && to !== "bigquery") {
          return put(T, i, i, t.name.split(".").map((p) => quote(p, qTo)).join("."));
        }
        if (t.quote !== qTo) put(T, i, i, quote(t.name, qTo));
      } else if (t.type === "string" && !t.dollar) {
        let v = t.value;
        const national = /^[Nn]'/.test(v);
        if (national && to !== "sqlserver") v = v.slice(1);
        if (lexBackslash && !/^[Ee]'/.test(v) && /\\/.test(v)) {
          if (to === "mysql" || to === "bigquery") { /* same escaping */ }
          else if (to === "postgres") v = "E" + v;
          else v = v.replace(/\\'/g, "''").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
          if (to !== "mysql" && to !== "bigquery" && to !== "postgres" && /\\[nrt0]/.test(v)) noteAt(t.line)("a string uses backslash escapes like \\n, which this database reads literally");
        } else if (!lexBackslash && (to === "mysql" || to === "bigquery") && v.includes("\\")) {
          v = v.replace(/\\/g, "\\\\");
        }
        if (to === "sqlserver" && !national && /[^\x00-\x7f]/.test(v) && /^'/.test(v)) v = "N" + v;
        if (v !== t.value) put(T, i, i, v);
      } else if (t.type === "string" && t.dollar && to !== "postgres") {
        noteAt(t.line)("a $$-quoted string is PostgreSQL-only");
      }
    });
  }, { backslash: lexBackslash });

  // 2. :: casts → CAST(x AS type)
  if (to !== "postgres" && to !== "snowflake") {
    pass((T) => {
      for (let i = T.length - 1; i >= 0; i--) {
        if (!isOp(T[i], "::")) continue;
        const a = operandStart(T, prevSig(T, i));
        let b = nextSig(T, i);
        if (b < 0) continue;
        const n = nextSig(T, b);
        if (n >= 0 && isOp(T[n], "(")) b = matchParen(T, n);
        put(T, a, b, `CAST(${text(T, a, prevSig(T, i))} AS ${text(T, nextSig(T, i), b)})`);
      }
    });
  }

  // 3. functions, innermost first
  pass((T) => {
    for (let i = T.length - 1; i >= 0; i--) {
      const t = T[i];
      if (t.type !== "word") continue;
      const open = nextSig(T, i);
      if (open < 0 || !isOp(T[open], "(")) continue;
      if (isOp(T[prevSig(T, i)], ".")) continue;
      const { close, args } = argRanges(T, open);
      if (close < 0) continue;
      const A = args.map(([a, b]) => text(T, a, b));
      const note = noteAt(t.line);
      const r = callRewrite(U(t), A, { to, src, note });
      if (r != null) put(T, i, close, r);
    }
  });

  // 4. date ± INTERVAL, then words that aren't calls, and operators
  pass((T) => {
    // date ± INTERVAL 'n unit' → DATEADD for SQL Server / Snowflake
    if (to === "sqlserver" || to === "snowflake" || to === "sqlite") {
      for (let i = T.length - 1; i >= 0; i--) {
        if (U(T[i]) !== "INTERVAL") continue;
        const s = nextSig(T, i);
        if (T[s]?.type !== "string") continue;
        let m = T[s].value.match(/^'\s*(-?\d+)\s+(\w+?)s?\s*'$/i);
        let end = s;
        if (!m) {
          const u = nextSig(T, s);
          const mm = T[s].value.match(/^'\s*(-?\d+)\s*'$/);
          if (mm && unitOf(U(T[u]))) { m = [null, mm[1], U(T[u])]; end = u; }
        }
        if (!m || !unitOf(m[2])) continue;
        const op = prevSig(T, i);
        if (!isOp(T[op], "+") && !isOp(T[op], "-")) continue;
        const left = operandStart(T, prevSig(T, op));
        const n = isOp(T[op], "-") ? String(-m[1]) : m[1];
        put(T, left, end, addDate(text(T, left, prevSig(T, op)), n, unitOf(m[2]), to));
      }
    }

  });
  pass((T) => {
    for (let i = 0; i < T.length; i++) {
      const t = T[i];
      const w = U(t);
      const note = noteAt(t.line);
      const next = T[nextSig(T, i)];
      if (t.type === "word" && !isOp(next, "(") && !isOp(T[prevSig(T, i)], ".")) {
        if (w === "SYSDATE" || w === "SYSTIMESTAMP" || w === "LOCALTIMESTAMP") put(T, i, i, to === "sqlserver" ? "GETDATE()" : "CURRENT_TIMESTAMP");
        else if (w === "CURRENT_DATE" && to === "sqlserver") put(T, i, i, "CAST(GETDATE() AS DATE)");
        else if ((w === "TRUE" || w === "FALSE") && (to === "sqlserver" || to === "oracle")) put(T, i, i, w === "TRUE" ? "1" : "0");
        else if (w === "ILIKE" && to !== "postgres" && to !== "snowflake") {
          if (to === "bigquery" || to === "oracle") note("ILIKE became LIKE, which is case-sensitive here; wrap both sides in LOWER()");
          put(T, i, i, "LIKE");
        } else if (w === "ROWNUM" && to !== "oracle") note("ROWNUM is Oracle-only; use LIMIT/FETCH or ROW_NUMBER()");
        else if (w === "CONNECT" && U(next) === "BY") note("CONNECT BY is Oracle-only; use a recursive CTE");
        else if ((w === "PIVOT" || w === "UNPIVOT") && !["sqlserver", "oracle", "snowflake", "bigquery"].includes(to)) note(`${w} isn't supported here; use CASE with GROUP BY`);
        else if (w === "APPLY" && /^(CROSS|OUTER)$/.test(U(T[prevSig(T, i)])) && to !== "sqlserver" && to !== "oracle") note("CROSS/OUTER APPLY is SQL Server syntax; use a LATERAL join");
        else if (w === "LATERAL" && to === "sqlserver") note("LATERAL joins are CROSS APPLY / OUTER APPLY in SQL Server");
        else if (w === "QUALIFY" && !["snowflake", "bigquery"].includes(to)) note("QUALIFY isn't supported here; filter a ROW_NUMBER() in a subquery");
        else if (w === "RETURNING" && (to === "sqlserver" || to === "mysql")) note(to === "sqlserver" ? "RETURNING is OUTPUT inserted.* in SQL Server" : "MySQL has no RETURNING");
        else if (w === "CONFLICT" && U(T[prevSig(T, i)]) === "ON" && to !== "postgres" && to !== "sqlite") note("ON CONFLICT is PostgreSQL/SQLite; use ON DUPLICATE KEY UPDATE (MySQL) or MERGE");
        else if (w === "DUPLICATE" && to !== "mysql") note("ON DUPLICATE KEY UPDATE is MySQL-only; use ON CONFLICT (PostgreSQL/SQLite) or MERGE");
        else if (/^#\w/.test(t.value) && to !== "sqlserver") note("#temp tables are SQL Server syntax; use CREATE TEMPORARY TABLE");
        else if (w === "INTERVAL" && to === "sqlserver") note("INTERVAL arithmetic doesn't exist in SQL Server; use DATEADD");
        else if (/^(ENGINE|CHARSET|AUTO_INCREMENT|COLLATE)$/.test(w) && isOp(next, "=") && to !== "mysql") {
          // MySQL table options: ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
          let a = i;
          const p = prevSig(T, i);
          if (U(T[p]) === "DEFAULT") a = p;
          drop(T, a, nextSig(T, nextSig(T, i)));
        }
      }
      if (t.type === "param" && /^@\w/.test(t.value) && !/^@@/.test(t.value) && to !== "sqlserver" && to !== "mysql") note("@variables are SQL Server/MySQL syntax; use parameters or a procedure");
      if (t.type === "op" && (t.value === "->" || t.value === "->>") && !["postgres", "mysql", "sqlite"].includes(to)) note("JSON -> / ->> operators differ here; use the JSON functions");
    }

    // || ↔ + ↔ CONCAT
    if (to === "mysql" || to === "sqlserver") {
      for (let i = 0; i < T.length; i++) {
        if (!isOp(T[i], "||")) continue;
        const start = operandStart(T, prevSig(T, i));
        const parts = [text(T, start, prevSig(T, i))];
        let k = i;
        let end = k;
        while (isOp(T[k], "||")) {
          const a = nextSig(T, k);
          end = operandEnd(T, a);
          parts.push(text(T, a, end));
          k = nextSig(T, end);
          if (k < 0) break;
        }
        put(T, start, end, `CONCAT(${parts.join(", ")})`);
        i = end;
      }
    } else if (src === "sqlserver") {
      // 'a' + x: string concatenation with +
      for (let i = 0; i < T.length; i++) {
        if (!isOp(T[i], "+")) continue;
        const l = prevSig(T, i);
        const r = nextSig(T, i);
        if (T[l]?.type === "string" || T[r]?.type === "string") put(T, i, i, "||");
      }
    }
  });

  // 5. types, identity columns
  pass((T) => typesPass(T, { to, src, noteAt }));

  // 6. LIMIT / TOP / FETCH, FROM DUAL
  pass((T) => limitPass(T, { to, noteAt }));

  sql = sql.replace(/[ \t]+$/gm, "");
  if (!withNotes || !notes.length) return sql;
  const head = [`-- Converted from ${DIALECTS[src]?.label ?? src} to ${DIALECTS[to].label}. Check:`, ...notes.map((n) => `--   ${n}`)];
  return head.join("\n") + "\n" + sql;
}

function quote(name, q) {
  if (q === "[") return `[${name.replace(/]/g, "]]")}]`;
  return q + name.replaceAll(q, q + q) + q;
}

/** Rewrite one function call. Returns the new text, or null to leave it. */
function callRewrite(name, A, { to, src, note }) {
  const now = to === "sqlserver" ? "GETDATE()" : to === "sqlite" ? "CURRENT_TIMESTAMP" : "CURRENT_TIMESTAMP";
  switch (name) {
    case "ISNULL":
    case "IFNULL":
    case "NVL":
      if (A.length !== 2) return null;
      return `COALESCE(${A[0]}, ${A[1]})`;
    case "NVL2":
      return A.length === 3 ? `CASE WHEN ${A[0]} IS NOT NULL THEN ${A[1]} ELSE ${A[2]} END` : null;
    case "IIF":
    case "IFF":
    case "IF":
      if (A.length !== 3) return null;
      if (to === "sqlserver") return `IIF(${A.join(", ")})`;
      if (to === "snowflake") return `IFF(${A.join(", ")})`;
      if (to === "mysql" || to === "bigquery") return `IF(${A.join(", ")})`;
      return `CASE WHEN ${A[0]} THEN ${A[1]} ELSE ${A[2]} END`;
    case "GETDATE":
    case "SYSDATETIME":
    case "NOW":
    case "CURRENT_TIMESTAMP":
      if (A.length) return null;
      return to === "bigquery" && name !== "GETDATE" ? "CURRENT_TIMESTAMP()" : now;
    case "LEN":
    case "LENGTH":
    case "CHAR_LENGTH":
      if (A.length !== 1) return null;
      return to === "sqlserver" ? `LEN(${A[0]})` : `LENGTH(${A[0]})`;
    case "SUBSTR":
    case "SUBSTRING":
      if (to === "oracle" && name === "SUBSTRING" && A.length >= 2) return `SUBSTR(${A.join(", ")})`;
      if (to === "sqlserver" && name === "SUBSTR") return A.length === 3 ? `SUBSTRING(${A.join(", ")})` : A.length === 2 ? `SUBSTRING(${A[0]}, ${A[1]}, LEN(${A[0]}))` : null;
      return null;
    case "CHARINDEX":
      if (A.length !== 2 || to === "sqlserver" || to === "snowflake") return null;
      return to === "postgres" ? `POSITION(${A[0]} IN ${A[1]})` : `INSTR(${A[1]}, ${A[0]})`;
    case "INSTR":
      if (A.length !== 2 || ["mysql", "sqlite", "oracle", "bigquery"].includes(to)) return null;
      return to === "postgres" ? `POSITION(${A[1]} IN ${A[0]})` : `CHARINDEX(${A[1]}, ${A[0]})`;
    case "POSITION": {
      const m = A.length === 1 && A[0].match(/^(.*?)\s+IN\s+(.*)$/is);
      if (!m || to === "postgres" || to === "mysql" || to === "snowflake") return null;
      return to === "sqlserver" ? `CHARINDEX(${m[1]}, ${m[2]})` : `INSTR(${m[2]}, ${m[1]})`;
    }
    case "STRPOS":
      if (A.length !== 2) return null;
      return to === "postgres" || to === "bigquery" ? null : to === "sqlserver" || to === "snowflake" ? `CHARINDEX(${A[1]}, ${A[0]})` : `INSTR(${A[0]}, ${A[1]})`;
    case "RANDOM":
    case "RAND":
      if (A.length) return null;
      if (to === "oracle") return "DBMS_RANDOM.VALUE";
      return ["mysql", "sqlserver", "bigquery"].includes(to) ? "RAND()" : "RANDOM()";
    case "DATEADD": {
      if (A.length !== 3) return null;
      const u = unitOf(A[0]);
      if (!u) return void note(`DATEADD unit "${A[0]}" not recognised`);
      if (to === "sqlserver" || to === "snowflake") return `DATEADD(${u}, ${A[1]}, ${A[2]})`;
      return addDate(A[2], A[1], u, to);
    }
    case "DATE_ADD":
    case "DATE_SUB":
    case "TIMESTAMP_ADD":
    case "DATETIME_ADD":
    case "TIMESTAMP_SUB":
    case "DATETIME_SUB": {
      if (A.length !== 2) return null;
      const m = A[1].match(/^INTERVAL\s+(.+?)\s+(\w+)$/i);
      if (!m || !unitOf(m[2])) return null;
      if ((to === "mysql" || to === "bigquery") && name.startsWith("DATE_")) return null;
      const neg = /_SUB$/.test(name);
      const n = neg ? (isNum(m[1]) ? String(-m[1]) : `-(${m[1]})`) : m[1].replace(/^'(.*)'$/, "$1");
      return addDate(A[0], n, unitOf(m[2]), to);
    }
    case "DATEDIFF":
    case "DATE_DIFF":
    case "TIMESTAMPDIFF":
    case "TIMESTAMP_DIFF":
    case "DATETIME_DIFF": {
      let unit, a, b;
      if (name === "DATEDIFF" && A.length === 3) [unit, a, b] = [unitOf(A[0]), A[1], A[2]];
      else if (name === "DATEDIFF" && A.length === 2) [unit, a, b] = ["day", A[1], A[0]]; // MySQL: DATEDIFF(end, start)
      else if (name === "TIMESTAMPDIFF" && A.length === 3) [unit, a, b] = [unitOf(A[0]), A[1], A[2]];
      else if (A.length === 3) [unit, a, b] = [unitOf(A[2]), A[1], A[0]]; // BigQuery: DATE_DIFF(end, start, UNIT)
      else return null;
      if (!unit) return null;
      if ((to === "sqlserver" || to === "snowflake") && name === "DATEDIFF" && A.length === 3) return null;
      if (to === "mysql" && ((name === "DATEDIFF" && A.length === 2) || name === "TIMESTAMPDIFF")) return null;
      if (to === "bigquery" && name !== "DATEDIFF" && name !== "TIMESTAMPDIFF") return null;
      return diffDate(unit, a, b, to, note);
    }
    case "EXTRACT": {
      const m = A.length === 1 && A[0].match(/^(\w+)\s+FROM\s+(.*)$/is);
      if (!m || (to !== "sqlserver" && to !== "sqlite")) return null;
      const u = unitOf(m[1]) ?? m[1].toLowerCase();
      if (to === "sqlite" && !SQLITE_PART[u]) return void note(`EXTRACT(${m[1]} …) has no SQLite equivalent`);
      return extract(u, m[2], to);
    }
    case "DATEPART": {
      if (A.length !== 2 || to === "sqlserver" || to === "snowflake") return null;
      const u = unitOf(A[0]) ?? A[0].toLowerCase();
      return extract(u, A[1], to);
    }
    case "YEAR":
    case "MONTH":
    case "DAY":
      if (A.length !== 1 || ["mysql", "sqlserver", "snowflake"].includes(to)) return null;
      return extract(name.toLowerCase(), A[0], to);
    case "DATE_TRUNC":
    case "DATETRUNC":
    case "TRUNC": {
      if (A.length !== 2) return null;
      let u, d;
      if (name === "DATETRUNC") [u, d] = [unitOf(A[0]), A[1]];
      else if (name === "TRUNC") { if (src !== "oracle") return null; const k = Object.entries(ORACLE_TRUNC).find(([, v]) => v.toUpperCase() === A[1].toUpperCase()); if (!k) return null; [u, d] = [k[0], A[0]]; }
      else if (/^'/.test(A[0])) [u, d] = [unitOf(A[0]), A[1]];
      else [u, d] = [unitOf(A[1]), A[0]]; // BigQuery DATE_TRUNC(d, MONTH)
      if (!u) return null;
      if (to === "postgres" || to === "snowflake") return `DATE_TRUNC('${u}', ${d})`;
      if (to === "bigquery") return `DATE_TRUNC(${d}, ${u.toUpperCase()})`;
      if (to === "sqlserver") return `DATETRUNC(${u}, ${d})`;
      if (to === "oracle" && ORACLE_TRUNC[u]) return `TRUNC(${d}, ${ORACLE_TRUNC[u]})`;
      if (to === "sqlite" && (u === "month" || u === "year")) return `date(${d}, 'start of ${u}')`;
      if (to === "sqlite" && u === "day") return `date(${d})`;
      if (to === "mysql" && u === "month") return `DATE_FORMAT(${d}, '%Y-%m-01')`;
      if (to === "mysql" && u === "year") return `DATE_FORMAT(${d}, '%Y-01-01')`;
      if (to === "mysql" && u === "day") return `DATE(${d})`;
      note(`truncating a date to a ${u} has no direct equivalent here`);
      return null;
    }
    case "GROUP_CONCAT":
    case "STRING_AGG":
    case "LISTAGG": {
      let expr, sep = "','";
      if (A.length === 1 && name === "GROUP_CONCAT") {
        const m = A[0].match(/^(.*?)\s+SEPARATOR\s+('(?:[^']|'')*')$/is);
        if (m) [expr, sep] = [m[1], m[2]];
        else expr = A[0];
      } else if (A.length === 2) [expr, sep] = A;
      else if (A.length === 1) expr = A[0];
      else return null;
      if (/\bORDER\s+BY\b/i.test(expr)) return void note(`${name} with ORDER BY inside: check the ordering syntax`);
      if (to === "mysql") return `GROUP_CONCAT(${expr} SEPARATOR ${sep})`;
      if (to === "sqlite") return `GROUP_CONCAT(${expr}, ${sep})`;
      if (to === "oracle") return `LISTAGG(${expr}, ${sep}) WITHIN GROUP (ORDER BY ${expr})`;
      if (to === "snowflake") return `LISTAGG(${expr}, ${sep})`;
      return `STRING_AGG(${expr}, ${sep})`;
    }
    case "TRY_CAST":
    case "SAFE_CAST":
      if (to === "bigquery") return `SAFE_CAST(${A.join(", ")})`;
      if (to === "sqlserver" || to === "snowflake") return `TRY_CAST(${A.join(", ")})`;
      note(`${name} became CAST, which fails on bad values instead of giving NULL`);
      return `CAST(${A.join(", ")})`;
    case "CONVERT": {
      // SQL Server CONVERT(type, x[, style])
      if (src === "sqlserver" && to !== "sqlserver" && A.length >= 2) {
        if (A.length === 3) note("CONVERT with a style number: check the date/number format");
        return `CAST(${A[1]} AS ${A[0]})`;
      }
      return null;
    }
    case "CONCAT":
      if (to === "sqlite" || (to === "oracle" && A.length > 2)) return `(${A.join(" || ")})`;
      return null;
    case "DECODE":
      if (to !== "oracle" && A.length >= 3) {
        const pairs = [];
        for (let k = 1; k + 1 < A.length; k += 2) pairs.push(`WHEN ${A[k]} THEN ${A[k + 1]}`);
        return `CASE ${A[0]} ${pairs.join(" ")}${A.length % 2 === 0 ? ` ELSE ${A.at(-1)}` : ""} END`;
      }
      return null;
    case "TO_CHAR":
    case "DATE_FORMAT":
    case "FORMAT":
    case "STRFTIME":
    case "FORMAT_DATE":
    case "TO_DATE":
    case "STR_TO_DATE":
    case "PARSE_DATE":
      note(`${name} uses this database's own format codes; check it`);
      return null;
    case "GENERATE_SERIES":
    case "UNNEST":
      if (to !== "postgres" && to !== "bigquery") note(`${name} has no direct equivalent here`);
      return null;
    default:
      return null;
  }
}

// CREATE TABLE / ALTER TABLE / CAST types, and auto-increment columns.
function typesPass(T, { to, src, noteAt }) {
  const sig = [];
  T.forEach((t, i) => !isSp(t) && sig.push(i));
  const S = (k) => T[sig[k]];
  const typeAt = (k) => {
    // a type at sig index k: NAME [PRECISION | VARYING | WITH TIME ZONE] [(args)]
    const t = S(k);
    if (!t || t.type !== "word") return null;
    let name = U(t);
    let end = k;
    if (name === "DOUBLE" && U(S(k + 1)) === "PRECISION") { name = "DOUBLE PRECISION"; end = k + 1; }
    if (name === "CHARACTER" && U(S(k + 1)) === "VARYING") { name = "CHARACTER VARYING"; end = k + 1; }
    if (!TYPE_KIND[name] && name !== "CHAR" && name !== "NCHAR") return null;
    let args = null;
    if (isOp(S(end + 1), "(")) {
      const close = matchParen(T, sig[end + 1]);
      args = text(T, sig[end + 1], close);
      end = sig.indexOf(close);
    }
    if (U(S(end + 1)) === "WITH" && U(S(end + 2)) === "TIME" && U(S(end + 3)) === "ZONE") { args = (args ?? "") + " WITH TIME ZONE"; end += 3; }
    else if (U(S(end + 1)) === "WITHOUT" && U(S(end + 2)) === "TIME" && U(S(end + 3)) === "ZONE") end += 3;
    return { name, args, end };
  };
  const replaceType = (k, inCast) => {
    const ty = typeAt(k);
    if (!ty) return null;
    if ((ty.name === "CHAR" || ty.name === "NCHAR") && inCast && src === "mysql" && !ty.args) {
      const out = mapType("VARCHAR", "(MAX)", to, src, { inCast });
      if (out) put(T, sig[k], sig[ty.end], to === "oracle" ? "VARCHAR2(4000)" : out);
      return ty;
    }
    if (ty.name === "CHAR" || ty.name === "NCHAR") {
      if (to === "bigquery") put(T, sig[k], sig[ty.end], "STRING");
      else if (to === "mysql" && inCast) put(T, sig[k], sig[ty.end], `CHAR${ty.args && !/WITH/.test(ty.args) ? ty.args : ""}`);
      return ty;
    }
    const out = mapType(ty.name, ty.args && !/^ WITH/.test(ty.args) ? ty.args.replace(/ WITH TIME ZONE$/, "") : null, to, src, { inCast, nationalOk: src === "sqlserver" || /^N/.test(ty.name) });
    if (out && out !== text(T, sig[k], sig[ty.end])) put(T, sig[k], sig[ty.end], out);
    return ty;
  };

  for (let k = 0; k < sig.length; k++) {
    const t = S(k);
    const w = U(t);
    // CAST(x AS type)
    if (w === "AS" && k > 0) {
      let d = 0;
      let castLike = false;
      for (let j = k - 1; j >= 0; j--) {
        if (isOp(S(j), ")")) d++;
        else if (isOp(S(j), "(")) { if (d === 0) { castLike = /^(CAST|TRY_CAST|SAFE_CAST)$/.test(U(S(j - 1))); break; } d--; }
      }
      if (castLike) replaceType(k + 1, true);
      continue;
    }
    // CREATE TABLE name ( col type …, … )
    if (w === "TABLE" && /^(CREATE|TEMPORARY|TEMP|EXISTS)$/.test(U(S(k - 1))) || (w === "EXISTS" && U(S(k - 3)) === "TABLE")) {
      let j = k + 1;
      while (S(j) && !isOp(S(j), "(") && U(S(j)) !== "AS") j++;
      if (!isOp(S(j), "(")) continue;
      const close = sig.indexOf(matchParen(T, sig[j]));
      let item = j + 1;
      while (item < close) {
        let d = 0;
        let end = item;
        for (; end < close; end++) {
          if (isOp(S(end), "(")) d++;
          else if (isOp(S(end), ")")) d--;
          else if (d === 0 && isOp(S(end), ",")) break;
        }
        columnDef(item, end - 1);
        item = end + 1;
      }
      k = close;
      continue;
    }
    // ALTER TABLE t ADD [COLUMN] c type / ALTER COLUMN c [TYPE] type
    if ((w === "ADD" || w === "COLUMN") && U(S(k - 1)) !== "ADD" && (S(k + 1)?.type === "word" || S(k + 1)?.type === "qident")) {
      const n = U(S(k + 1)) === "COLUMN" ? k + 2 : k + 1;
      if (isConstraintItem([S(n), S(n + 1)])) continue;
      replaceType(U(S(n + 1)) === "TYPE" ? n + 2 : n + 1, false);
    }
  }

  function columnDef(a, b) {
    const first = S(a);
    if (!first || isConstraintItem([first, S(a + 1)])) return;
    const ty = typeAt(a + 1);
    let identity = false;
    let kind = null;
    if (ty && (ty.name === "SERIAL" || ty.name === "BIGSERIAL" || ty.name === "SMALLSERIAL")) {
      identity = true;
      kind = ty.name === "BIGSERIAL" ? "bigint" : "int";
      put(T, sig[a + 1], sig[ty.end], TYPE_OUT[kind][to]);
    } else if (ty) replaceType(a + 1, false);
    // identity markers
    for (let j = (ty ? ty.end : a) + 1; j <= b; j++) {
      const w = U(S(j));
      if (w === "AUTO_INCREMENT" || w === "AUTOINCREMENT") { identity = true; drop(T, sig[j], sig[j]); }
      else if (w === "UNSIGNED" && to !== "mysql") drop(T, sig[j], sig[j]);
      else if (w === "IDENTITY" && U(S(j - 1)) !== "AS") {
        identity = true;
        let e = j;
        if (isOp(S(j + 1), "(")) e = sig.indexOf(matchParen(T, sig[j + 1]));
        drop(T, sig[j], sig[e]);
        j = e;
      } else if (w === "GENERATED" && /^(ALWAYS|BY)$/.test(U(S(j + 1)))) {
        let e = j + 1;
        while (e <= b && U(S(e)) !== "IDENTITY") e++;
        if (isOp(S(e + 1), "(")) e = sig.indexOf(matchParen(T, sig[e + 1]));
        identity = true;
        drop(T, sig[j], sig[e]);
        j = e;
      }
    }
    if (!identity) return;
    const at = ty ? sig[ty.end] : sig[a];
    const mark = { postgres: "GENERATED BY DEFAULT AS IDENTITY", oracle: "GENERATED BY DEFAULT AS IDENTITY", mysql: "AUTO_INCREMENT", sqlserver: "IDENTITY(1,1)", snowflake: "AUTOINCREMENT", sqlite: "", bigquery: "" }[to];
    if (to === "sqlite") {
      put(T, at, at, "INTEGER");
      // INTEGER PRIMARY KEY is SQLite's auto-increment
      const pk = [...Array(b - a + 1).keys()].map((x) => x + a).find((j) => U(S(j)) === "KEY" && U(S(j - 1)) === "PRIMARY");
      if (pk === undefined) noteAt(first.line)("SQLite auto-increment needs the column to be INTEGER PRIMARY KEY");
      return;
    }
    if (to === "bigquery") return void noteAt(first.line)("BigQuery has no auto-increment columns; use GENERATE_UUID() or ROW_NUMBER()");
    T[at] = { ...T[at], type: "word", value: `${T[at].value} ${mark}` };
  }
}

// LIMIT n [OFFSET m] / LIMIT m, n / TOP n / OFFSET m ROWS FETCH NEXT n ROWS ONLY → the target's form.
function limitPass(T, { to, noteAt }) {
  // query blocks: the tokens at one paren depth, split by ";"
  const blocks = [];
  const stack = [{ idx: [] }];
  T.forEach((t, i) => {
    if (isOp(t, "(")) { stack.at(-1).idx.push(i); stack.push({ idx: [], open: i }); return; }
    if (isOp(t, ")")) { const b = stack.pop(); if (b) blocks.push(b); if (!stack.length) stack.push({ idx: [] }); stack.at(-1).idx.push(i); return; }
    if (isOp(t, ";") && stack.length === 1) { blocks.push(stack.pop()); stack.push({ idx: [] }); return; }
    if (!isSp(t)) stack.at(-1).idx.push(i);
  });
  blocks.push(...stack);

  for (const b of blocks) {
    const I = b.idx;
    const W = (k) => U(T[I[k]]);
    const selectAt = I.findIndex((i) => U(T[i]) === "SELECT");
    if (selectAt < 0) continue;
    const line = T[I[selectAt]].line;
    let limit = null;
    let offset = null;
    let hasOrder = false;
    let unions = 0;
    const kill = [];
    let tailAt = null; // where the limit clause sat
    for (let k = selectAt; k < I.length; k++) {
      const w = W(k);
      if (w === "ORDER" && W(k + 1) === "BY") hasOrder = true;
      if (/^(UNION|INTERSECT|EXCEPT|MINUS)$/.test(w)) unions++;
      // a column called top/limit/offset isn't a clause: a count must follow
      if (w === "TOP" && k > 0 && /^(SELECT|DISTINCT|ALL)$/.test(W(k - 1)) && isCount(T[I[k + 1]])) {
        let e = k + 1;
        let v;
        if (isOp(T[I[e]], "(")) { v = text(T, I[e] + 1, matchParen(T, I[e]) - 1); e = I.indexOf(matchParen(T, I[e])); }
        else v = T[I[e]]?.value;
        if (W(e + 1) === "PERCENT") { noteAt(line)("TOP … PERCENT has no equivalent; left as is"); continue; }
        if (W(e + 1) === "WITH" && W(e + 2) === "TIES") { noteAt(line)("TOP … WITH TIES: use FETCH FIRST … ROWS WITH TIES"); continue; }
        if (unions && to !== "sqlserver") noteAt(line)("TOP inside a UNION part; check where the LIMIT should go");
        limit = v;
        kill.push([I[k], I[e]]);
        k = e;
      } else if (w === "LIMIT" && isCount(T[I[k + 1]])) {
        const a = T[I[k + 1]]?.value;
        if (isOp(T[I[k + 2]], ",")) { offset = a; limit = T[I[k + 3]]?.value; kill.push([I[k], I[k + 3]]); tailAt ??= I[k]; k += 3; }
        else { limit = a; kill.push([I[k], I[k + 1]]); tailAt ??= I[k]; k += 1; }
      } else if (w === "OFFSET" && isCount(T[I[k + 1]])) {
        offset = T[I[k + 1]]?.value;
        let e = k + 1;
        if (/^ROWS?$/.test(W(k + 2))) e = k + 2;
        kill.push([I[k], I[e]]);
        tailAt ??= I[k];
        k = e;
      } else if (w === "FETCH" && /^(FIRST|NEXT)$/.test(W(k + 1))) {
        limit = T[I[k + 2]]?.value;
        let e = k + 2;
        while (e < I.length && W(e) !== "ONLY" && W(e) !== "TIES") e++;
        if (W(e) === "TIES") { noteAt(line)("FETCH … WITH TIES has no LIMIT equivalent"); limit = null; continue; }
        kill.push([I[k], I[e]]);
        tailAt ??= I[k];
        k = e;
      }
    }
    // FROM DUAL
    if (to !== "oracle" && to !== "mysql") {
      for (let k = selectAt; k < I.length - 1; k++) if (W(k) === "FROM" && W(k + 1) === "DUAL") kill.push([I[k], I[k + 1]]);
    }
    if (to === "oracle") {
      // every SELECT part needs FROM
      let k = selectAt;
      while (k < I.length) {
        if (W(k) !== "SELECT") { k++; continue; }
        let e = k + 1;
        let hasFrom = false;
        while (e < I.length && !/^(UNION|INTERSECT|EXCEPT|MINUS|ORDER|LIMIT|OFFSET|FETCH)$/.test(W(e))) { if (W(e) === "FROM") hasFrom = true; e++; }
        if (!hasFrom) { const last = I[e - 1]; T[last] = { ...T[last], value: T[last].value + " FROM DUAL" }; }
        k = e;
      }
    }
    if (limit === null && offset === null) { kill.forEach(([a, z]) => drop(T, a, z)); continue; }
    kill.forEach(([a, z]) => drop(T, a, z));

    const endTok = I.at(-1);
    const append = (s) => {
      // place where the old clause was, else at the end of the block
      if (tailAt != null && T[tailAt].value === "") {
        let k = tailAt - 1;
        while (k >= 0 && T[k].value === "") k--;
        T[tailAt] = { ...T[tailAt], value: (k >= 0 && /\s$/.test(T[k].value) ? "" : " ") + s.trim() };
      }
      else T[endTok] = { ...T[endTok], value: T[endTok].value + " " + s.trim() };
    };
    if (["postgres", "mysql", "sqlite", "snowflake", "bigquery"].includes(to)) {
      if (limit == null && to === "mysql") append(`LIMIT ${offset}, 18446744073709551615`);
      else if (limit == null && to === "sqlite") append(`LIMIT -1 OFFSET ${offset}`);
      else append(`${limit != null ? `LIMIT ${limit}` : ""}${offset != null ? ` OFFSET ${offset}` : ""}`);
    } else if (to === "sqlserver" && offset == null) {
      const s = I[selectAt];
      const after = U(T[I[selectAt + 1]]) === "DISTINCT" ? I[selectAt + 1] : s;
      T[after] = { ...T[after], value: `${T[after].value} TOP ${limit}` };
    } else {
      // SQL Server with OFFSET, Oracle, standard SQL
      if (to === "sqlserver" && !hasOrder) append("ORDER BY (SELECT NULL)");
      const parts = [];
      if (offset != null) parts.push(`OFFSET ${offset} ROWS`);
      if (limit != null) parts.push(`FETCH ${offset != null ? "NEXT" : "FIRST"} ${limit} ROWS ONLY`);
      if (to === "sqlserver" && !hasOrder) { T[endTok] = { ...T[endTok], value: T[endTok].value + " " + parts.join(" ") }; }
      else append(parts.join(" "));
    }
  }
}

export function run(input, params) {
  return convert(input, params);
}
