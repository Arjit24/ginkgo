import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRegistry, tools, runPipe } from "../../packages/core/index.js";
import { lex, phrases, caseName } from "../../packages/core/tools/sql/lex.js";
import { format } from "../../packages/core/tools/sql/format.js";
import { detectDialect } from "../../packages/core/tools/sql/dialect.js";
import { splitFiles } from "../../packages/core/tools/sql/dbt.js";

const reg = createRegistry(tools);
const fixture = (name) => readFile(new URL(`../fixtures/${name}`, import.meta.url));
const run = async (id, input, params, opts = {}) => (await reg.run(id, input, params, { runtime: "node", ...opts })).output;

test("sql lexer: dialect quirks, never throws", () => {
  const t = phrases(lex("SELECT [Order ID], `x`, arr[1], #tmp, @v, $1, E'it\\'s', $$a$$ -- c\nFROM {{ ref('m') }} LEFT OUTER JOIN t GROUP BY 1"))
    .filter((x) => x.type !== "space")
    .map((x) => `${x.type}:${x.value}`);
  for (const want of ["qident:[Order ID]", "qident:`x`", "op:[", "word:#tmp", "param:@v", "param:$1", "string:E'it\\'s'", "string:$$a$$", "comment:-- c", "jinja:{{ ref('m') }}", "word:LEFT OUTER JOIN", "word:GROUP BY"])
    assert.ok(t.includes(want), want);
  assert.ok(lex("SELECT 'open").at(-1).open);
  assert.equal(caseName("Unit Price", "snake"), "unit_price");
  assert.equal(caseName("unitPrice", "upper"), "UNIT_PRICE");
  assert.equal(caseName("order_id", "pascal"), "OrderId");
});

test("sql.format: clauses, CTEs, subqueries, options, idempotent", async () => {
  const out = await run("sql.format", await fixture("sample.sql"));
  assert.match(out, /^-- Monthly revenue per customer\nWITH paid AS \(\n  SELECT\n    customer_id,\n    amount,\n    created_at\n  FROM shop\.orders\n  WHERE status = 'paid'\n\),\nunused AS \(\n  SELECT 1\n\)\nSELECT\n  c\.id AS customer_id,/);
  assert.match(out, /\nFROM customers c\nJOIN paid p\n  ON p\.customer_id = c\.id\nWHERE c\.region IN \('EU', 'US'\)\n  AND c\.deleted_at IS NULL\nGROUP BY 1, 2, 3\n/);
  assert.match(out, /DATE_TRUNC\('month', p\.created_at\) AS month/); // "month" alias keeps its case
  assert.equal(format(out), out);
  assert.match(await run("sql.format", "select a, b from t", { keywords: "lower", commas: "start" }), /^select\n  a\n  , b\nfrom t$/);
  assert.equal(await run("sql.format", "select a -- x\nfrom t where b between 1 and 2", { style: "one-line" }), "SELECT a /* x */ FROM t WHERE b BETWEEN 1 AND 2");
  assert.match(await run("sql.format", "insert into t (a,b) values (1,'x'),(2,'y')"), /^INSERT INTO t \(a, b\)\nVALUES\n  \(1, 'x'\),\n  \(2, 'y'\)$/);
  assert.match(await run("sql.format", "select case when a > 0 then 'p' else 'n' end as s, x - -1 from t"), /CASE\n    WHEN a > 0 THEN 'p'\n    ELSE 'n'\n  END AS s,\n  x - -1/);
  await assert.rejects(run("sql.format", "   "), (e) => e.code === "BAD_INPUT");
});

test("sql.case: names change, keywords/strings/functions/jinja don't", async () => {
  const sql = `SELECT o.OrderID, "Unit Price", COUNT(*) AS totalCount, myFunc(o.x) FROM CustomerOrders o JOIN {{ ref("dimCustomer") }} c ON c.CustomerID = o.customerId WHERE o.note = 'KeepMe' AND o.createdAt > @StartDate`;
  assert.equal(await run("sql.case", sql),
    `SELECT o.order_id, "unit_price", COUNT(*) AS total_count, myFunc(o.x) FROM customer_orders o JOIN {{ ref("dimCustomer") }} c ON c.customer_id = o.customer_id WHERE o.note = 'KeepMe' AND o.created_at > @StartDate`);
  assert.equal(await run("sql.case", `create table "Order Items" (ItemID int primary key)`, { names: "camel", quotes: "remove", keywords: "upper" }),
    "CREATE TABLE orderItems (itemId INT PRIMARY KEY)");
  assert.equal(await run("sql.case", "select a from t", { names: "upper", quotes: "add", dialect: "mysql" }), "select `A` from `T`");
  // CSV headers get the same styles
  assert.equal((await run("data.csv-clean", "Unit Price,orderID\n1,2", { headers: "camel" })).split("\n")[0], "unitPrice,orderId");
});

test("sql.from-csv: types from data, dialects, NULLs, batches", async () => {
  const out = await run("sql.from-csv", await fixture("sample.csv"), {}, { inputNames: ["Sample Data.csv"] });
  assert.match(out, /^-- 3 rows from Sample Data\.csv\n\nCREATE TABLE sample_data \(\n  name   TEXT,\n  city   TEXT NOT NULL,\n  age    TEXT,\n  member BOOLEAN\n\);/);
  assert.match(out, /\('Doe, Jane', 'São Paulo', '34', TRUE\),\n  \('Lee', 'Line one\r?\nline two', '007', FALSE\),\n  \(NULL, 'Oslo', NULL, NULL\);$/);
  const ms = await run("sql.from-csv", "id,price,when\n1,2.50,2024-01-02 03:04\n2,10,", { dialect: "sqlserver", table: "Price List", batch: 1 });
  assert.match(ms, /CREATE TABLE \[Price List\] \(\n  id     INT NOT NULL,\n  price  DECIMAL\(4, 2\) NOT NULL,\n  \[when\] DATETIME2\n\);/);
  assert.match(ms, /VALUES \(1, 2\.50, '2024-01-02 03:04'\);\nINSERT INTO \[Price List\] \(id, price, \[when\]\) VALUES \(2, 10, NULL\);/);
  assert.match(await run("sql.from-csv", "a\nit's \\ ok", { dialect: "mysql", create: false }), /'it''s \\\\ ok'/);
  await assert.rejects(run("sql.from-csv", "a\n1", { create: false, inserts: false }), (e) => e.code === "BAD_PARAM");
});

test("sql.tables: tables, aliases, columns, CTEs, writes", async () => {
  const r = JSON.parse(await run("sql.tables", await fixture("sample.sql")));
  const byName = Object.fromEntries(r.tables.map((t) => [t.name, t]));
  assert.deepEqual(Object.keys(byName), ["customers", "shop.orders"]);
  assert.deepEqual(byName.customers.aliases, ["c"]);
  assert.deepEqual(byName.customers.columns, ["deleted_at", "id", "name", "region"]);
  assert.deepEqual(byName["shop.orders"].columns, ["amount", "created_at", "customer_id", "status"]);
  assert.deepEqual(r.ctes, ["paid", "unused"]);
  const w = JSON.parse(await run("sql.tables", "INSERT INTO audit (who) SELECT u.name FROM users u; UPDATE accounts SET balance = 0 WHERE id = 1"));
  assert.deepEqual(w.tables.map((t) => `${t.name}:${t.used}:${t.columns}`), ["accounts:write:balance,id", "audit:write:who", "users:read:name"]);
});

test("sql.dbt: model, sources.yml, schema.yml, split CTEs", async () => {
  const out = await run("sql.dbt", await fixture("sample.sql"), {}, { inputNames: ["revenue.sql"] });
  const { files } = splitFiles(out);
  assert.deepEqual(files.map((f) => f.path), ["models/revenue.sql", "models/sources.yml", "models/schema.yml"]);
  assert.match(files[0].text, /^\{\{ config\(materialized='view'\) \}\}\n\n-- Monthly revenue per customer\nwith paid as \(/);
  assert.match(files[0].text, /from \{\{ source\('shop', 'orders'\) \}\}/);
  assert.match(files[0].text, /from \{\{ source\('raw', 'customers'\) \}\} c\njoin paid p/);
  assert.ok(!/;\s*$/.test(files[0].text));
  assert.match(files[1].text, /sources:\n {2}- name: shop\n {4}tables:\n {6}- name: orders\n/);
  assert.match(files[2].text, /- name: customer_id\n {8}description: ""\n {8}data_tests:\n {10}- unique\n {10}- not_null/);

  const split = splitFiles(await run("sql.dbt", await fixture("sample.sql"), { splitCtes: true, tables: "ref", model: "rev" }));
  assert.deepEqual(split.files.map((f) => f.path), ["models/paid.sql", "models/unused.sql", "models/rev.sql", "models/schema.yml"]);
  assert.match(split.files[2].text, /join \{\{ ref\('paid'\) \}\} p/);
  assert.match(split.files[0].text, /from \{\{ ref\('orders'\) \}\}/);

  const ctas = splitFiles(await run("sql.dbt", "CREATE TABLE mart.daily AS SELECT d, COUNT(*) AS n FROM events GROUP BY d; DELETE FROM x"));
  assert.equal(ctas.files[0].path, "models/daily.sql");
  assert.match(ctas.notes[0], /Not converted \(statement 2, DELETE\)/);
  await assert.rejects(run("sql.dbt", "DELETE FROM x"), (e) => e.code === "BAD_INPUT");
});

test("sql.dialect: common rewrites between databases", async () => {
  const d = (sql, from, to) => run("sql.dialect", sql, { from, to, notes: false });
  assert.equal(await d("SELECT TOP 10 [Order ID], ISNULL(a, 0), LEN(b), 'x' + c FROM t ORDER BY a", "sqlserver", "postgres"),
    `SELECT "Order ID", COALESCE(a, 0), LENGTH(b), 'x' || c FROM t ORDER BY a LIMIT 10`);
  assert.equal(await d("SELECT a || b, x::date, NOW(), TRUE FROM t WHERE n ILIKE 'a%' ORDER BY a LIMIT 5 OFFSET 10", "postgres", "sqlserver"),
    "SELECT CONCAT(a, b), CAST(x AS DATE), GETDATE(), 1 FROM t WHERE n LIKE 'a%' ORDER BY a OFFSET 10 ROWS FETCH NEXT 5 ROWS ONLY");
  assert.equal(await d("SELECT a FROM t LIMIT 5", "postgres", "sqlserver"), "SELECT TOP 5 a FROM t");
  assert.equal(await d("SELECT `id`, IFNULL(a, 0), GROUP_CONCAT(n SEPARATOR '; '), DATE_ADD(d, INTERVAL 1 MONTH), DATEDIFF(b, a) FROM `t` LIMIT 10, 5", "mysql", "postgres"),
    `SELECT "id", COALESCE(a, 0), STRING_AGG(n, '; '), (d + INTERVAL '1 month'), (CAST(b AS DATE) - CAST(a AS DATE)) FROM "t" LIMIT 5 OFFSET 10`);
  assert.equal(await d("CREATE TABLE t (id SERIAL PRIMARY KEY, name VARCHAR(50) NOT NULL, ok BOOLEAN, at TIMESTAMPTZ, data JSONB)", "postgres", "mysql"),
    "CREATE TABLE t (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(50) NOT NULL, ok BOOLEAN, at TIMESTAMP, data JSON)");
  assert.equal(await d("CREATE TABLE x (id INT AUTO_INCREMENT PRIMARY KEY, n TEXT) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4", "mysql", "sqlserver"),
    "CREATE TABLE x (id INT IDENTITY(1,1) PRIMARY KEY, n NVARCHAR(MAX))");
  assert.equal(await d("SELECT NVL(a, 0), SYSDATE, DECODE(s, 'A', 'Active', 'Other') FROM dual", "oracle", "postgres"),
    "SELECT COALESCE(a, 0), CURRENT_TIMESTAMP, CASE s WHEN 'A' THEN 'Active' ELSE 'Other' END");
  assert.equal(await d("SELECT 1; SELECT a FROM t ORDER BY a LIMIT 5", "postgres", "oracle"), "SELECT 1 FROM DUAL; SELECT a FROM t ORDER BY a FETCH FIRST 5 ROWS ONLY");
  assert.equal(await d("SELECT TOP (5) CAST(x AS NVARCHAR(50)), TRY_CAST(z AS INT), DATEPART(year, d) FROM [p].[t]", "sqlserver", "bigquery"),
    "SELECT CAST(x AS STRING), SAFE_CAST(z AS INT64), EXTRACT(YEAR FROM d) FROM `p`.`t` LIMIT 5");
  assert.equal(await d("SELECT DATE_TRUNC('month', d), d - INTERVAL '2 hours' FROM u", "postgres", "sqlite"),
    "SELECT date(d, 'start of month'), datetime(d, '-2 hours') FROM u");
  assert.equal(await d("SELECT DATEADD(day, 7, d), CHARINDEX('x', s) FROM t", "sqlserver", "mysql"), "SELECT DATE_ADD(d, INTERVAL 7 DAY), INSTR(s, 'x') FROM t");

  // notes for what it couldn't translate
  const noted = await run("sql.dialect", "SELECT * FROM t WHERE ROWNUM <= 5", { from: "oracle", to: "postgres" });
  assert.match(noted, /^-- Converted from Oracle to PostgreSQL\. Check:\n-- {3}line 1: ROWNUM is Oracle-only/);
  assert.equal(detectDialect("SELECT TOP 5 * FROM [t] WHERE ISNULL(a, 0) > 1"), "sqlserver");
  assert.equal(detectDialect("SELECT x::int FROM t WHERE a ILIKE 'b'"), "postgres");
  assert.equal(detectDialect("SELECT `a` FROM t LIMIT 1, 2"), "mysql");
});

test("sql.lint: finds the classic mistakes", async () => {
  const rules = async (sql) => JSON.parse(await run("sql.lint", sql)).problems.map((p) => p.rule);
  assert.deepEqual(await rules("DELETE FROM users"), ["delete-without-where"]);
  assert.deepEqual(await rules("UPDATE t SET a = 1"), ["update-without-where"]);
  assert.ok((await rules("SELECT a FROM t WHERE b = NULL")).includes("null-comparison"));
  assert.ok((await rules("SELECT a FROM t WHERE b NOT IN (SELECT c FROM u)")).includes("not-in-subquery"));
  assert.ok((await rules("SELECT a FROM t JOIN u")).includes("join-without-condition"));
  assert.ok((await rules("SELECT t.a FROM t, u")).includes("comma-join-without-where"));
  assert.ok((await rules("SELECT a FROM t LIMIT 5")).includes("limit-without-order"));
  assert.ok((await rules("SELECT a FROM t WHERE UPPER(name) = 'A'")).includes("function-on-column"));
  assert.ok((await rules("SELECT 'oops")).includes("unterminated"));
  const sample = await rules(await fixture("sample.sql"));
  assert.ok(sample.includes("unused-cte"));
  assert.ok(sample.includes("ordinal-reference"));
  assert.deepEqual(await rules("SELECT COUNT(*) FROM t WHERE EXISTS (SELECT * FROM u WHERE u.id = t.id)"), []);
  const onlyErrors = JSON.parse(await run("sql.lint", "SELECT * FROM t; DELETE FROM x", { level: "error" }));
  assert.deepEqual([onlyErrors.errors, onlyErrors.warnings, onlyErrors.info], [1, 0, 0]);
});

test("sql.to-csv: MySQL dumps, COPY blocks, table choice", async () => {
  assert.equal(await run("sql.to-csv", await fixture("dump.sql")),
    'id,name,note\n1,Ada Lovelace,First programmer\n2,O\'Brien,\n3,Zoë,"Line one\nLine two, with comma"');
  const pg = "COPY public.items (id, label) FROM stdin;\n1\tapple\n2\t\\N\n\\.\nINSERT INTO other (x) VALUES (1);";
  assert.equal(await run("sql.to-csv", pg), "id,label\n1,apple\n2,");
  assert.equal(await run("sql.to-csv", pg, { table: "other", output: "semicolon" }), "x\n1");
  await assert.rejects(run("sql.to-csv", pg, { table: "nope" }), (e) => e.code === "BAD_PARAM" && /items, other/.test(e.hint));
  await assert.rejects(run("sql.to-csv", "SELECT 1"), (e) => e.code === "BAD_INPUT");
});

test("sql.schema-diff: ALTERs per database, drops commented, rename hint", async () => {
  const [a, b] = await Promise.all([fixture("schema-old.sql"), fixture("schema-new.sql")]);
  const pg = await run("sql.schema-diff", [a, b]);
  assert.match(pg, /ALTER TABLE users ADD COLUMN created_at TIMESTAMP NOT NULL DEFAULT now\(\);/);
  assert.match(pg, /-- ALTER TABLE users DROP COLUMN legacy_flag; {2}\(drops data/);
  assert.match(pg, /ALTER TABLE users ALTER COLUMN email TYPE VARCHAR\(255\);/);
  assert.match(pg, /ALTER TABLE users ALTER COLUMN name SET NOT NULL;\nALTER TABLE users ALTER COLUMN name SET DEFAULT '';/);
  assert.match(pg, /CREATE TABLE orders \(id SERIAL PRIMARY KEY, user_id INT NOT NULL REFERENCES users\(id\)\);/);
  assert.match(pg, /-- DROP TABLE sessions;/);
  assert.match(pg, /CREATE INDEX orders_user ON orders \(user_id\);/);
  const my = await run("sql.schema-diff", [a, b], { dialect: "mysql", drops: "skip" });
  assert.match(my, /ALTER TABLE users MODIFY COLUMN email VARCHAR\(255\) NOT NULL;/);
  assert.ok(!/DROP/.test(my));
  assert.match(await run("sql.schema-diff", ["CREATE TABLE t (a INT, old_name TEXT)", "CREATE TABLE t (a INT, new_name TEXT)"]), /was "old_name" renamed to "new_name"\?/);
  assert.equal(await run("sql.schema-diff", [a, a]), "-- No differences.");
});

test("sql tools in pipes and with .sql files", async () => {
  const csv = await fixture("sample.csv");
  const out = (await runPipe(reg, "data csv-clean --headers snake | sql from-csv --dialect sqlite --table people | sql format --keywords lower", csv, { runtime: "node" })).output;
  assert.match(out, /^-- 3 rows\ncreate table people \(\n  name text,/);
  const pg = (await runPipe(reg, "echo SELECT TOP 3 a FROM [t] | sql dialect --to postgres --notes false | sql lint", undefined, { runtime: "node" })).output;
  assert.deepEqual(JSON.parse(pg).problems.map((p) => p.rule), ["limit-without-order"]);
  assert.ok(reg.forInput("sql").some((m) => m.id === "sql.format"));
});

test("zip: dbt files in a valid archive", async () => {
  const { zip, crc32 } = await import("../../packages/core/index.js");
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
  const { files } = splitFiles(await run("sql.dbt", await fixture("sample.sql"), {}, { inputNames: ["revenue.sql"] }));
  const bytes = zip(files.map((f) => ({ path: f.path, data: f.text })), { date: new Date(2026, 11, 9, 12, 0, 0) });
  const view = new DataView(bytes.buffer);
  const end = bytes.length - 22;
  assert.equal(view.getUint32(0, true), 0x04034b50);
  assert.equal(view.getUint32(end, true), 0x06054b50);
  assert.equal(view.getUint16(end + 10, true), 3);
  // walk the central directory back to each file and check its name and checksum
  let p = view.getUint32(end + 16, true);
  const names = [];
  for (let i = 0; i < 3; i++) {
    assert.equal(view.getUint32(p, true), 0x02014b50);
    const len = view.getUint16(p + 28, true);
    const at = view.getUint32(p + 42, true);
    const size = view.getUint32(p + 20, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + len));
    const data = bytes.subarray(at + 30 + len, at + 30 + len + size);
    assert.equal(crc32(data), view.getUint32(p + 16, true));
    assert.equal(new TextDecoder().decode(data), files[i].text);
    names.push(name);
    p += 46 + len;
  }
  assert.deepEqual(names, ["models/revenue.sql", "models/sources.yml", "models/schema.yml"]);
  assert.throws(() => zip([{ path: "a.txt", data: "" }, { path: "./a.txt", data: "" }]), /Two files/);
  assert.equal(zip([{ path: "../../etc/x", data: "" }]).subarray(30, 35).toString(), new TextEncoder().encode("etc/x").toString());
});

test("sql.case / sql.format: keywords used as column names (order, date, key)", async () => {
  assert.equal(await run("sql.case", "Select customerid, name, order, date\nfrom cust\norder by 1", { names: "upper" }),
    "Select CUSTOMERID, NAME, ORDER, DATE\nfrom CUST\norder by 1");
  assert.equal(await run("sql.case", "SELECT a AS date, CAST(x AS DATE) FROM t WHERE date > CURRENT_DATE GROUP BY date ORDER BY date DESC", { names: "upper" }),
    "SELECT A AS DATE, CAST(X AS DATE) FROM T WHERE DATE > CURRENT_DATE GROUP BY DATE ORDER BY DATE DESC");
  assert.equal(await run("sql.case", "CREATE TABLE t (id INT PRIMARY KEY, key TEXT, date DATE, CONSTRAINT pk UNIQUE (id))", { names: "upper" }),
    "CREATE TABLE T (ID INT PRIMARY KEY, KEY TEXT, DATE DATE, CONSTRAINT PK UNIQUE (ID))");
  assert.equal(await run("sql.case", "SELECT DISTINCT a, CASE WHEN x THEN NULL ELSE 0 END FROM t UNION ALL SELECT TOP 5 * FROM v", { names: "upper" }),
    "SELECT DISTINCT A, CASE WHEN X THEN NULL ELSE 0 END FROM T UNION ALL SELECT TOP 5 * FROM V");
  assert.equal(await run("sql.format", "select id, order, date from cust order by 1"), "SELECT\n  id,\n  order,\n  date\nFROM cust\nORDER BY 1");
});

test("all sql tools: keywords used as column names (order, date, key, limit, top)", async () => {
  const q = "select customerid, name, order, date from cust where date > 1 order by 1";
  assert.deepEqual(JSON.parse(await run("sql.tables", q)).tables[0].columns, ["customerid", "date", "name", "order"]);
  assert.match(await run("sql.dbt", q), /- name: cust\n {8}columns:\n {10}- name: customerid\n {10}- name: date\n {10}- name: name\n {10}- name: order\n/);
  assert.deepEqual(JSON.parse(await run("sql.tables", "SELECT CAST(x AS DATE), DATE(y) FROM t")).tables[0].columns, ["x", "y"]);

  const ddl = "CREATE TABLE t (id INT, key TEXT, order INT, unique BOOLEAN, KEY idx (id), PRIMARY KEY (id));";
  assert.deepEqual(JSON.parse(await run("sql.tables", ddl)).tables[0].columns, ["id", "key", "order", "unique"]);
  assert.equal(await run("sql.to-csv", ddl + " INSERT INTO t VALUES (1, 'a', 2, true);"), "id,key,order,unique\n1,a,2,true");
  assert.equal(await run("sql.schema-diff", [ddl, "CREATE TABLE t (id INT PRIMARY KEY, key VARCHAR(5), order INT, unique BOOLEAN)"]), 'ALTER TABLE t ALTER COLUMN "key" TYPE VARCHAR(5);');
  assert.equal(await run("sql.dialect", ddl, { from: "mysql", to: "sqlserver", notes: false }),
    "CREATE TABLE t (id INT, key NVARCHAR(MAX), order INT, unique BIT, KEY idx (id), PRIMARY KEY (id));");

  assert.equal(await run("sql.dialect", "select limit, top, date from t limit 5", { from: "postgres", to: "sqlserver", notes: false }), "select TOP 5 limit, top, date from t");
  assert.equal(await run("sql.dialect", "select top 3 offset, limit from t", { from: "sqlserver", to: "postgres", notes: false }), "select offset, limit from t LIMIT 3");
  assert.deepEqual(JSON.parse(await run("sql.lint", "select limit from t")).problems, []);
  assert.equal(await run("sql.case", "select limit, top from t limit 5", { names: "upper" }), "select LIMIT, TOP from T limit 5");
  assert.equal(await run("sql.format", "select top 5 a, top from t"), "SELECT TOP 5\n  a,\n  top\nFROM t");
});
