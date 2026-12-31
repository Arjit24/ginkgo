// A small SELECT-only SQL engine for CSV tables. No dependencies, no DOM.
//
// Supports: WITH name AS (…) · SELECT [DISTINCT] … FROM t [AS a] [INNER|LEFT|CROSS JOIN … ON/USING …]
// WHERE · GROUP BY · HAVING · ORDER BY [ASC|DESC] [NULLS FIRST|LAST] · LIMIT/OFFSET ·
// UNION [ALL] · CASE · CAST · IN · LIKE · BETWEEN · IS [NOT] NULL · scalar functions
// and aggregates (COUNT SUM AVG MIN MAX MEDIAN STDEV GROUP_CONCAT) · subqueries in FROM,
// as a value, in IN (…) and in EXISTS (…), including ones that read the outer row.
// Not supported (clear errors): WITH RECURSIVE, window functions, RIGHT/FULL joins,
// anything that writes. Division is real division (7/2 = 3.5), as in most data tools.
//
// Text → tokens → tree (Parser) → functions (prepareQuery, compile) → rows (run()).
// A query is prepared once and can run many times: a subquery that reads the outer
// row runs again only for outer values it hasn't seen (see nested()).

import { fail } from "../../errors.js";
import { toNumber } from "./csv.js";

const KEYWORDS = new Set([
  "SELECT", "DISTINCT", "ALL", "FROM", "WHERE", "GROUP", "BY", "HAVING", "ORDER", "ASC", "DESC", "LIMIT", "OFFSET",
  "AS", "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "OUTER", "CROSS", "ON", "USING", "AND", "OR", "NOT", "NULL", "IS",
  "IN", "LIKE", "BETWEEN", "CASE", "WHEN", "THEN", "ELSE", "END", "CAST", "UNION", "TRUE", "FALSE",
]);
const MAX_ROWS = 2_000_000;
const MAX_REMEMBERED = 50_000; // results a subquery keeps, one per outer value

// ── values ──

const STRICT_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;

/** A CSV cell as a SQL value: "" → NULL, plain numbers → number ("007" stays text). */
export function typed(cell) {
  if (cell == null || cell === "") return null;
  if (STRICT_NUMBER.test(cell)) {
    const n = Number(cell);
    if (Number.isFinite(n) && (Number.isSafeInteger(n) || /[.eE]/.test(cell))) return n;
  }
  return cell;
}

/** A value's number, or null (text that isn't a number counts as empty in maths). */
export function toNum(v) {
  if (v === null) return null;
  if (typeof v === "number") return v;
  const n = toNumber(String(v));
  return Number.isNaN(n) ? null : n;
}

/** SQL value → CSV cell. */
export function fmt(v) {
  if (v === null) return "";
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(15)));
  return String(v);
}

/** Order two non-null values: numbers numerically, text by code point, numbers before text. */
export function compare(x, y) {
  if (typeof x === "number" && typeof y === "number") return x < y ? -1 : x > y ? 1 : 0;
  if (typeof x === "number" || typeof y === "number") {
    const a = toNum(x);
    const b = toNum(y);
    if (a !== null && b !== null) return a < b ? -1 : a > b ? 1 : 0;
    return typeof x === "number" ? -1 : 1;
  }
  const a = String(x);
  const b = String(y);
  return a < b ? -1 : a > b ? 1 : 0;
}

/** SQL truth: 1, 0 or null. */
function truth(v) {
  if (v === null) return null;
  if (typeof v === "number") return v !== 0 ? 1 : 0;
  return (toNum(v) ?? 0) !== 0 ? 1 : 0;
}

const key = (v) => (v === null ? "\u0000" : typeof v === "number" ? `n${v}` : `s${v}`);
/** The same for any two values that compare() calls equal (7 and "007"), so a Map can find candidates. */
const looseKey = (v) => (typeof v === "number" ? v : toNum(v) ?? `s${v}`);

// ── tokens ──

function sqlError(message, pos, sql, hint) {
  const before = sql.slice(Math.max(0, pos - 24), pos).replace(/\s+/g, " ");
  const after = sql.slice(pos, pos + 24).replace(/\s+/g, " ");
  return fail("BAD_PARAM", message, hint ?? `Near: ${before}▸${after}`, { position: pos });
}

export function tokenize(sql) {
  const toks = [];
  const n = sql.length;
  let i = 0;
  while (i < n) {
    const c = sql[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "-" && sql[i + 1] === "-") {
      while (i < n && sql[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && sql[i + 1] === "*") {
      const e = sql.indexOf("*/", i + 2);
      i = e < 0 ? n : e + 2;
      continue;
    }
    const start = i;
    if (/\d/.test(c) || (c === "." && /\d/.test(sql[i + 1] ?? ""))) {
      const m = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(sql.slice(i));
      i += m[0].length;
      toks.push({ t: "num", v: Number(m[0]), pos: start, end: i });
      continue;
    }
    if (c === "'" || c === '"' || c === "`" || c === "[") {
      const close = c === "[" ? "]" : c;
      let v = "";
      i++;
      for (;;) {
        if (i >= n) throw sqlError(c === "'" ? "This text is never closed with '." : `This name is never closed with ${close}.`, start, sql);
        if (sql[i] === close) {
          if (close !== "]" && sql[i + 1] === close) {
            v += close;
            i += 2;
            continue;
          }
          i++;
          break;
        }
        v += sql[i++];
      }
      toks.push({ t: c === "'" ? "str" : "qid", v, pos: start, end: i });
      continue;
    }
    const word = /^[A-Za-z_À-￿][\w$À-￿]*/.exec(sql.slice(i));
    if (word) {
      i += word[0].length;
      const up = word[0].toUpperCase();
      toks.push(KEYWORDS.has(up) ? { t: "kw", v: up, pos: start, end: i } : { t: "id", v: word[0], pos: start, end: i });
      continue;
    }
    const two = sql.slice(i, i + 2);
    if (["<=", ">=", "<>", "!=", "==", "||"].includes(two)) {
      toks.push({ t: "op", v: two, pos: start, end: i + 2 });
      i += 2;
      continue;
    }
    if ("=<>+-*/%(),.;".includes(c)) {
      toks.push({ t: "op", v: c, pos: start, end: i + 1 });
      i++;
      continue;
    }
    throw sqlError(`Unexpected character "${c}".`, start, sql);
  }
  toks.push({ t: "eof", v: "", pos: n, end: n });
  return toks;
}

// ── parser ──

const AGGREGATES = new Set(["COUNT", "SUM", "TOTAL", "AVG", "MIN", "MAX", "MEDIAN", "STDEV", "STDDEV", "GROUP_CONCAT", "STRING_AGG"]);
const isAggregate = (node) => AGGREGATES.has(node.name) && !((node.name === "MIN" || node.name === "MAX") && node.args.length > 1);

class Parser {
  constructor(sql) {
    this.sql = sql;
    this.toks = tokenize(sql);
    this.i = 0;
  }
  get peek() {
    return this.toks[this.i];
  }
  next() {
    return this.toks[this.i++];
  }
  isKw(...k) {
    return this.peek.t === "kw" && k.includes(this.peek.v);
  }
  isOp(...o) {
    return this.peek.t === "op" && o.includes(this.peek.v);
  }
  acceptKw(k) {
    if (!this.isKw(k)) return false;
    this.i++;
    return true;
  }
  acceptOp(o) {
    if (!this.isOp(o)) return false;
    this.i++;
    return true;
  }
  expectKw(k) {
    if (!this.acceptKw(k)) this.error(`Expected ${k}`);
  }
  expectOp(o) {
    if (!this.acceptOp(o)) this.error(`Expected "${o}"`);
  }
  isWord(w, ahead = 0) {
    const t = this.toks[this.i + ahead];
    return t?.t === "id" && t.v.toUpperCase() === w;
  }
  /** Does a query start here (or some tokens ahead)? SELECT …, or WITH name … */
  startsQuery(ahead = 0) {
    const [t, after] = [this.toks[this.i + ahead], this.toks[this.i + ahead + 1]];
    return (t?.t === "kw" && t.v === "SELECT") || (this.isWord("WITH", ahead) && (after?.t === "id" || after?.t === "qid"));
  }
  error(msg, tok = this.peek, hint) {
    const near = tok.t === "eof" ? (/^The query ends/.test(msg) ? "" : " at the end of the query") : ` near "${this.sql.slice(tok.pos, tok.end)}"`;
    if (!hint && tok.t === "kw") hint = `${tok.v} is a SQL word. If it's a column name, put it in double quotes: "${this.sql.slice(tok.pos, tok.end)}".`;
    throw sqlError(`${msg}${near}.`, tok.pos, this.sql, hint);
  }

  statement() {
    if (this.peek.t === "eof") throw fail("BAD_PARAM", "Write a query first.", "For example: SELECT * FROM data LIMIT 10");
    const first = String(this.peek.v).toUpperCase();
    if (["INSERT", "UPDATE", "DELETE", "CREATE", "DROP", "ALTER", "REPLACE", "PRAGMA", "ATTACH"].includes(first)) {
      throw fail("BAD_PARAM", `Only SELECT queries work here; ${first} isn't supported.`, "This tool reads your files and never changes them. Save the query's result as a new CSV instead.");
    }
    const query = this.query();
    const semi = this.acceptOp(";");
    if (this.peek.t !== "eof") this.error(semi ? "Only one query at a time" : "Didn't expect this", this.peek, semi ? "Run the queries one by one." : undefined);
    return query;
  }

  /** [WITH …] SELECT … [UNION …] [ORDER BY …] [LIMIT …]: a whole statement, or a subquery inside brackets. */
  query() {
    const ctes = [];
    if (this.isWord("WITH")) {
      this.i++;
      if (this.isWord("RECURSIVE")) this.error("WITH RECURSIVE isn't supported", this.peek, "Plain WITH works: WITH totals AS (SELECT …) SELECT … FROM totals.");
      do {
        const tok = this.peek;
        const name = this.ident();
        if (ctes.some((c) => c.name.toLowerCase() === name.toLowerCase())) this.error("This name is already used in WITH", tok, "Give each one its own name.");
        let columns = null;
        if (this.acceptOp("(")) {
          columns = [];
          do columns.push(this.ident());
          while (this.acceptOp(","));
          this.expectOp(")");
        }
        this.expectKw("AS");
        ctes.push({ name, columns, query: this.bracketed() });
      } while (this.acceptOp(","));
    }
    const selects = [this.select()];
    const ops = [];
    while (this.acceptKw("UNION")) {
      ops.push(this.acceptKw("ALL") ? "all" : "distinct");
      selects.push(this.select());
    }
    let order = [];
    if (this.acceptKw("ORDER")) {
      this.expectKw("BY");
      order = this.orderList();
    }
    let limit = null;
    let offset = null;
    if (this.acceptKw("LIMIT")) {
      limit = this.expr();
      if (this.acceptOp(",")) {
        offset = limit;
        limit = this.expr();
      } else if (this.acceptKw("OFFSET")) offset = this.expr();
    }
    return { ctes, selects, ops, order, limit, offset };
  }

  /** ( query ) */
  bracketed() {
    this.expectOp("(");
    if (!this.startsQuery()) this.error("Expected SELECT", this.peek, "Brackets here hold a query of their own: (SELECT …).");
    const query = this.query();
    this.expectOp(")");
    return query;
  }

  select() {
    this.expectKw("SELECT");
    const distinct = this.acceptKw("DISTINCT");
    if (!distinct) this.acceptKw("ALL");
    const columns = [];
    do columns.push(this.selectItem());
    while (this.acceptOp(","));
    let from = null;
    const joins = [];
    if (this.acceptKw("FROM")) {
      from = this.tableRef();
      for (;;) {
        if (this.acceptOp(",")) {
          joins.push({ kind: "cross", table: this.tableRef() });
          continue;
        }
        let kind = null;
        if (this.acceptKw("CROSS")) kind = "cross";
        else if (this.acceptKw("INNER")) kind = "inner";
        else if (this.acceptKw("LEFT")) {
          this.acceptKw("OUTER");
          kind = "left";
        } else if (this.isKw("RIGHT", "FULL")) this.error(`${this.peek.v} JOIN isn't supported`, this.peek, "Swap the two tables and use LEFT JOIN.");
        if (!kind && !this.isKw("JOIN")) break;
        this.expectKw("JOIN");
        const join = { kind: kind ?? "inner", table: this.tableRef(), on: null, using: null };
        if (join.kind !== "cross") {
          if (this.acceptKw("ON")) join.on = this.expr();
          else if (this.acceptKw("USING")) {
            this.expectOp("(");
            join.using = [];
            do join.using.push(this.ident());
            while (this.acceptOp(","));
            this.expectOp(")");
          } else this.error("Expected ON or USING after the joined table");
        }
        joins.push(join);
      }
    }
    const where = this.acceptKw("WHERE") ? this.expr() : null;
    const groupBy = [];
    if (this.acceptKw("GROUP")) {
      this.expectKw("BY");
      do groupBy.push(this.expr());
      while (this.acceptOp(","));
    }
    const having = this.acceptKw("HAVING") ? this.expr() : null;
    return { distinct, columns, from, joins, where, groupBy, having };
  }

  selectItem() {
    const t = this.peek;
    if (this.acceptOp("*")) return { star: true };
    const [dot, star] = [this.toks[this.i + 1], this.toks[this.i + 2]];
    if ((t.t === "id" || t.t === "qid") && dot.t === "op" && dot.v === "." && star.t === "op" && star.v === "*") {
      this.i += 3;
      return { star: true, table: t.v };
    }
    const start = t.pos;
    const expr = this.expr();
    const text = this.sql.slice(start, this.toks[this.i - 1].end);
    let alias = null;
    if (this.acceptKw("AS")) alias = this.ident();
    else if (this.peek.t === "id" || this.peek.t === "qid") alias = this.ident();
    return { expr, alias, text };
  }

  ident() {
    const t = this.peek;
    if (t.t === "id" || t.t === "qid" || t.t === "str") {
      this.i++;
      return t.v;
    }
    this.error("Expected a name");
  }

  tableRef() {
    const query = this.isOp("(") ? this.bracketed() : null;
    const name = query ? this.unnamed() : this.ident();
    let alias = null;
    if (this.acceptKw("AS")) alias = this.ident();
    else if (this.peek.t === "id" || this.peek.t === "qid") alias = this.ident();
    return { name, alias: alias ?? name, query };
  }

  /** A name for a subquery in FROM that wasn't given one: subquery, subquery2… */
  unnamed() {
    this.subqueries = (this.subqueries ?? 0) + 1;
    return `subquery${this.subqueries > 1 ? this.subqueries : ""}`;
  }

  orderList() {
    const out = [];
    do {
      const expr = this.expr();
      let desc = false;
      if (this.acceptKw("DESC")) desc = true;
      else this.acceptKw("ASC");
      let nulls = null;
      if (this.isWord("NULLS")) {
        this.i++;
        if (this.isWord("FIRST") || this.isWord("LAST")) nulls = this.next().v.toLowerCase();
        else this.error("Expected FIRST or LAST");
      }
      out.push({ expr, desc, nulls });
    } while (this.acceptOp(","));
    return out;
  }

  expr() {
    return this.or();
  }
  or() {
    let l = this.and();
    while (this.acceptKw("OR")) l = { type: "or", l, r: this.and() };
    return l;
  }
  and() {
    let l = this.not();
    while (this.acceptKw("AND")) l = { type: "and", l, r: this.not() };
    return l;
  }
  not() {
    if (this.acceptKw("NOT")) return { type: "not", e: this.not() };
    return this.cmp();
  }
  cmp() {
    let l = this.add();
    for (;;) {
      const t = this.peek;
      if (t.t === "op" && ["=", "==", "!=", "<>", "<", "<=", ">", ">="].includes(t.v)) {
        this.i++;
        if ((this.isKw("ALL") || this.isWord("ANY") || this.isWord("SOME")) && this.toks[this.i + 1].v === "(") {
          this.error("ANY and ALL aren't supported", this.peek, "Use IN (SELECT …), or compare with one value: > (SELECT MAX(…) FROM …).");
        }
        l = { type: "cmp", op: { "==": "=", "<>": "!=" }[t.v] ?? t.v, l, r: this.add() };
        continue;
      }
      if (this.acceptKw("IS")) {
        const neg = this.acceptKw("NOT");
        l = { type: "is", neg, l, r: this.add() };
        continue;
      }
      const save = this.i;
      const neg = this.acceptKw("NOT");
      if (this.acceptKw("IN")) {
        if (this.isOp("(") && this.startsQuery(1)) {
          l = { type: "inQuery", neg, l, query: this.bracketed() };
          continue;
        }
        this.expectOp("(");
        const list = [];
        if (!this.isOp(")")) {
          do list.push(this.expr());
          while (this.acceptOp(","));
        }
        this.expectOp(")");
        l = { type: "in", neg, l, list };
        continue;
      }
      if (this.acceptKw("LIKE")) {
        l = { type: "like", neg, l, r: this.add() };
        continue;
      }
      if (this.acceptKw("BETWEEN")) {
        const lo = this.add();
        this.expectKw("AND");
        l = { type: "between", neg, l, lo, hi: this.add() };
        continue;
      }
      this.i = save;
      return l;
    }
  }
  add() {
    let l = this.mul();
    while (this.isOp("+", "-")) l = { type: "arith", op: this.next().v, l, r: this.mul() };
    return l;
  }
  mul() {
    let l = this.concat();
    while (this.isOp("*", "/", "%")) l = { type: "arith", op: this.next().v, l, r: this.concat() };
    return l;
  }
  concat() {
    let l = this.unary();
    while (this.acceptOp("||")) l = { type: "concat", l, r: this.unary() };
    return l;
  }
  unary() {
    if (this.acceptOp("-")) return { type: "neg", e: this.unary() };
    if (this.acceptOp("+")) return this.unary();
    return this.primary();
  }
  primary() {
    const t = this.peek;
    if (t.t === "num" || t.t === "str") {
      this.i++;
      return { type: "lit", v: t.v };
    }
    if (t.t === "kw") {
      if (this.acceptKw("NULL")) return { type: "lit", v: null };
      if (this.acceptKw("TRUE")) return { type: "lit", v: 1 };
      if (this.acceptKw("FALSE")) return { type: "lit", v: 0 };
      if (this.acceptKw("CASE")) {
        const base = this.isKw("WHEN") ? null : this.expr();
        const whens = [];
        while (this.acceptKw("WHEN")) {
          const w = this.expr();
          this.expectKw("THEN");
          whens.push([w, this.expr()]);
        }
        if (!whens.length) this.error("Expected WHEN");
        const els = this.acceptKw("ELSE") ? this.expr() : null;
        this.expectKw("END");
        return { type: "case", base, whens, els };
      }
      if (this.acceptKw("CAST")) {
        this.expectOp("(");
        const e = this.expr();
        this.expectKw("AS");
        const tok = this.peek;
        const to = String(this.ident()).toUpperCase();
        if (this.acceptOp("(")) while (!this.acceptOp(")")) this.next(); // VARCHAR(20)
        this.expectOp(")");
        return { type: "cast", e, to, tok };
      }
      if (this.isKw("SELECT")) this.error("A query inside a query needs brackets", t, "Write it as (SELECT …).");
      this.error("Didn't expect this");
    }
    if (this.isOp("(") && this.startsQuery(1)) return { type: "subquery", query: this.bracketed() };
    if (this.acceptOp("(")) {
      const e = this.expr();
      this.expectOp(")");
      return e;
    }
    if (this.isWord("EXISTS") && this.toks[this.i + 1].v === "(" && this.startsQuery(2)) {
      this.i++;
      return { type: "exists", query: this.bracketed() };
    }
    if (t.t === "id" || t.t === "qid") {
      this.i++;
      if (t.t === "id" && this.acceptOp("(")) {
        const node = { type: "call", name: t.v.toUpperCase(), args: [], distinct: false, star: false, tok: t };
        if (this.acceptOp("*")) node.star = true;
        else if (!this.isOp(")")) {
          node.distinct = this.acceptKw("DISTINCT");
          do node.args.push(this.expr());
          while (this.acceptOp(","));
        }
        this.expectOp(")");
        if (this.isWord("OVER")) this.error("Window functions (OVER) aren't supported yet");
        return node;
      }
      if (this.acceptOp(".")) {
        const col = this.peek;
        if (col.t !== "id" && col.t !== "qid") this.error("Expected a column name after the dot");
        this.i++;
        return { type: "col", table: t.v, name: col.v };
      }
      return { type: "col", table: null, name: t.v };
    }
    this.error(t.t === "eof" ? "The query ends too early" : "Didn't expect this");
  }
}

export const parse = (sql) => new Parser(String(sql ?? "")).statement();

// ── functions ──

const str = (v) => (v === null ? null : fmt(v));
const dateParts = (v) => {
  const m = /^(\d{4})-(\d{2})(?:-(\d{2}))?/.exec(str(v) ?? "") ?? /^(\d{1,2})[/.](\d{1,2})[/.](\d{4})/.exec(str(v) ?? "");
  if (!m) return null;
  return m[1].length === 4 ? [+m[1], +m[2], m[3] ? +m[3] : 1] : [+m[3], +m[2], +m[1]];
};
const nullIn = (args) => args.some((a) => a === null);

/** name: [minArgs, maxArgs, fn] — fn gets evaluated values. */
const SCALAR = {
  UPPER: [1, 1, (s) => (s === null ? null : str(s).toUpperCase())],
  LOWER: [1, 1, (s) => (s === null ? null : str(s).toLowerCase())],
  LENGTH: [1, 1, (s) => (s === null ? null : [...str(s)].length)],
  TRIM: [1, 1, (s) => (s === null ? null : str(s).trim())],
  LTRIM: [1, 1, (s) => (s === null ? null : str(s).trimStart())],
  RTRIM: [1, 1, (s) => (s === null ? null : str(s).trimEnd())],
  SUBSTR: [2, 3, (s, start, len) => {
    if (s === null || start === null) return null;
    const chars = [...str(s)];
    let from = Math.trunc(toNum(start) ?? 1);
    from = from > 0 ? from - 1 : from < 0 ? Math.max(0, chars.length + from) : 0;
    const n = len === undefined ? chars.length : Math.max(0, Math.trunc(toNum(len) ?? 0));
    return chars.slice(from, from + n).join("");
  }],
  REPLACE: [3, 3, (s, a, b) => (nullIn([s, a, b]) ? null : str(s).split(str(a)).join(str(b)))],
  INSTR: [2, 2, (s, sub) => (nullIn([s, sub]) ? null : str(s).indexOf(str(sub)) + 1)],
  ABS: [1, 1, (x) => (toNum(x) === null ? null : Math.abs(toNum(x)))],
  ROUND: [1, 2, (x, d = 0) => {
    const n = toNum(x);
    if (n === null) return null;
    const f = 10 ** Math.trunc(toNum(d) ?? 0);
    return Math.round((n + Math.sign(n) * Number.EPSILON) * f) / f;
  }],
  FLOOR: [1, 1, (x) => (toNum(x) === null ? null : Math.floor(toNum(x)))],
  CEIL: [1, 1, (x) => (toNum(x) === null ? null : Math.ceil(toNum(x)))],
  COALESCE: [1, Infinity, (...a) => a.find((v) => v !== null) ?? null],
  IFNULL: [2, 2, (a, b) => (a === null ? b : a)],
  NULLIF: [2, 2, (a, b) => (a !== null && b !== null && compare(a, b) === 0 ? null : a)],
  IIF: [3, 3, (c, a, b) => (truth(c) === 1 ? a : b)],
  CONCAT: [1, Infinity, (...a) => a.map((v) => str(v) ?? "").join("")],
  MIN: [2, Infinity, (...a) => (nullIn(a) ? null : a.reduce((m, v) => (compare(v, m) < 0 ? v : m)))],
  MAX: [2, Infinity, (...a) => (nullIn(a) ? null : a.reduce((m, v) => (compare(v, m) > 0 ? v : m)))],
  YEAR: [1, 1, (d) => dateParts(d)?.[0] ?? null],
  MONTH: [1, 1, (d) => dateParts(d)?.[1] ?? null],
  DAY: [1, 1, (d) => (/^\d{4}-\d{2}$/.test(str(d) ?? "") ? null : dateParts(d)?.[2] ?? null)],
  DATE: [1, 1, (d) => {
    const p = dateParts(d);
    return p ? `${p[0]}-${String(p[1]).padStart(2, "0")}-${String(p[2]).padStart(2, "0")}` : null;
  }],
  TYPEOF: [1, 1, (v) => (v === null ? "null" : typeof v === "number" ? (Number.isInteger(v) ? "integer" : "real") : "text")],
};
SCALAR.SUBSTRING = SCALAR.SUBSTR;
SCALAR.CEILING = SCALAR.CEIL;
SCALAR.LEN = SCALAR.LENGTH;

const CASTS = {
  INTEGER: (v) => (toNum(v) === null ? null : Math.trunc(toNum(v))),
  REAL: (v) => toNum(v),
  TEXT: (v) => str(v),
};
for (const t of ["INT", "BIGINT", "SMALLINT"]) CASTS[t] = CASTS.INTEGER;
for (const t of ["FLOAT", "DOUBLE", "NUMERIC", "NUMBER", "DECIMAL"]) CASTS[t] = CASTS.REAL;
for (const t of ["VARCHAR", "CHAR", "STRING"]) CASTS[t] = CASTS.TEXT;

export const FUNCTIONS = [...Object.keys(SCALAR), ...AGGREGATES].sort();

function aggregate(spec, rows) {
  if (spec.star) return rows.length;
  let vals = [];
  for (const r of rows) {
    const v = spec.arg(r, null);
    if (v !== null) vals.push(v);
  }
  if (spec.distinct) {
    const seen = new Set();
    vals = vals.filter((v) => !seen.has(key(v)) && seen.add(key(v)));
  }
  const nums = () => vals.map(toNum).filter((n) => n !== null);
  switch (spec.name) {
    case "COUNT":
      return vals.length;
    case "SUM":
    case "TOTAL": {
      const n = nums();
      return n.length ? n.reduce((a, b) => a + b, 0) : spec.name === "TOTAL" ? 0 : null;
    }
    case "AVG": {
      const n = nums();
      return n.length ? n.reduce((a, b) => a + b, 0) / n.length : null;
    }
    case "MIN":
      return vals.length ? vals.reduce((m, v) => (compare(v, m) < 0 ? v : m)) : null;
    case "MAX":
      return vals.length ? vals.reduce((m, v) => (compare(v, m) > 0 ? v : m)) : null;
    case "MEDIAN": {
      const n = nums().sort((a, b) => a - b);
      if (!n.length) return null;
      const mid = n.length >> 1;
      return n.length % 2 ? n[mid] : (n[mid - 1] + n[mid]) / 2;
    }
    case "STDEV":
    case "STDDEV": {
      const n = nums();
      if (n.length < 2) return null;
      const mean = n.reduce((a, b) => a + b, 0) / n.length;
      return Math.sqrt(n.reduce((a, b) => a + (b - mean) ** 2, 0) / (n.length - 1));
    }
    default: // GROUP_CONCAT, STRING_AGG
      return vals.length ? vals.map(fmt).join(spec.sep) : null;
  }
}

// ── compile expressions to functions (row, aggValues) → value ──

const norm = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_|_$/g, "");

function closest(name, names) {
  const n = norm(name);
  let best = null;
  let bestD = Infinity;
  for (const c of names) {
    const d = editDistance(n, norm(c));
    if (d < bestD) [best, bestD] = [c, d];
  }
  return bestD <= Math.max(2, Math.floor(n.length / 3)) ? best : null;
}

function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

const listNames = (names) => {
  const shown = names.slice(0, 20).map((n) => (/^[A-Za-z_]\w*$/.test(n) ? n : `"${n}"`));
  return shown.join(", ") + (names.length > 20 ? `, … (${names.length} in all)` : "");
};

/**
 * Column index for a col node, or -1 when it isn't a column (caller may try an alias).
 * An unknown table name is an error, unless soft: it may belong to an outer query.
 */
function lookupColumn(scope, node, soft = false) {
  const tbl = node.table?.toLowerCase();
  const pool = scope.cols.map((c, i) => [c, i]).filter(([c]) => !tbl || c.table === tbl);
  if (tbl && !pool.length) {
    if (soft) return -1;
    throw fail("BAD_PARAM", `No table or alias called "${node.table}" in this query.`, `Tables here: ${[...new Set(scope.cols.map((c) => c.tableName))].join(", ") || "none"}.`);
  }
  const tiers = [(c) => c.name === node.name, (c) => c.name.toLowerCase() === String(node.name).toLowerCase(), (c) => norm(c.name) === norm(node.name)];
  for (const test of tiers) {
    const hits = pool.filter(([c]) => test(c));
    if (hits.length > 1) {
      if (hits.every(([c]) => c.table === hits[0][0].table)) {
        throw fail("BAD_PARAM", `"${node.name}" could be more than one column of ${hits[0][0].tableName}.`, "Give each its own name where it's made: SELECT a.id AS a_id, b.id AS b_id.");
      }
      throw fail("BAD_PARAM", `Column "${node.name}" is in more than one table (${hits.map(([c]) => c.tableName).join(", ")}).`, `Say which: ${hits[0][0].tableName}.${node.name}`);
    }
    if (hits.length) return hits[0][1];
  }
  return -1;
}

function missingColumn(scope, node) {
  const names = [...new Set(scope.cols.filter((c) => !node.table || c.table === node.table.toLowerCase()).map((c) => c.name))];
  const close = closest(node.name, names);
  const where = node.table ? ` in ${node.table}` : "";
  if (!names.length) return fail("BAD_PARAM", `No column called "${node.name}": this query has no FROM table.`, "Add FROM data.");
  return fail("BAD_PARAM", `No column called "${node.name}"${where}.`, `${close ? `Did you mean "${close}"? ` : ""}Columns: ${listNames(names)}.`);
}

/**
 * A column of an outer query, as a function that reads it from the row that query
 * is on, or null. `frame` is what a nested query sees of the query around it:
 * { scope, row, parent, reads }. Every query between the two notes the read, so
 * each knows which outer values its result depends on.
 */
function lookupOuter(frame, node) {
  const between = [];
  for (let f = frame; f; f = f.parent) {
    between.push(f);
    const idx = lookupColumn(f.scope, node, true);
    if (idx < 0) continue;
    const read = () => f.row[idx];
    for (const b of between) b.reads.set(`${f.id}.${idx}`, read);
    return read;
  }
  return null;
}

const CMP = { "=": (k) => k === 0, "!=": (k) => k !== 0, "<": (k) => k < 0, "<=": (k) => k <= 0, ">": (k) => k > 0, ">=": (k) => k >= 0 };

function likeRegex(pattern) {
  const body = [...pattern].map((ch) => (ch === "%" ? "[\\s\\S]*" : ch === "_" ? "[\\s\\S]" : ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("");
  return new RegExp(`^${body}$`, "i");
}

/**
 * c = { scope, allowAgg, aggs: [], aliases: Map<lowerName, exprNode> | null, inAgg,
 *       env: { db, ctx }, outer: the frame of the query around this one, or null }
 */
function compile(node, c) {
  const sub = (n) => compile(n, c);
  switch (node.type) {
    case "lit": {
      const v = node.v;
      return () => v;
    }
    case "col": {
      const idx = lookupColumn(c.scope, node, true);
      if (idx >= 0) return (row) => row[idx];
      const alias = !node.table && c.aliases?.get(String(node.name).toLowerCase());
      if (alias) return compile(alias, { ...c, aliases: null });
      const outer = lookupOuter(c.outer, node);
      if (outer) return outer;
      lookupColumn(c.scope, node); // throws if it's the table that doesn't exist
      throw missingColumn(c.scope, node);
    }
    case "and": {
      const [l, r] = [sub(node.l), sub(node.r)];
      return (row, a) => {
        const x = truth(l(row, a));
        if (x === 0) return 0;
        const y = truth(r(row, a));
        if (y === 0) return 0;
        return x === null || y === null ? null : 1;
      };
    }
    case "or": {
      const [l, r] = [sub(node.l), sub(node.r)];
      return (row, a) => {
        const x = truth(l(row, a));
        if (x === 1) return 1;
        const y = truth(r(row, a));
        if (y === 1) return 1;
        return x === null || y === null ? null : 0;
      };
    }
    case "not": {
      const e = sub(node.e);
      return (row, a) => {
        const x = truth(e(row, a));
        return x === null ? null : 1 - x;
      };
    }
    case "cmp": {
      const [l, r, test] = [sub(node.l), sub(node.r), CMP[node.op]];
      return (row, a) => {
        const x = l(row, a);
        const y = r(row, a);
        return x === null || y === null ? null : test(compare(x, y)) ? 1 : 0;
      };
    }
    case "is": {
      const [l, r] = [sub(node.l), sub(node.r)];
      return (row, a) => {
        const x = l(row, a);
        const y = r(row, a);
        const same = x === null || y === null ? x === y : compare(x, y) === 0;
        return same !== node.neg ? 1 : 0;
      };
    }
    case "in": {
      const [l, list] = [sub(node.l), node.list.map(sub)];
      return (row, a) => {
        const x = l(row, a);
        if (x === null) return null;
        let sawNull = false;
        for (const f of list) {
          const y = f(row, a);
          if (y === null) sawNull = true;
          else if (compare(x, y) === 0) return node.neg ? 0 : 1;
        }
        return sawNull ? null : node.neg ? 1 : 0;
      };
    }
    case "subquery": {
      const q = nested(node.query, c, (rows) => {
        if (rows.length > 1) throw fail("BAD_PARAM", `A subquery used as a value gave ${rows.length.toLocaleString("en")} rows; it can give only one.`, "Use a total like MAX(…), add LIMIT 1, or use IN (SELECT …) to match any of them.");
        return rows.length ? rows[0][0] : null;
      });
      oneColumn(q, "used as a value");
      return (row) => q.get(row);
    }
    case "exists": {
      const q = nested(node.query, c, (rows) => (rows.length ? 1 : 0));
      return (row) => q.get(row);
    }
    case "inQuery": {
      const l = sub(node.l);
      const q = nested(node.query, c, valueSet);
      oneColumn(q, "in IN (…)");
      return (row, a) => {
        const set = q.get(row);
        if (!set.size) return node.neg ? 1 : 0; // nothing is in an empty list, not even NULL
        const x = l(row, a);
        if (x === null) return null;
        if (set.has(x)) return node.neg ? 0 : 1;
        return set.hasNull ? null : node.neg ? 1 : 0;
      };
    }
    case "like": {
      const [l, r] = [sub(node.l), sub(node.r)];
      const fixed = node.r.type === "lit" && node.r.v !== null ? likeRegex(String(node.r.v)) : null;
      return (row, a) => {
        const x = l(row, a);
        const p = fixed ?? r(row, a);
        if (x === null || p === null) return null;
        return (fixed ?? likeRegex(fmt(p))).test(fmt(x)) !== node.neg ? 1 : 0;
      };
    }
    case "between": {
      const [l, lo, hi] = [sub(node.l), sub(node.lo), sub(node.hi)];
      return (row, a) => {
        const [x, p, q] = [l(row, a), lo(row, a), hi(row, a)];
        if (x === null || p === null || q === null) return null;
        return (compare(x, p) >= 0 && compare(x, q) <= 0) !== node.neg ? 1 : 0;
      };
    }
    case "arith": {
      const [l, r, op] = [sub(node.l), sub(node.r), node.op];
      return (row, a) => {
        const x = toNum(l(row, a));
        const y = toNum(r(row, a));
        if (x === null || y === null) return null;
        if (op === "+") return x + y;
        if (op === "-") return x - y;
        if (op === "*") return x * y;
        if (y === 0) return null;
        return op === "/" ? x / y : x % y;
      };
    }
    case "concat": {
      const [l, r] = [sub(node.l), sub(node.r)];
      return (row, a) => {
        const x = l(row, a);
        const y = r(row, a);
        return x === null || y === null ? null : fmt(x) + fmt(y);
      };
    }
    case "neg": {
      const e = sub(node.e);
      return (row, a) => {
        const x = toNum(e(row, a));
        return x === null ? null : -x;
      };
    }
    case "case": {
      const base = node.base && sub(node.base);
      const whens = node.whens.map(([w, t]) => [sub(w), sub(t)]);
      const els = node.els ? sub(node.els) : () => null;
      return (row, a) => {
        const b = base?.(row, a);
        for (const [w, t] of whens) {
          const v = w(row, a);
          if (base ? b !== null && v !== null && compare(b, v) === 0 : truth(v) === 1) return t(row, a);
        }
        return els(row, a);
      };
    }
    case "cast": {
      const cast = CASTS[node.to];
      if (!cast) throw fail("BAD_PARAM", `Can't CAST to ${node.to}.`, "Use INTEGER, REAL or TEXT.");
      const e = sub(node.e);
      return (row, a) => cast(e(row, a));
    }
    case "call": {
      if (AGGREGATES.has(node.name) && isAggregate(node)) {
        if (!c.allowAgg) throw fail("BAD_PARAM", `${node.name}() can't be used in WHERE, ON or GROUP BY.`, "To filter on a total, use HAVING after GROUP BY.");
        if (c.inAgg) throw fail("BAD_PARAM", `${node.name}() can't be inside another total.`);
        if (node.star && node.name !== "COUNT") throw fail("BAD_PARAM", `${node.name}(*) isn't valid; only COUNT(*) is.`);
        const concat = node.name === "GROUP_CONCAT" || node.name === "STRING_AGG";
        const max = concat ? 2 : 1;
        if (!node.star && (node.args.length < 1 || node.args.length > max)) throw fail("BAD_PARAM", `${node.name}() takes ${max === 1 ? "one value" : "a value and a separator"}.`);
        const inner = { ...c, inAgg: true };
        const spec = {
          name: node.name,
          star: node.star,
          distinct: node.distinct,
          arg: node.star ? null : compile(node.args[0], inner),
          sep: concat ? (node.args[1] ? fmt(compile(node.args[1], inner)([], null)) : ",") : null,
        };
        const idx = c.aggs.push(spec) - 1;
        return (row, a) => (a ? a[idx] : null);
      }
      const def = SCALAR[node.name];
      if (!def) {
        const close = closest(node.name, FUNCTIONS);
        throw fail("BAD_PARAM", `Unknown function ${node.name}().`, `${close ? `Did you mean ${close}()? ` : ""}Functions: ${FUNCTIONS.join(", ")}.`);
      }
      const [min, max, fn] = def;
      if (node.star || node.args.length < min || node.args.length > max) {
        throw fail("BAD_PARAM", `${node.name}() takes ${min === max ? min : max === Infinity ? `${min} or more` : `${min}–${max}`} value${max === 1 ? "" : "s"}.`);
      }
      const args = node.args.map(sub);
      return (row, a) => fn(...args.map((f) => f(row, a)));
    }
  }
  throw fail("INTERNAL", `Unknown SQL node ${node.type}.`);
}

// ── nested queries ──

const NO_COLUMNS = { cols: [] };
let frames = 0;

/**
 * Prepare a query inside another. get(row) gives shape(rows) for the outer row.
 * The answer is remembered per set of outer values the query reads: one that
 * reads none runs once, and one that reads a customer id runs once per customer.
 */
function nested(query, c, shape) {
  const frame = { id: ++frames, scope: c.scope, row: null, parent: c.outer ?? null, reads: new Map() };
  const q = prepareQuery(query, c.env, frame);
  const reads = [...frame.reads.values()];
  const seen = new Map();
  return {
    columns: q.columns,
    get(row) {
      frame.row = row;
      const k = reads.map((read) => key(read())).join("\u0001");
      if (seen.has(k)) return seen.get(k);
      const value = shape(q.run());
      if (seen.size >= MAX_REMEMBERED) seen.clear();
      seen.set(k, value);
      return value;
    },
  };
}

function oneColumn(q, where) {
  if (q.columns.length !== 1) throw fail("BAD_PARAM", `A subquery ${where} needs one column; this one has ${q.columns.length}.`, "Select just the column you need.");
}

/** Rows of one column → a set to test values against, equal as compare() sees it. */
function valueSet(rows) {
  const buckets = new Map();
  let hasNull = false;
  for (const [v] of rows) {
    if (v === null) {
      hasNull = true;
      continue;
    }
    const k = looseKey(v);
    const b = buckets.get(k);
    if (!b) buckets.set(k, [v]);
    else if (!b.includes(v)) b.push(v);
  }
  return { size: rows.length, hasNull, has: (x) => !!buckets.get(looseKey(x))?.some((v) => compare(x, v) === 0) };
}

/** A subquery in FROM, or a WITH query, as a table. Its rows are worked out when first needed. */
function derivedTable({ name, columns, query }, env, outer) {
  const q = nested(query, { scope: NO_COLUMNS, env, outer }, (rows) => rows);
  if (columns && columns.length !== q.columns.length) {
    throw fail("BAD_PARAM", `${name} names ${columns.length} column${columns.length === 1 ? "" : "s"}, but its query has ${q.columns.length}.`);
  }
  return { names: [name.toLowerCase()], head: columns ?? q.columns, rows: () => q.get([]) };
}

const rowsOf = (table) => (typeof table.rows === "function" ? table.rows() : table.rows);

// ── execution ──

function findTable(db, ref) {
  const t = db.find((x) => x.names.includes(String(ref.name).toLowerCase()));
  if (!t) {
    const all = db.map((x) => x.names[0]);
    const close = closest(ref.name, db.flatMap((x) => x.names));
    const data = db.find((x) => x.names.includes("data"));
    throw fail("BAD_PARAM", `No table called "${ref.name}".`, `${close ? `Did you mean ${close}? ` : ""}Tables: ${all.join(", ")}${data && data.names[0] !== "data" ? ` (${data.names[0]} is also called data)` : ""}.`);
  }
  return t;
}

const tableCols = (t, alias) => t.head.map((name) => ({ table: alias.toLowerCase(), tableName: alias, name }));

/** AND-ed parts of an expression. */
const conjuncts = (n) => (n?.type === "and" ? [...conjuncts(n.l), ...conjuncts(n.r)] : n ? [n] : []);

function joinRows(left, right, { kind, pairs, residual, width }, ctx) {
  const out = [];
  const nulls = Array(width).fill(null);
  const push = (r) => {
    out.push(r);
    if (out.length > MAX_ROWS) throw fail("TOO_LARGE", `This join makes more than ${MAX_ROWS.toLocaleString("en")} rows.`, "Add an ON condition that matches rows, or filter first.");
    if ((out.length & 0x3fff) === 0) ctx?.checkCancelled();
  };
  const keep = (row) => !residual || truth(residual(row, null)) === 1;
  // The key only finds candidates: "007" and "0007" share one, and so do 7 and "007".
  // same() then decides as WHERE does, with compare(). Where neither column has a number,
  // only identical texts are equal, so the text is the key: long ids ("1234567890123456789")
  // would otherwise share one by the hundred, being too close together to tell apart as numbers.
  const hasNumber = (rows, at) => rows.some((r) => typeof r[at] === "number");
  const keyFns = pairs.map(([a, b]) => (hasNumber(right, b) || hasNumber(left, a) ? looseKey : (v) => v));
  const jkey = (row, side) => {
    if (pairs.length === 1) {
      const v = row[pairs[0][side]];
      return v === null ? null : keyFns[0](v);
    }
    const parts = [];
    for (let i = 0; i < pairs.length; i++) {
      const v = row[pairs[i][side]];
      if (v === null) return null;
      parts.push(keyFns[i](v));
    }
    return parts.join("\u0001");
  };
  const same = (l, r) => {
    for (const [a, b] of pairs) if (l[a] !== r[b] && compare(l[a], r[b]) !== 0) return false;
    return true;
  };
  if (pairs.length) {
    const index = new Map();
    for (const r of right) {
      const k = jkey(r, 1);
      if (k === null) continue;
      const b = index.get(k);
      if (b) b.push(r);
      else index.set(k, [r]);
    }
    for (const l of left) {
      const k = jkey(l, 0);
      let matched = false;
      for (const r of (k !== null && index.get(k)) || []) {
        if (!same(l, r)) continue;
        const row = l.concat(r);
        if (keep(row)) (push(row), (matched = true));
      }
      if (!matched && kind === "left") push(l.concat(nulls));
    }
  } else {
    if (left.length * right.length > MAX_ROWS * 5) {
      throw fail("TOO_LARGE", `Joining ${left.length.toLocaleString("en")} × ${right.length.toLocaleString("en")} rows without a matching condition is too big.`, "Join ON a column that both tables share, e.g. ON a.id = b.id.");
    }
    for (const l of left) {
      let matched = false;
      for (const r of right) {
        const row = l.concat(r);
        if (keep(row)) (push(row), (matched = true));
      }
      if (!matched && kind === "left") push(l.concat(nulls));
      ctx?.checkCancelled();
    }
  }
  return out;
}

/** FROM + JOINs → { scope, rows(), varies }. varies: the rows depend on the outer row. */
function prepareSource(sel, env, outer) {
  if (!sel.from) return { scope: NO_COLUMNS, rows: () => [[]], varies: false };
  const tableFor = (ref) => (ref.query ? derivedTable(ref, env, outer) : findTable(env.db, ref));
  const first = tableFor(sel.from);
  let scope = { cols: tableCols(first, sel.from.alias) };
  const joins = [];
  const used = new Set([sel.from.alias.toLowerCase()]);
  for (const j of sel.joins) {
    const t = tableFor(j.table);
    const alias = j.table.alias.toLowerCase();
    if (used.has(alias)) throw fail("BAD_PARAM", `"${j.table.alias}" is used twice in FROM.`, `Give one an alias: JOIN ${j.table.name} AS b`);
    used.add(alias);
    const leftWidth = scope.cols.length;
    const rightCols = tableCols(t, j.table.alias);
    const joined = { cols: [...scope.cols, ...rightCols] };
    const pairs = [];
    const rest = [];
    if (j.using) {
      for (const name of j.using) {
        const li = lookupColumn(scope, { name });
        const ri = lookupColumn({ cols: rightCols }, { name });
        if (li < 0) throw missingColumn(scope, { name });
        if (ri < 0) throw missingColumn({ cols: rightCols }, { name, table: j.table.alias });
        pairs.push([li, ri]);
      }
    }
    for (const part of conjuncts(j.on)) {
      if (part.type === "cmp" && part.op === "=" && part.l.type === "col" && part.r.type === "col") {
        const a = lookupColumn(joined, part.l, true);
        const b = lookupColumn(joined, part.r, true);
        if (a >= 0 && b >= 0 && (a < leftWidth) !== (b < leftWidth)) {
          pairs.push(a < leftWidth ? [a, b - leftWidth] : [b, a - leftWidth]);
          continue;
        }
      }
      rest.push(part);
    }
    const residual = rest.length ? compile(rest.reduce((l, r) => ({ type: "and", l, r })), { scope: joined, allowAgg: false, aggs: [], env, outer }) : null;
    joins.push({ table: t, how: { kind: j.kind, pairs, residual, width: rightCols.length } });
    scope = joined;
  }
  const make = () => joins.reduce((rows, j) => joinRows(rows, rowsOf(j.table), j.how, env.ctx), rowsOf(first));
  const varies = !!outer?.reads.size; // something above read the outer row
  let kept = null;
  return { scope, varies, rows: () => (varies ? make() : (kept ??= make())) };
}

/**
 * WHERE col = <a column of the outer query>: the subquery's rows can be looked up
 * by that column instead of all being read for every outer row. Finds the first
 * such condition → { at: column index, value() }, or null.
 */
function findProbe(where, scope, aliases, outer) {
  for (const part of conjuncts(where)) {
    if (part.type !== "cmp" || part.op !== "=") continue;
    for (const [inner, other] of [[part.l, part.r], [part.r, part.l]]) {
      if (inner.type !== "col" || other.type !== "col") continue;
      const at = lookupColumn(scope, inner, true);
      if (at < 0 || lookupColumn(scope, other, true) >= 0) continue;
      if (!other.table && aliases.has(String(other.name).toLowerCase())) continue;
      const value = lookupOuter(outer, other);
      if (value) return { at, value };
    }
  }
  return null;
}

function indexBy(rows, at) {
  const index = new Map();
  for (const r of rows) {
    if (r[at] === null) continue;
    const k = looseKey(r[at]);
    const b = index.get(k);
    if (b) b.push(r);
    else index.set(k, [r]);
  }
  return index;
}

/** One SELECT → { columns, run() → [{ vals, keys }] } (keys = ORDER BY values per row). */
function prepareSelect(sel, env, outer, order = []) {
  const src = prepareSource(sel, env, outer);
  const { scope } = src;
  const aliasMap = new Map(sel.columns.filter((c) => c.alias).map((c) => [String(c.alias).toLowerCase(), c.expr]));
  const plain = { scope, allowAgg: false, aggs: [], env, outer };
  const where = sel.where && compile(sel.where, { ...plain, aliases: aliasMap });
  const probe = where && outer && !src.varies ? findProbe(sel.where, scope, aliasMap, outer) : null;
  let index = null;

  const aggs = [];
  const cc = { scope, allowAgg: true, aggs, aliases: null, env, outer };
  const out = [];
  for (const item of sel.columns) {
    if (item.star) {
      if (!sel.from) throw fail("BAD_PARAM", "SELECT * needs a FROM table.", "For example: SELECT * FROM data");
      const tbl = item.table?.toLowerCase();
      const cols = scope.cols.map((col, i) => [col, i]).filter(([col]) => !tbl || col.table === tbl);
      if (tbl && !cols.length) throw fail("BAD_PARAM", `No table or alias called "${item.table}" in this query.`);
      for (const [col, i] of cols) out.push({ name: col.name, fn: (r) => r[i] });
    } else {
      out.push({ name: item.alias ?? (item.expr.type === "col" ? item.expr.name : item.text), fn: compile(item.expr, cc), expr: item.expr });
    }
  }

  const position = (n, what) => {
    if (!Number.isInteger(n) || n < 1 || n > out.length) throw fail("BAD_PARAM", `${what} ${n} is out of range: the query has ${out.length} column${out.length === 1 ? "" : "s"}.`);
    return n - 1;
  };
  const groupFns = sel.groupBy.map((g) => {
    if (g.type === "lit" && typeof g.v === "number") {
      const k = position(g.v, "GROUP BY");
      if (!out[k].expr) throw fail("BAD_PARAM", "GROUP BY a number must point at a single expression, not *.");
      return compile(out[k].expr, { ...plain, aliases: null });
    }
    return compile(g, { ...plain, aliases: aliasMap });
  });
  const having = sel.having && compile(sel.having, { ...cc, aliases: aliasMap });

  // ORDER BY: a position, an output name/alias, or any expression.
  const orderFns = order.map((o) => {
    const e = o.expr;
    if (e.type === "lit" && typeof e.v === "number") {
      const k = position(e.v, "ORDER BY");
      return (vals) => vals[k];
    }
    if (e.type === "col" && !e.table) {
      const lower = String(e.name).toLowerCase();
      const k = sel.columns.findIndex((c) => !c.star && c.alias && String(c.alias).toLowerCase() === lower);
      if (k >= 0) {
        const at = out.findIndex((x) => x.expr === sel.columns[k].expr);
        return (vals) => vals[at];
      }
      if (lookupColumn(scope, e) < 0) {
        const at = out.findIndex((x) => String(x.name).toLowerCase() === lower);
        if (at >= 0) return (vals) => vals[at];
      }
    }
    const fn = compile(e, cc);
    return (vals, u) => fn(u.row, u.aggs);
  });

  const grouped = sel.groupBy.length > 0 || aggs.length > 0;
  if (having && !grouped) throw fail("BAD_PARAM", "HAVING needs GROUP BY or a total like COUNT(*).", "To filter rows, use WHERE.");

  function run() {
    env.ctx?.checkCancelled();
    let rows;
    if (probe) {
      index ??= indexBy(src.rows(), probe.at);
      const v = probe.value();
      rows = (v !== null && index.get(looseKey(v))) || [];
    } else rows = src.rows();
    if (where) rows = rows.filter((r) => truth(where(r, null)) === 1);

    let units;
    if (grouped) {
      const groups = new Map();
      if (!sel.groupBy.length) groups.set("", rows);
      else {
        for (const r of rows) {
          const k = groupFns.map((f) => key(f(r, null))).join("\u0001");
          const g = groups.get(k);
          if (g) g.push(r);
          else groups.set(k, [r]);
        }
      }
      units = [];
      for (const g of groups.values()) units.push({ row: g[0] ?? Array(scope.cols.length).fill(null), aggs: aggs.map((s) => aggregate(s, g)) });
      if (having) units = units.filter((u) => truth(having(u.row, u.aggs)) === 1);
    } else {
      units = rows.map((row) => ({ row, aggs: null }));
    }

    let result = units.map((u) => {
      const vals = out.map((c) => c.fn(u.row, u.aggs));
      return { vals, keys: orderFns.map((f) => f(vals, u)) };
    });
    if (sel.distinct) result = distinctRows(result);
    return result;
  }

  return { columns: out.map((c) => String(c.name)), run };
}

function sortRows(result, order) {
  if (!order.length) return result;
  return result
    .map((r, i) => [r, i])
    .sort(([a, i], [b, j]) => {
      for (let t = 0; t < order.length; t++) {
        const x = a.keys[t];
        const y = b.keys[t];
        const o = order[t];
        if (x === null || y === null) {
          if (x === y) continue;
          const nullsFirst = o.nulls ? o.nulls === "first" : !o.desc;
          return (x === null) === nullsFirst ? -1 : 1;
        }
        const k = compare(x, y);
        if (k) return o.desc ? -k : k;
      }
      return i - j;
    })
    .map(([r]) => r);
}

function constant(node, what, env) {
  if (!node) return null;
  const v = compile(node, { scope: NO_COLUMNS, allowAgg: false, aggs: [], env, outer: null })([], null);
  const n = toNum(v);
  if (n === null || !Number.isInteger(n) || n < 0) throw fail("BAD_PARAM", `${what} needs a whole number of 0 or more.`);
  return n;
}

function distinctRows(result) {
  const seen = new Set();
  return result.filter((r) => {
    const k = r.vals.map(key).join("\u0001");
    return !seen.has(k) && seen.add(k);
  });
}

/** A parsed query → { columns, run() → rows of values }. All its mistakes are found here, before any work. */
function prepareQuery(stmt, env, outer = null) {
  for (const cte of stmt.ctes) env = { ...env, db: [derivedTable(cte, env, outer), ...env.db] };
  const { order } = stmt;
  const single = stmt.selects.length === 1;
  const parts = stmt.selects.map((s) => prepareSelect(s, env, outer, single ? order : []));
  const { columns } = parts[0];
  let combine = () => parts[0].run();
  if (!single) {
    for (const p of parts) {
      if (p.columns.length !== columns.length) {
        throw fail("BAD_PARAM", `Each SELECT in a UNION needs the same number of columns (${columns.length} vs ${p.columns.length}).`);
      }
    }
    const by = order.map((o) => {
      const e = o.expr;
      if (e.type === "lit" && typeof e.v === "number" && Number.isInteger(e.v) && e.v >= 1 && e.v <= columns.length) return e.v - 1;
      const at = e.type === "col" && !e.table ? columns.findIndex((c) => c.toLowerCase() === String(e.name).toLowerCase()) : -1;
      if (at < 0) throw fail("BAD_PARAM", "After a UNION, ORDER BY must name an output column or its number.", `Columns: ${columns.join(", ")}.`);
      return at;
    });
    combine = () => {
      const all = parts.flatMap((p) => p.run());
      const rows = stmt.ops.includes("distinct") ? distinctRows(all) : all;
      return rows.map((r) => ({ vals: r.vals, keys: by.map((k) => r.vals[k]) }));
    };
  }
  const offset = constant(stmt.offset, "OFFSET", env) ?? 0;
  const limit = constant(stmt.limit, "LIMIT", env);
  return {
    columns,
    run: () => sortRows(combine(), order).slice(offset, limit === null ? undefined : offset + limit).map((r) => r.vals),
  };
}

/**
 * Run a query against tables [{ names: [lowercase…], head: [], rows: [[typed…]] }].
 * Returns { columns, rows } with SQL values (null, number, string).
 */
export function execute(sql, db, ctx) {
  const query = prepareQuery(parse(sql), { db, ctx });
  return { columns: query.columns, rows: query.run() };
}

/** A table or column name as it should be written in a query: bare if safe, else "quoted". */
export const quoteName = (name) =>
  /^[A-Za-z_][\w]*$/.test(name) && !KEYWORDS.has(String(name).toUpperCase()) ? name : `"${String(name).replace(/"/g, '""')}"`;
