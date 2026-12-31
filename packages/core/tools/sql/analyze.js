// What a SQL script reads and writes: tables (with aliases and columns), CTEs,
// dbt refs/sources, and the output columns of each query. Heuristic, never throws:
// used by sql.tables, sql.dbt and sql.lint.
import { lex, phrases, KEYWORDS, FUNCTIONS, TYPES, statements, join, keywordAsName, isConstraintItem } from "./lex.js";

const up = (t) => (t?.type === "word" ? t.value.toUpperCase() : "");
const isOp = (t, v) => t?.type === "op" && t.value === v;
const READ = /^(FROM|USING|(.* )?JOIN|(CROSS|OUTER) APPLY)$/;
const WRITE = /^(INTO|INSERT INTO|INSERT OVERWRITE|MERGE INTO|UPDATE|DELETE FROM|TRUNCATE|CREATE( OR REPLACE)?( TEMP| TEMPORARY| MATERIALIZED)? (TABLE|VIEW)( IF NOT EXISTS)?|DROP (TABLE|VIEW)( IF EXISTS)?|ALTER TABLE|TABLE)$/;
// Words that end a FROM list (so a comma no longer means "another table").
const CLAUSE_END = /^(WHERE|GROUP BY|HAVING|ORDER BY|LIMIT|OFFSET|QUALIFY|WINDOW|UNION( ALL| DISTINCT)?|INTERSECT|EXCEPT|MINUS|SET|VALUES|SELECT( DISTINCT| ALL)?|RETURNING|FETCH FIRST|FETCH NEXT|WHEN MATCHED|WHEN NOT MATCHED)$/;

/** A name-like token: plain non-keyword word or a quoted name. */
const isName = (t) => t?.type === "qident" || (t?.type === "word" && !t.phrase && !KEYWORDS.has(up(t)));
const nameOf = (t) => (t.type === "qident" ? t.name : t.value);

/** {{ ref('x') }} → {kind:"ref", name:"x"}; {{ source('a','b') }} → {kind:"source", name:"a.b"}. */
export function jinjaTable(value) {
  const ref = value.match(/^\{\{\s*ref\(\s*(?:['"]([^'"]+)['"]\s*,\s*)?['"]([^'"]+)['"](?:\s*,\s*v(?:ersion)?\s*=\s*[^)]*)?\s*\)\s*\}\}$/);
  if (ref) return { kind: "ref", name: ref[2], ref: ref[2] };
  const src = value.match(/^\{\{\s*source\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]\s*\)\s*\}\}$/);
  if (src) return { kind: "source", name: `${src[1]}.${src[2]}`, source: [src[1], src[2]] };
  return { kind: "jinja", name: value.replace(/\s+/g, " ") };
}

/**
 * Analyse SQL. Returns:
 * { statements: [{ kind, sql, tables: [...], ctes: [...], outputs: [...], unresolved: [...] }],
 *   tables: [{ name, kind, read, write, aliases, columns }], ctes, refs, sources, unresolved }
 */
export function analyze(text) {
  const all = phrases(lex(text));
  const parts = statements(all);
  const total = new Map();
  const result = { tokens: all, statements: [], tables: [], ctes: [], refs: [], sources: [], unresolved: [] };
  for (const part of parts) {
    const st = analyzeStatement(part);
    result.statements.push(st);
    for (const t of st.tables) {
      const key = t.name.toLowerCase();
      const had = total.get(key);
      if (!had) total.set(key, { ...t, aliases: [...t.aliases], columns: [...t.columns], spans: [...t.spans] });
      else {
        had.read ||= t.read;
        had.write ||= t.write;
        had.aliases = [...new Set([...had.aliases, ...t.aliases])];
        had.columns = [...new Set([...had.columns, ...t.columns])];
        had.spans.push(...t.spans);
        if (had.kind === "cte" && t.kind !== "cte") had.kind = t.kind;
      }
    }
    result.ctes.push(...st.ctes);
    result.unresolved.push(...st.unresolved);
  }
  result.tables = [...total.values()].filter((t) => t.kind !== "cte");
  result.ctes = [...new Set(result.ctes)];
  result.refs = result.tables.filter((t) => t.kind === "ref").map((t) => t.name);
  result.sources = result.tables.filter((t) => t.kind === "source").map((t) => t.name);
  result.unresolved = [...new Set(result.unresolved)];
  return result;
}

function analyzeStatement(tokens) {
  const sigToks = tokens.filter((t) => t.type !== "space" && t.type !== "comment" && !(t.type === "jinja" && /^\{[%#]/.test(t.value)));
  const T = sigToks;
  const tables = new Map(); // lower name → entry
  const aliases = new Map(); // lower alias → entry
  const ctes = [];
  const qualified = []; // [qualifier, column]
  const scopes = [{ tables: [], bare: [], out: new Set() }]; // one per query block, for unqualified columns
  const opened = []; // for each "(": did it open a query block?
  const skip = new Set(); // token indexes already used as table names/aliases
  let kind = up(T[0]) || "OTHER";
  if (/^(WITH)/.test(kind)) kind = up(T.find((t, i) => i > 0 && /^(SELECT|INSERT|UPDATE|DELETE|MERGE)/.test(up(t)) && depthAt(T, i) === 0)) || "SELECT";
  kind = kind.split(" ")[0];

  const entry = (name, k = "table") => {
    const key = name.toLowerCase();
    if (!tables.has(key)) tables.set(key, { name, kind: k, read: false, write: false, aliases: new Set(), columns: new Set(), spans: [] });
    return tables.get(key);
  };

  // Read a (possibly dotted) table name at i. Returns { e, end } or null.
  const readTable = (i, how) => {
    const t = T[i];
    if (!t) return null;
    if (t.type === "jinja") {
      const j = jinjaTable(t.value);
      const e = entry(j.name, j.kind);
      e[how] = true;
      e.spans.push({ from: t, to: t, how });
      scopes.at(-1).tables.push(e);
      skip.add(i);
      return { e, end: i };
    }
    if (!isName(t) && !(t.type === "word" && !t.phrase && isOp(T[i + 1], "."))) return null;
    if (isOp(T[i + 1], "(") && !/INTO|TABLE|UPDATE|EXISTS/.test(up(T[i - 1]))) return null; // a table function
    const parts = [nameOf(t)];
    skip.add(i);
    let j = i;
    while (isOp(T[j + 1], ".") && T[j + 2] && (T[j + 2].type === "word" || T[j + 2].type === "qident")) {
      parts.push(nameOf(T[j + 2]));
      skip.add(j + 2);
      j += 2;
    }
    const name = parts.join(".");
    const isCte = ctes.some((c) => c.toLowerCase() === name.toLowerCase());
    const e = entry(name, isCte ? "cte" : "table");
    e[how] = true;
    e.spans.push({ from: T[i], to: T[j], how });
    scopes.at(-1).tables.push(e);
    return { e, end: j };
  };

  // Alias after a table: [AS] name
  const readAlias = (e, i) => {
    let j = i;
    if (up(T[j]) === "AS") j++;
    const t = T[j];
    if (t && isName(t) && !isOp(T[j + 1], ".") && !isOp(T[j + 1], "(")) {
      e.aliases.add(nameOf(t));
      aliases.set(nameOf(t).toLowerCase(), e);
      skip.add(j);
      return j;
    }
    return i - 1;
  };

  let depth = 0;
  let fromDepth = -1;
  let cteExpect = false;
  let withDepth = -1;
  let ddlTable = null;
  let ddlDepth = -1;
  let firstSelect = -1;
  const done = [];

  for (let i = 0; i < T.length; i++) {
    const t = T[i];
    const w = up(t);
    if (isOp(t, "(")) {
      depth++;
      const block = isWordAt(T, i + 1, "SELECT", "SELECT DISTINCT", "SELECT ALL", "WITH", "WITH RECURSIVE");
      opened.push(block);
      if (block) scopes.push({ tables: [], bare: [], out: new Set(), parent: scopes.at(-1) });
      continue;
    }
    if (isOp(t, ")")) {
      depth--;
      if (opened.pop()) done.push(scopes.pop());
      if (depth === withDepth && isOp(T[i + 1], ",")) cteExpect = true;
      if (ddlTable && depth < ddlDepth) ddlTable = null;
      if (depth < fromDepth) fromDepth = -1;
      continue;
    }
    if (w === "WITH" || w === "WITH RECURSIVE") { cteExpect = true; withDepth = depth; continue; }
    if (cteExpect && isName(t)) {
      ctes.push(nameOf(t));
      skip.add(i);
      cteExpect = false;
      continue;
    }
    if ((w === "SELECT" || w.startsWith("SELECT ")) && depth === 0 && firstSelect < 0) firstSelect = i;

    if (t.type === "word" && (READ.test(w) || WRITE.test(w)) && !(w === "TABLE" && !/^(CREATE|DROP|ALTER|TRUNCATE)/.test(up(T[i - 1])))) {
      if (w === "USING" && isOp(T[i + 1], "(")) continue; // JOIN … USING (col)
      const how = READ.test(w) ? "read" : "write";
      const r = readTable(i + 1, how);
      if (!r) continue;
      i = r.end;
      if (/TABLE/.test(w) && w.startsWith("CREATE") && isOp(T[i + 1], "(")) {
        // CREATE TABLE t (col type, …)
        ddlTable = r.e;
        ddlDepth = depth + 1;
        let d = 0;
        let itemStart = true;
        for (let k = i + 1; k < T.length; k++) {
          if (isOp(T[k], "(")) { d++; if (d === 1) { itemStart = true; continue; } }
          if (isOp(T[k], ")")) { d--; if (d === 0) { i = k; break; } }
          if (d === 1 && isOp(T[k], ",")) { itemStart = true; continue; }
          if (d === 1 && itemStart) {
            itemStart = false;
            if (!isConstraintItem([T[k], T[k + 1]]) && (T[k].type === "word" || T[k].type === "qident")) r.e.columns.add(nameOf(T[k]));
          }
        }
        continue;
      }
      if (how === "write" && isOp(T[i + 1], "(") && !isWordAt(T, i + 2, "SELECT", "WITH")) {
        // INSERT INTO t (a, b)
        let k = i + 2;
        for (; k < T.length && !isOp(T[k], ")"); k++) if (T[k].type === "word" || T[k].type === "qident") { r.e.columns.add(nameOf(T[k])); skip.add(k); }
        i = k;
        continue;
      }
      if (how === "read") {
        i = readAlias(r.e, i + 1);
        if (w === "FROM") fromDepth = depth;
      } else if (/^(UPDATE|DELETE FROM|MERGE INTO)$/.test(w)) i = readAlias(r.e, i + 1);
      continue;
    }
    // FROM a, b c — comma joins
    if (isOp(t, ",") && depth === fromDepth) {
      const r = readTable(i + 1, "read");
      if (r) i = readAlias(r.e, r.end + 1);
      continue;
    }
    if (t.type === "word" && CLAUSE_END.test(w) && depth === fromDepth) fromDepth = -1;

    // Columns
    if (skip.has(i)) continue;
    if ((t.type === "word" || t.type === "qident") && isOp(T[i + 1], ".") && T[i + 2] && !isOp(T[i - 1], ".")) {
      // a.b, s.t.c, t.*
      const chain = [nameOf(t)];
      let j = i;
      while (isOp(T[j + 1], ".") && T[j + 2]) {
        chain.push(T[j + 2].type === "op" ? T[j + 2].value : nameOf(T[j + 2]));
        j += 2;
      }
      if (!isOp(T[j + 1], "(")) qualified.push([chain.slice(0, -1).join("."), chain.at(-1)]);
      i = j;
      continue;
    }
    // plain names, and keywords used as names ("select order, date from t")
    if (!(isName(t) || keywordAsName(T[i - 1], t, T[i + 1])) || isOp(T[i - 1], ".") || isOp(T[i + 1], "(") || isOp(T[i + 1], ".")) continue;
    if ((TYPES.has(up(t)) || (FUNCTIONS.has(up(t)) && !t.value.includes("_"))) && !keywordAsName(T[i - 1], t, T[i + 1])) continue;
    const prev = T[i - 1];
    // output alias: "AS x", or "expr x" (name after a value)
    if (up(prev) === "AS" || prev?.type === "qident" || prev?.type === "number" || prev?.type === "string" || isOp(prev, ")") || isName(prev)) {
      scopes.at(-1).out.add(nameOf(t).toLowerCase());
      continue;
    }
    // MySQL/SQL Server "= @var" etc. are params, not columns; skip CTE names and aliases
    scopes.at(-1).bare.push(nameOf(t));
  }

  // Resolve columns now that every alias is known.
  const unresolved = [];
  for (const [q, col] of qualified) {
    const e = aliases.get(q.toLowerCase()) ?? tables.get(q.toLowerCase()) ?? [...tables.values()].find((x) => x.name.toLowerCase().split(".").pop() === q.toLowerCase());
    if (e) { if (col !== "*") e.columns.add(col); }
    else entry(q, "table").columns.add(col);
  }
  const names = new Set([...aliases.keys(), ...ctes.map((c) => c.toLowerCase()), ...tables.keys()]);
  for (const scope of [...done, ...scopes]) {
    // a block with no FROM of its own (e.g. a correlated subquery) uses its parent's tables
    let owner = scope;
    while (!owner.tables.length && owner.parent) owner = owner.parent;
    const own = [...new Set(owner.tables)];
    for (const c of scope.bare) {
      const key = c.toLowerCase();
      if (names.has(key) || scope.out.has(key)) continue;
      if (own.length === 1) own[0].columns.add(c);
      else unresolved.push(c);
    }
  }

  return {
    kind,
    sql: join(tokens).trim(),
    tokens,
    tables: [...tables.values()].map((e) => ({ ...e, aliases: [...e.aliases], columns: [...e.columns] })),
    ctes,
    outputs: firstSelect >= 0 ? selectOutputs(T, firstSelect) : [],
    unresolved: [...new Set(unresolved)],
  };
}

function isWordAt(T, i, ...words) {
  return T[i]?.type === "word" && words.includes(up(T[i]));
}

function depthAt(T, i) {
  let d = 0;
  for (let k = 0; k < i; k++) d += isOp(T[k], "(") ? 1 : isOp(T[k], ")") ? -1 : 0;
  return d;
}

/** Output column names of the SELECT starting at token index i. "*" for star items. */
export function selectOutputs(T, i) {
  const items = [[]];
  let d = 0;
  let k = i + 1;
  if (up(T[k]) === "TOP") k += isOp(T[k + 1], "(") ? 4 : 2;
  if (up(T[k]) === "DISTINCT" || up(T[k]) === "ALL") k++;
  for (; k < T.length; k++) {
    const t = T[k];
    if (isOp(t, "(")) d++;
    if (isOp(t, ")")) { if (--d < 0) break; }
    if (d === 0 && (isOp(t, ",") )) { items.push([]); continue; }
    if (d === 0 && t.type === "word" && /^(FROM|INTO|WHERE|GROUP BY|ORDER BY|HAVING|LIMIT|UNION( ALL)?|INTERSECT|EXCEPT|WINDOW|QUALIFY)$/.test(up(t))) break;
    if (isOp(t, ";")) break;
    items.at(-1).push(t);
  }
  return items.filter((x) => x.length).map((x) => {
    const last = x.at(-1);
    if (isOp(last, "*")) return "*";
    if (x.length >= 2 && (last.type === "word" || last.type === "qident") && !isOp(x.at(-2), ".")) {
      // expr AS name, or expr name
      return nameOf(last);
    }
    if (last.type === "word" || last.type === "qident") return nameOf(last);
    return join(x.map((t) => ({ value: t.value }))).trim();
  });
}
