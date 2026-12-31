// sql.dbt — turn a SELECT (or CREATE TABLE … AS / INSERT … SELECT) into a dbt starting point:
// model files with config and source()/ref(), optional one model per CTE, sources.yml and schema.yml.
import { fail } from "../../errors.js";
import { toText, caseName } from "../shared.js";
import { needSql } from "./lex.js";
import { analyze } from "./analyze.js";
import { format } from "./format.js";

export const manifest = {
  id: "sql.dbt",
  title: "SQL to dbt",
  description: "Turn a SQL query into a dbt starting point: a model with config and source()/ref(), optional one model per CTE, plus sources.yml and schema.yml with test stubs.",
  category: "sql",
  tags: ["sql", "dbt", "model", "ref", "source", "sources.yml", "schema.yml", "analytics engineering", "migrate", "cte", "staging"],
  input: { type: "sql" },
  output: { type: "text" },
  params: {
    type: "object",
    properties: {
      model: { type: "string", default: "", maxLength: 100, description: "Model name", placeholder: "from the file or target table" },
      materialized: { type: "string", enum: ["view", "table", "incremental", "ephemeral"], default: "view", description: "Materialized as" },
      tables: { type: "string", enum: ["source", "ref"], default: "source", description: "Raw tables become" },
      sourceName: { type: "string", default: "raw", maxLength: 100, description: "Source name for unqualified tables" },
      splitCtes: { type: "boolean", default: false, description: "One model per CTE" },
      format: { type: "boolean", default: true, description: "Format the SQL" },
    },
  },
  limits: { desktopMB: 5, mobileMB: 2 },
  runtimes: ["browser", "node"],
  examples: ["sql dbt report.sql", "sql dbt --materialized table --split-ctes", "sql dbt --tables ref --model orders_summary"],
};

const up = (t) => (t?.type === "word" ? t.value.toUpperCase() : "");
const isOp = (t, v) => t?.type === "op" && t.value === v;
const modelName = (s) => caseName(s, "snake") || "model";
const yq = (s) => (/^[A-Za-z_][\w.-]*$/.test(s) && !/^(true|false|null|yes|no|on|off)$/i.test(s) ? s : JSON.stringify(s));

/** Split "-- file: path" sections back into [{ path, text }] (used by the panel). */
export function splitFiles(out) {
  const files = [];
  const notes = [];
  for (const line of out.split("\n")) {
    const m = line.match(/^-- file: (.+)$/);
    if (m) files.push({ path: m[1].trim(), lines: [] });
    else if (files.length) files.at(-1).lines.push(line);
    else if (line.startsWith("-- ")) notes.push(line.slice(3));
  }
  return { notes, files: files.map((f) => ({ path: f.path, text: f.lines.join("\n").trim() + "\n" })) };
}

export function run(input, p = {}, ctx) {
  const text = toText(input);
  needSql(text);
  const { materialized = "view", tables: rawAs = "source", sourceName = "raw", splitCtes = false } = p;
  const pretty = p.format ?? true;
  const a = analyze(text);
  const notes = [];
  const models = [];
  const sources = new Map(); // source name → Map(table → Set(columns))
  const fileStem = String(ctx?.inputNames?.[0] ?? "").split(/[\\/]/).pop().replace(/\.[^.]+$/, "");

  const convertible = a.statements.filter((st) => st.kind === "SELECT" || (/^(CREATE|INSERT)$/.test(st.kind) && st.tokens.some((t) => /^(SELECT|WITH)/.test(up(t))))).length;
  a.statements.forEach((st, n) => {
    const T = st.tokens.filter((t) => t.type !== "space" && t.type !== "comment");
    let start = 0;
    let target = null;
    if (st.kind === "CREATE" || st.kind === "INSERT") {
      // keep the SELECT part; the target table names the model
      let d = 0;
      const sel = T.findIndex((t) => {
        if (isOp(t, "(")) d++;
        if (isOp(t, ")")) d--;
        return d === 0 && /^(SELECT|WITH)/.test(up(t));
      });
      const w = st.tables.find((x) => x.write);
      if (sel < 0 || !w) return void notes.push(`Not converted (statement ${n + 1}, ${st.kind}): dbt models are SELECTs. Use a seed, or describe the table in sources.yml.`);
      start = st.tokens.indexOf(T[sel]);
      target = w.name.split(".").pop();
    } else if (st.kind !== "SELECT") {
      return void notes.push(`Not converted (statement ${n + 1}, ${st.kind}): dbt models are SELECTs. Try an incremental model, a snapshot, or a post-hook.`);
    }

    // Table → source()/ref() replacements, keyed by the first token of each name.
    const replace = new Map();
    for (const t of st.tables) {
      if (t.kind === "ref" || t.kind === "source" || t.kind === "jinja") continue;
      for (const s of t.spans) {
        if (s.how !== "read") continue;
        if (t.kind === "cte") {
          if (splitCtes) replace.set(s.from, { to: s.to, text: `{{ ref('${modelName(t.name)}') }}` });
          continue;
        }
        const parts = t.name.split(".");
        const table = parts.at(-1);
        if (rawAs === "ref") {
          replace.set(s.from, { to: s.to, text: `{{ ref('${modelName(table)}') }}` });
          continue;
        }
        const src = parts.length >= 2 ? parts.at(-2) : sourceName || "raw";
        const db = parts.length >= 3 ? parts.slice(0, -2).join(".") : null;
        const key = db ? `${db}|${src}` : src;
        if (!sources.has(key)) sources.set(key, { name: src, database: db, tables: new Map() });
        const tablesOf = sources.get(key).tables;
        if (!tablesOf.has(table)) tablesOf.set(table, new Set());
        t.columns.forEach((c) => tablesOf.get(table).add(c));
        replace.set(s.from, { to: s.to, text: `{{ source('${src}', '${table}') }}` });
      }
    }

    const render = (from, to) => {
      let out = "";
      for (let i = from; i < to; i++) {
        const t = st.tokens[i];
        const r = replace.get(t);
        if (r) {
          out += r.text;
          i = st.tokens.indexOf(r.to, i);
        } else out += t.value;
      }
      return out.trim();
    };
    const tidy = (sql) => (pretty ? format(sql, { keywords: "lower" }) : sql);

    const given = p.model?.trim();
    const multi = convertible > 1;
    let name = given && !multi ? given : target ?? (given || fileStem || "my_model");
    if (!target && multi) name += `_${n + 1}`;
    name = modelName(name);
    const body = { from: start, to: st.tokens.length };

    if (splitCtes && st.ctes.length) {
      // WITH a AS (…), b AS (…) main  →  models a, b and the main model
      const ctes = cteRanges(st.tokens, start);
      for (const c of ctes) {
        models.push({ name: modelName(c.name), sql: tidy(render(c.from, c.to)), materialized: materialized === "ephemeral" ? "ephemeral" : "view", outputs: [] });
      }
      if (ctes.length) body.from = ctes.at(-1).after;
    }
    models.push({ name, sql: tidy(render(body.from, body.to)), materialized, outputs: st.outputs });
  });

  if (!models.length) throw fail("BAD_INPUT", "There's no SELECT to turn into a dbt model.", notes[0] ?? "Paste a SELECT query.");

  // names must be unique
  const seen = {};
  for (const m of models) {
    seen[m.name] = (seen[m.name] ?? 0) + 1;
    if (seen[m.name] > 1) m.name = `${m.name}_${seen[m.name]}`;
  }

  const out = notes.map((x) => `-- ${x}`);
  for (const m of models) {
    const cfg = [`materialized='${m.materialized}'`];
    const key = m.outputs.find((c) => /(^|_)id$/i.test(c));
    if (m.materialized === "incremental" && key) cfg.push(`unique_key='${key}'`);
    let sql = `{{ config(${cfg.join(", ")}) }}\n\n${m.sql}\n`;
    if (m.materialized === "incremental") {
      sql += `\n{% if is_incremental() %}\n-- only new rows, e.g.:\n-- where updated_at > (select max(updated_at) from {{ this }})\n{% endif %}\n`;
    }
    out.push(`-- file: models/${m.name}.sql`, sql);
  }

  if (sources.size) {
    const y = ["version: 2", "", "sources:"];
    for (const s of sources.values()) {
      y.push(`  - name: ${yq(s.name)}`);
      if (s.database) y.push(`    database: ${yq(s.database)}`);
      y.push("    tables:");
      for (const [t, cols] of s.tables) {
        y.push(`      - name: ${yq(t)}`);
        if (cols.size) {
          y.push("        columns:");
          for (const c of [...cols].sort()) y.push(`          - name: ${yq(c)}`);
        }
      }
    }
    out.push("-- file: models/sources.yml", y.join("\n") + "\n");
  }

  const y = ["version: 2", "", "models:"];
  for (const m of models) {
    y.push(`  - name: ${yq(m.name)}`, `    description: ""`);
    const cols = m.outputs.filter((c) => c !== "*" && /^[\p{L}_][\p{L}\p{N}_ ]*$/u.test(c));
    if (m.outputs.includes("*")) y.push("    # select * — list the columns here to document and test them");
    if (cols.length) {
      y.push("    columns:");
      cols.forEach((c, i) => {
        y.push(`      - name: ${yq(c)}`, `        description: ""`);
        if (i === 0 && /(^|_)id$/i.test(c)) y.push("        data_tests:", "          - unique", "          - not_null");
      });
    }
  }
  out.push("-- file: models/schema.yml", y.join("\n") + "\n");
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

/** CTEs of a WITH at token index `start`: [{ name, from, to, after }] as token indexes (body without parens). */
function cteRanges(tokens, start) {
  const out = [];
  let i = start;
  const nextSig = (k) => { while (k < tokens.length && (tokens[k].type === "space" || tokens[k].type === "comment")) k++; return k; };
  i = nextSig(i);
  if (!/^WITH/.test(up(tokens[i]))) return out;
  i = nextSig(i + 1);
  while (i < tokens.length) {
    const nameTok = tokens[i];
    if (!nameTok || (nameTok.type !== "word" && nameTok.type !== "qident")) break;
    const name = nameTok.type === "qident" ? nameTok.name : nameTok.value;
    i = nextSig(i + 1);
    if (isOp(tokens[i], "(")) { let d = 0; for (; i < tokens.length; i++) { if (isOp(tokens[i], "(")) d++; if (isOp(tokens[i], ")") && --d === 0) break; } i = nextSig(i + 1); }
    if (up(tokens[i]) !== "AS") break;
    i = nextSig(i + 1);
    while (/^(NOT|MATERIALIZED)$/.test(up(tokens[i]))) i = nextSig(i + 1);
    if (!isOp(tokens[i], "(")) break;
    const open = i;
    let d = 0;
    for (; i < tokens.length; i++) { if (isOp(tokens[i], "(")) d++; if (isOp(tokens[i], ")") && --d === 0) break; }
    out.push({ name, from: open + 1, to: i, after: nextSig(i + 1) });
    i = nextSig(i + 1);
    if (isOp(tokens[i], ",")) i = nextSig(i + 1);
    else break;
  }
  return out;
}
