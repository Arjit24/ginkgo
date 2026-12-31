// sql.lint — point out risky or slow SQL: DELETE without WHERE, = NULL, NOT IN with a
// subquery, joins without a condition, SELECT *, LIMIT without ORDER BY, unused CTEs…
import { toText } from "../shared.js";
import { lex, phrases, statements, needSql, isCount } from "./lex.js";
import { analyze } from "./analyze.js";

export const manifest = {
  id: "sql.lint",
  title: "SQL linter",
  description: "Check SQL for common mistakes: DELETE or UPDATE without WHERE, = NULL, NOT IN with a subquery, joins with no condition, LIMIT without ORDER BY, unused CTEs and more.",
  category: "sql",
  tags: ["sql", "lint", "check", "review", "mistakes", "bugs", "performance", "best practices", "audit", "quality"],
  input: { type: "sql" },
  output: { type: "json" },
  params: {
    type: "object",
    properties: {
      level: { type: "string", enum: ["all", "warning", "error"], default: "all", description: "Show" },
    },
  },
  limits: { desktopMB: 10, mobileMB: 3 },
  runtimes: ["browser", "node"],
  examples: ["sql lint migration.sql", "sql lint --level warning"],
};

export const RULES = {
  "unterminated": ["error", "A string, quoted name or comment never ends."],
  "delete-without-where": ["error", "DELETE without WHERE removes every row."],
  "update-without-where": ["error", "UPDATE without WHERE changes every row."],
  "null-comparison": ["error", "Comparing with = NULL is never true. Use IS NULL / IS NOT NULL."],
  "join-without-condition": ["error", "This JOIN has no ON or USING, so every row pairs with every row."],
  "comma-join-without-where": ["error", "Tables listed with commas and no WHERE pair every row with every row."],
  "not-in-subquery": ["warning", "NOT IN (SELECT …) returns nothing if the subquery has a NULL. NOT EXISTS is safer."],
  "limit-without-order": ["warning", "LIMIT/TOP without ORDER BY returns an unpredictable set of rows."],
  "order-in-subquery": ["warning", "ORDER BY inside a subquery is usually ignored. Sort the outer query."],
  "insert-without-columns": ["warning", "INSERT without a column list breaks when the table's columns change."],
  "unused-cte": ["warning", "This CTE is never used."],
  "drop-or-truncate": ["warning", "This deletes data or a table. Make sure it's meant to run."],
  "select-star": ["info", "SELECT * picks up new columns silently and reads more than needed. List the columns."],
  "comma-join": ["info", "Comma joins are easy to get wrong. Use JOIN … ON."],
  "leading-wildcard": ["info", "LIKE '%…' can't use an index, so it scans the whole table."],
  "union-distinct": ["info", "UNION removes duplicates, which costs a sort. Use UNION ALL if duplicates can't happen or are fine."],
  "function-on-column": ["info", "A function around a column in WHERE stops an index being used."],
  "distinct-and-group-by": ["info", "DISTINCT with GROUP BY is redundant."],
  "case-without-else": ["info", "CASE without ELSE gives NULL when nothing matches."],
  "ordinal-reference": ["info", "GROUP BY / ORDER BY by position (1, 2…) breaks when the SELECT list changes."],
  "ambiguous-column": ["info", "Column used without a table name in a query with several tables."],
};

const up = (t) => (t?.type === "word" ? t.value.toUpperCase() : "");
const isOp = (t, v) => t?.type === "op" && t.value === v;
const SEV = { error: 3, warning: 2, info: 1 };

/** Tokens at each query level: [{ toks, sub, before }] — `sub` when opened by "(" + SELECT/WITH. */
function blocks(T) {
  const out = [];
  const stack = [{ toks: [], sub: false, before: null }];
  const parens = []; // true when the "(" opened a subquery
  T.forEach((t, i) => {
    if (isOp(t, "(")) {
      const sub = /^(SELECT|WITH)/.test(up(T[i + 1]));
      parens.push(sub);
      stack.at(-1).toks.push(t);
      if (sub) stack.push({ toks: [], sub: true, before: T[i - 1] ?? null });
      return;
    }
    if (isOp(t, ")") && parens.length) {
      if (parens.pop() && stack.length > 1) out.push(stack.pop());
      stack.at(-1).toks.push(t);
      return;
    }
    stack.at(-1).toks.push(t);
  });
  return [...out, ...stack];
}

export function lint(text) {
  const found = [];
  const add = (rule, line, detail) => {
    const [severity, message] = RULES[rule];
    found.push({ line, severity, rule, message: detail ? `${message} (${detail})` : message });
  };

  const raw = lex(text);
  for (const t of raw) if (t.open) add("unterminated", t.line);

  const all = phrases(raw);
  for (const st of statements(all)) {
    const T = st.filter((t) => t.type !== "space" && t.type !== "comment" && t.type !== "jinja");
    if (!T.length) continue;
    const first = up(T[0]);
    const has = (w) => T.some((t) => up(t) === w);

    if (first === "DELETE FROM" || first === "DELETE") { if (!has("WHERE")) add("delete-without-where", T[0].line); }
    if (first === "UPDATE" && !has("WHERE")) add("update-without-where", T[0].line);
    if (/^(DROP TABLE|DROP TABLE IF EXISTS|TRUNCATE|DROP VIEW|DROP VIEW IF EXISTS)$/.test(first)) add("drop-or-truncate", T[0].line);

    T.forEach((t, i) => {
      const w = up(t);
      const next = T[i + 1];
      const prev = T[i - 1];
      if (t.type === "op" && ["=", "<>", "!="].includes(t.value) && (up(next) === "NULL" || up(prev) === "NULL")) add("null-comparison", t.line);
      if (w === "NOT IN" && isOp(next, "(") && /^(SELECT|WITH)/.test(up(T[i + 2]))) add("not-in-subquery", t.line);
      if (/^(LIKE|ILIKE|NOT LIKE)$/.test(w) && next?.type === "string" && /^[Nn]?'%/.test(next.value)) add("leading-wildcard", t.line);
      if (w === "UNION" || w === "UNION DISTINCT") add("union-distinct", t.line);
      if (w === "INSERT INTO") {
        // INSERT INTO t VALUES / INSERT INTO t SELECT
        let k = i + 1;
        while (T[k] && (T[k].type === "word" || T[k].type === "qident") && !/^(VALUES|SELECT|WITH|DEFAULT VALUES)$/.test(up(T[k])) || isOp(T[k], ".")) k++;
        if (/^(VALUES|SELECT|WITH)/.test(up(T[k]))) add("insert-without-columns", t.line);
      }
      if (w === "CASE") {
        let d = 0;
        let hasElse = false;
        for (let k = i + 1; k < T.length; k++) {
          const x = up(T[k]);
          if (x === "CASE") d++;
          else if (x === "END") { if (d === 0) break; d--; }
          else if (x === "ELSE" && d === 0) hasElse = true;
        }
        if (!hasElse) add("case-without-else", t.line);
      }
    });

    for (const b of blocks(T)) {
      const B = b.toks;
      const at = (k) => up(B[k]);
      const sel = B.findIndex((t) => /^SELECT/.test(up(t)));
      if (sel < 0) continue;
      const line = B[sel].line;
      const where = B.findIndex((t) => up(t) === "WHERE");
      const hasOrder = B.some((t) => up(t) === "ORDER BY");
      const hasLimit = B.some((t, k) => (/^(LIMIT|FETCH FIRST|FETCH NEXT)$/.test(up(t)) || (up(t) === "TOP" && /^SELECT/.test(at(k - 1)))) && isCount(B[k + 1]));
      const inExists = b.sub && /^(EXISTS|NOT EXISTS)$/.test(up(b.before));
      // SELECT *
      if (!inExists && (isOp(B[sel + 1], "*") || (at(sel + 1) === "DISTINCT" && isOp(B[sel + 2], "*")))) add("select-star", line);
      if (up(B[sel]) === "SELECT DISTINCT" && B.some((t) => up(t) === "GROUP BY")) add("distinct-and-group-by", line);
      if (hasLimit && !hasOrder) add("limit-without-order", line);
      if (b.sub && hasOrder && !hasLimit) add("order-in-subquery", B.find((t) => up(t) === "ORDER BY").line);
      // joins
      B.forEach((t, k) => {
        const w = up(t);
        if (/(^|\s)JOIN$/.test(w) && !/^(CROSS JOIN|NATURAL JOIN)$/.test(w)) {
          let d = 0;
          let ok = false;
          for (let j = k + 1; j < B.length; j++) {
            const x = up(B[j]);
            if (isOp(B[j], "(")) d++;
            else if (isOp(B[j], ")")) d--;
            if (d > 0) continue;
            if (x === "ON" || x === "USING") { ok = true; break; }
            if (/(^|\s)JOIN$/.test(x) || /^(WHERE|GROUP BY|ORDER BY|HAVING|LIMIT|UNION|UNION ALL|WINDOW|QUALIFY)$/.test(x)) break;
          }
          if (!ok) add("join-without-condition", t.line);
        }
        if (/^(GROUP BY|ORDER BY)$/.test(w) && B[k + 1]?.type === "number") add("ordinal-reference", t.line);
      });
      // FROM a, b
      const from = B.findIndex((t) => up(t) === "FROM");
      if (from >= 0) {
        let comma = null;
        for (let k = from + 1; k < B.length; k++) {
          const x = up(B[k]);
          if (/^(WHERE|GROUP BY|ORDER BY|HAVING|LIMIT|UNION|UNION ALL|WINDOW|QUALIFY)$/.test(x) || /JOIN$/.test(x)) break;
          if (isOp(B[k], ",")) { comma = B[k]; break; }
        }
        if (comma) add(where >= 0 ? "comma-join" : "comma-join-without-where", comma.line);
      }
      // WHERE f(col) = …
      if (where >= 0) {
        for (let k = where + 1; k < B.length; k++) {
          const x = up(B[k]);
          if (/^(GROUP BY|ORDER BY|HAVING|LIMIT|UNION|UNION ALL)$/.test(x)) break;
          if (/^(UPPER|LOWER|DATE|YEAR|MONTH|TRIM|CAST|SUBSTR|SUBSTRING|COALESCE|ISNULL|IFNULL|TO_CHAR|DATE_TRUNC|CONVERT)$/.test(x) && isOp(B[k + 1], "(") && (B[k + 2]?.type === "word" || B[k + 2]?.type === "qident")) {
            // f(col) followed (after the call) by a comparison
            let d = 0;
            let j = k + 1;
            for (; j < B.length; j++) { if (isOp(B[j], "(")) d++; else if (isOp(B[j], ")") && --d === 0) break; }
            if (B[j + 1]?.type === "op" && /^(=|<|>|<=|>=|<>|!=)$/.test(B[j + 1].value)) { add("function-on-column", B[k].line, B[k].value); break; }
          }
        }
      }
    }
  }

  // Unused CTEs and ambiguous columns, from the analysis
  const a = analyze(text);
  for (const st of a.statements) {
    for (const c of st.ctes) {
      const used = st.tables.find((t) => t.kind === "cte" && t.name.toLowerCase() === c.toLowerCase());
      if (!used) {
        const tok = st.tokens.find((t) => (t.type === "word" || t.type === "qident") && (t.name ?? t.value).toLowerCase() === c.toLowerCase());
        add("unused-cte", tok?.line ?? 1, c);
      }
    }
    if (st.unresolved.length) add("ambiguous-column", st.tokens.find((t) => t.type !== "space")?.line ?? 1, st.unresolved.slice(0, 5).join(", "));
  }

  // one per rule per line
  const seen = new Set();
  return found
    .filter((f) => { const k = `${f.rule}@${f.line}@${f.message}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((x, y) => x.line - y.line || SEV[y.severity] - SEV[x.severity]);
}

export function run(input, { level = "all" } = {}) {
  const text = toText(input);
  needSql(text);
  const min = level === "error" ? 3 : level === "warning" ? 2 : 1;
  const problems = lint(text).filter((p) => SEV[p.severity] >= min);
  const count = (s) => problems.filter((p) => p.severity === s).length;
  return JSON.stringify({ errors: count("error"), warnings: count("warning"), info: count("info"), problems }, null, 2);
}
