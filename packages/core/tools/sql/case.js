// sql.case — change the case of table and column names in SQL (snake_case, camelCase…),
// leaving keywords, strings, functions, comments and dbt/Jinja alone.
import { lex, KEYWORDS, FUNCTIONS, TYPES, keywordAsName, NAME_STYLES, caseName, isPlainName, quoteName, DIALECT_NAMES, needSql } from "./lex.js";
import { toText } from "../shared.js";

export const manifest = {
  id: "sql.case",
  title: "SQL name case changer",
  description: "Rename every table and column in SQL to snake_case, camelCase, PascalCase or UPPER_CASE, and add or drop quotes. Keywords, strings and functions stay as they are.",
  category: "sql",
  tags: ["sql", "case", "rename", "snake", "camel", "pascal", "identifiers", "columns", "tables", "metadata", "ddl", "quotes"],
  input: { type: "sql" },
  output: { type: "sql" },
  params: {
    type: "object",
    properties: {
      names: { type: "string", enum: ["snake", "camel", "pascal", "upper", "lower", "keep"], default: "snake", description: "Names" },
      keywords: { type: "string", enum: ["keep", "upper", "lower"], default: "keep", description: "Keywords" },
      quotes: { type: "string", enum: ["keep", "add", "remove"], default: "keep", description: "Quotes" },
      dialect: { type: "string", enum: DIALECT_NAMES, default: "postgres", description: "Quote style" },
    },
  },
  limits: { desktopMB: 20, mobileMB: 5 },
  runtimes: ["browser", "node"],
  examples: ["sql case schema.sql --names snake", "sql case --names camel --quotes remove", "sql case --keywords upper --quotes add --dialect mysql"],
};

// A word before "(" is a function call, except right after these (table names in DDL/DML).
const NAME_BEFORE_PAREN = /(^|\s)(INTO|TABLE|EXISTS|VIEW|ON|REFERENCES|INDEX|UPDATE|JOIN|FROM)$/i;

const AFTER_AS = new Set(["SELECT", "WITH", "VALUES", "TABLE", "MATERIALIZED", "NOT", "ON", "BEGIN", "IDENTITY", "DEFAULT", "CASE", "CAST", "NULL"]);

/**
 * Walk the tokens and give each one a role: "name" (table/column/alias),
 * "keyword", "function" or null (everything else).
 */
export function roles(tokens) {
  const sigIdx = [];
  tokens.forEach((t, i) => t.type !== "space" && t.type !== "comment" && sigIdx.push(i));
  const out = new Array(tokens.length).fill(null);
  sigIdx.forEach((i, k) => {
    const t = tokens[i];
    const prev = tokens[sigIdx[k - 1]];
    const next = tokens[sigIdx[k + 1]];
    if (t.type === "qident") return void (out[i] = "name");
    if (t.type !== "word") return;
    const w = t.value.toUpperCase();
    const dotted = (prev?.type === "op" && prev.value === ".") || (next?.type === "op" && next.value === ".");
    if (dotted) return void (out[i] = "name");
    if (next?.type === "op" && next.value === "(") {
      const afterNameKw = prev?.type === "word" && NAME_BEFORE_PAREN.test(prev.value) && !KEYWORDS.has(w);
      if (!afterNameKw) return void (out[i] = FUNCTIONS.has(w) || !KEYWORDS.has(w) ? "function" : "keyword");
    }
    if (keywordAsName(prev, t, next)) return void (out[i] = "name"); // select order, date from t
    if (TYPES.has(w)) return void (out[i] = "keyword");
    // "AS last", "AS key": an alias even if it's a keyword ("AS SELECT" in a view is not)
    if (prev?.type === "word" && prev.value.toUpperCase() === "AS" && !AFTER_AS.has(w)) return void (out[i] = "name");
    out[i] = KEYWORDS.has(w) ? "keyword" : "name";
  });
  return out;
}

export function run(input, { names = "snake", keywords = "keep", quotes = "keep", dialect = "postgres" } = {}) {
  const text = toText(input);
  needSql(text);
  const tokens = lex(text);
  const role = roles(tokens);
  return tokens.map((t, i) => {
    if (role[i] === "keyword" || (role[i] === "function" && FUNCTIONS.has(t.value.toUpperCase()))) return keywords === "upper" ? t.value.toUpperCase() : keywords === "lower" ? t.value.toLowerCase() : t.value;
    if (role[i] !== "name") return t.value;
    const raw = t.type === "qident" ? t.name : t.value;
    if (raw.startsWith("#")) return t.value; // SQL Server #temp tables
    const name = names === "keep" ? raw : caseName(raw, names);
    if (quotes === "add") return quoteName(name, dialect);
    if (t.type === "qident" && (quotes === "keep" || !isPlainName(name))) {
      return quotes === "keep" ? requote(t, name) : quoteName(name, dialect);
    }
    // a new name that needs quotes (but a keyword used bare stays bare: quoting would change which column it means)
    if (t.type === "word" && name !== raw && !isPlainName(name) && isPlainName(raw)) return quoteName(name, dialect);
    return name;
  }).join("");
}

// Same quote style as the original token.
function requote(t, name) {
  if (t.quote === "[") return `[${name.replace(/]/g, "]]")}]`;
  return t.quote + name.replaceAll(t.quote, t.quote + t.quote) + t.quote;
}
