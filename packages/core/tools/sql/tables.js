// sql.tables — list the tables a query reads and writes, with their columns.
import { toText } from "../shared.js";
import { needSql } from "./lex.js";
import { analyze } from "./analyze.js";

export const manifest = {
  id: "sql.tables",
  title: "Tables and columns used",
  description: "List every table a SQL script reads or writes, with the aliases and columns it uses, plus CTEs and dbt refs and sources.",
  category: "sql",
  tags: ["sql", "tables", "columns", "lineage", "dependencies", "parse", "inspect", "audit", "dbt", "refs"],
  input: { type: "sql" },
  output: { type: "json" },
  params: { type: "object", properties: {} },
  limits: { desktopMB: 20, mobileMB: 5 },
  runtimes: ["browser", "node"],
  examples: ["sql tables report.sql", "sql tables model.sql | data json-format"],
};

const byName = (a, b) => a.localeCompare(b, undefined, { sensitivity: "base" });

export function tablesUsed(text) {
  const a = analyze(text);
  return {
    tables: a.tables
      .map((t) => ({
        name: t.name,
        kind: t.kind,
        used: [t.read && "read", t.write && "write"].filter(Boolean).join(", ") || "read",
        aliases: t.aliases,
        columns: [...t.columns].sort(byName),
      }))
      .sort((x, y) => byName(x.name, y.name)),
    ctes: a.ctes,
    unresolvedColumns: a.unresolved.sort(byName),
    statements: a.statements.length,
  };
}

export function run(input) {
  const text = toText(input);
  needSql(text);
  return JSON.stringify(tablesUsed(text), null, 2);
}
