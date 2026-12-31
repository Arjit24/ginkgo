import { test } from "node:test";
import assert from "node:assert/strict";
import { createRegistry, tools, runPipe } from "../../packages/core/index.js";
import { execute, parse, typed, compare, fmt } from "../../packages/core/tools/data/sql-engine.js";
import { tableNames } from "../../packages/core/tools/data/sql.js";

const registry = createRegistry(tools);
const SALES = "region,rep,amount,date\nNorth,Ada,120,2024-01-05\nSouth,Bob,80,2024-01-06\nNorth,Cy,,2024-02-01\nEast,Ada,200.5,2024-02-03\nSouth,Ada,40,2024-03-09\n";
const PEOPLE = "id,name,team\nAda,Ada Lovelace,A\nBob,Bob Babbage,B\nDee,Dee D,C\n";
const sql = async (query, input = SALES, inputNames = ["sales.csv"]) => (await registry.run("data.sql", input, { query }, { inputNames })).output;
const rows = async (...a) => (await sql(...a)).trim().split("\n").slice(1);
const bad = async (query, re, input, names) => {
  await assert.rejects(sql(query, input, names), (e) => {
    assert.equal(e.code, "BAD_PARAM");
    assert.match(`${e.message} ${e.hint}`, re);
    return true;
  });
};

test("sql: values are typed like a spreadsheet would read them", () => {
  assert.equal(typed(""), null);
  assert.equal(typed("12"), 12);
  assert.equal(typed("-0.5"), -0.5);
  assert.equal(typed("007"), "007");
  assert.equal(typed("+44 20"), "+44 20");
  assert.equal(typed("12345678901234567890"), "12345678901234567890");
  assert.equal(compare(10, "9"), 1);
  assert.equal(compare("3,645,000", 100), 1);
  assert.equal(compare(5, "apple"), -1);
  assert.equal(fmt(0.1 + 0.2), "0.3");
});

test("sql: table names come from files", () => {
  assert.deepEqual(tableNames("Sales 2024.csv", 0), ["sales_2024", "sales 2024", "t1", "data"]);
  assert.deepEqual(tableNames("/x/2024.csv", 1), ["t_2024", "2024", "t2"]);
  assert.deepEqual(tableNames(undefined, 0), ["t1", "data"]);
});

test("sql: select, where, order, limit", async () => {
  assert.deepEqual(await rows("SELECT rep, amount FROM sales WHERE amount > 50 ORDER BY amount DESC"), ["Ada,200.5", "Ada,120", "Bob,80"]);
  assert.deepEqual(await rows("SELECT rep FROM data WHERE amount IS NULL"), ["Cy"]);
  assert.deepEqual(await rows("SELECT rep, amount FROM t1 ORDER BY amount LIMIT 2"), ["Cy,", "Ada,40"]); // NULLs first
  assert.deepEqual(await rows("SELECT rep FROM data ORDER BY amount NULLS LAST LIMIT 1 OFFSET 3"), ["Ada"]);
  assert.deepEqual(await rows("SELECT * FROM data LIMIT 3, 1"), ["East,Ada,200.5,2024-02-03"]);
  assert.deepEqual(await rows("SELECT DISTINCT rep FROM data ORDER BY 1"), ["Ada", "Bob", "Cy"]);
  assert.deepEqual(await rows("SELECT rep FROM data WHERE region IN ('East', 'South') AND rep NOT LIKE 'b%'"), ["Ada", "Ada"]);
  assert.deepEqual(await rows("SELECT COUNT(*) FROM data WHERE date BETWEEN '2024-02-01' AND '2024-02-28'"), ["2"]);
  assert.deepEqual(await rows("select REP as who from DATA where who = 'Bob'"), ["Bob"]); // case-insensitive names, alias in WHERE
});

test("sql: grouping and totals", async () => {
  assert.deepEqual(await rows("SELECT region, COUNT(*) n, SUM(amount) AS total FROM sales GROUP BY region ORDER BY total DESC, region"), ["East,1,200.5", "North,2,120", "South,2,120"]);
  assert.deepEqual(await rows("SELECT rep, SUM(amount) total FROM data GROUP BY 1 HAVING total > 100"), ["Ada,360.5"]);
  assert.deepEqual(await rows("SELECT COUNT(*), COUNT(amount), AVG(amount), MEDIAN(amount), MIN(date), MAX(rep), GROUP_CONCAT(DISTINCT rep, '|') FROM data"), [
    "5,4,110.125,100,2024-01-05,Cy,Ada|Bob|Cy",
  ]);
  assert.deepEqual(await rows("SELECT COUNT(*), SUM(amount) FROM data WHERE 1 = 0"), ["0,"]);
  assert.deepEqual(await rows("SELECT MONTH(date) m, COUNT(*) FROM data GROUP BY m ORDER BY COUNT(*) DESC, m"), ["1,2", "2,2", "3,1"]);
});

test("sql: joins", async () => {
  const both = [SALES, PEOPLE];
  const names = ["sales.csv", "people.csv"];
  assert.deepEqual(await rows("SELECT s.rep, p.name FROM sales s JOIN people p ON s.rep = p.id WHERE s.amount > 100", both, names), ["Ada,Ada Lovelace", "Ada,Ada Lovelace"]);
  assert.deepEqual(await rows("SELECT p.team, COUNT(s.amount) FROM people p LEFT JOIN sales s ON s.rep = p.id GROUP BY p.team", both, names), ["A,3", "B,1", "C,0"]);
  assert.deepEqual(await rows("SELECT name FROM t2 JOIN t1 ON t1.rep = t2.id AND t1.amount < 100 ORDER BY name", both, names), ["Ada Lovelace", "Bob Babbage"]);
  assert.equal((await rows("SELECT * FROM sales CROSS JOIN people", both, names)).length, 15);
  assert.deepEqual(await rows("SELECT a.x, b.y FROM t1 a JOIN t2 b USING (k)", ["k,x\n1,a\n2,b", "k,y\n2,B\n3,C"], []), ["b,B"]);
  await bad("SELECT rep FROM sales JOIN sales ON 1", /used twice/, both, names);
  await bad("SELECT id FROM sales s JOIN people p ON s.rep = p.id JOIN people q ON q.id = s.rep", /more than one table/, both, names);
});

test("sql: a join matches what WHERE matches", () => {
  const table = (name, head, rows) => ({ names: [name], head, rows });
  const run = (sql, a, b, head = ["id"]) => execute(sql, [table("a", head, a), table("b", head, b)]).rows;

  // a number and the text that reads as it: every way of asking agrees
  const [seven, padded] = [[[7]], [["007"]]];
  for (const [a, b] of [[seven, padded], [padded, seven]]) {
    const hit = [[a[0][0], b[0][0]]];
    assert.deepEqual(run("SELECT a.id AS x, b.id AS y FROM a CROSS JOIN b WHERE a.id = b.id", a, b), hit);
    for (const kind of ["JOIN", "LEFT JOIN"]) {
      assert.deepEqual(run(`SELECT a.id AS x, b.id AS y FROM a ${kind} b ON a.id = b.id`, a, b), hit);
      assert.deepEqual(run(`SELECT a.id AS x, b.id AS y FROM a ${kind} b ON b.id = a.id`, a, b), hit);
      assert.deepEqual(run(`SELECT a.id AS x, b.id AS y FROM a ${kind} b USING (id)`, a, b), hit);
    }
    assert.deepEqual(run("SELECT id FROM a WHERE id IN (SELECT id FROM b)", a, b), a);
    assert.deepEqual(run("SELECT id FROM a WHERE EXISTS (SELECT 1 FROM b WHERE b.id = a.id)", a, b), a);
  }

  // two texts are equal only if they are the same text, even when both read as 7
  assert.deepEqual(run("SELECT a.id, b.id FROM a JOIN b ON a.id = b.id", padded, [["0007"]]), []);
  assert.deepEqual(run("SELECT a.id, b.id FROM a LEFT JOIN b ON a.id = b.id", padded, [["0007"]]), [["007", null]]);
  assert.deepEqual(run("SELECT a.id, b.id FROM a JOIN b USING (id)", [["007"], [7]], [["0007"], ["007"]]), [["007", "007"], [7, "0007"], [7, "007"]]);

  // NULL matches nothing; a left row without a match appears once
  assert.deepEqual(run("SELECT a.id, b.id FROM a JOIN b ON a.id = b.id", [[null]], [[null]]), []);
  assert.deepEqual(run("SELECT a.id, b.id FROM a LEFT JOIN b ON a.id = b.id", [[null], [8]], [[null], ["007"], ["0007"]]), [[null, null], [8, null]]);

  // several columns, over every pair of these values
  const values = [7, "7", "007", "0007", 1000, "1,000", 0, "0", "x", "s7", null];
  const all = values.flatMap((x) => values.map((y) => [x, y]));
  const where = run("SELECT a.x, a.y, b.x, b.y FROM a CROSS JOIN b WHERE a.x = b.x AND a.y = b.y", all, all, ["x", "y"]);
  const alone = all.filter(([x, y]) => x === null || y === null).map((r) => [...r, null, null]);
  const sorted = (rows) => rows.map((r) => JSON.stringify(r)).sort();
  for (const on of ["ON a.x = b.x AND a.y = b.y", "USING (x, y)"]) {
    assert.deepEqual(run(`SELECT a.x, a.y, b.x, b.y FROM a JOIN b ${on}`, all, all, ["x", "y"]), where);
    assert.deepEqual(sorted(run(`SELECT a.x, a.y, b.x, b.y FROM a LEFT JOIN b ${on}`, all, all, ["x", "y"])), sorted([...where, ...alone]));
  }
});

test("sql: joining on long text ids stays fast", () => {
  // these stay text, and hundreds of neighbours round to the same number
  const id = (i) => String(12345678901234567890n + BigInt(i));
  const ids = Array.from({ length: 20000 }, (_, i) => [id(i)]);
  const db = [{ names: ["a"], head: ["id"], rows: ids }, { names: ["b"], head: ["id"], rows: ids }];
  const t0 = performance.now();
  assert.equal(execute("SELECT COUNT(*) FROM a JOIN b ON a.id = b.id", db).rows[0][0], 20000);
  assert.ok(performance.now() - t0 < 3000);
});

test("sql: expressions and functions", async () => {
  const [r] = await rows(
    "SELECT 7/2, 7 % 3, 1 + NULL, 'a' || 'b', -amount, ROUND(2.345, 2), UPPER(rep), LENGTH('héllo'), SUBSTR('abcdef', -3, 2), " +
      "REPLACE(region, 'th', 'TH'), COALESCE(NULL, 'x'), NULLIF(1, 1), IIF(amount > 100, 'big', 'small'), " +
      "CASE region WHEN 'North' THEN 'N' ELSE '?' END, CAST('42.9' AS INTEGER), YEAR(date), DATE('5/3/2024'), TYPEOF(amount) FROM data LIMIT 1"
  );
  assert.equal(r, "3.5,1,,ab,-120,2.35,ADA,5,de,NorTH,x,,big,N,42,2024,2024-03-05,integer");
  assert.deepEqual(await rows("SELECT 1 / 0, 'x' + 1, NULL = NULL, NULL IS NULL, 2 IS NOT 3"), [",,,1,1"]);
});

test("sql: union", async () => {
  const both = [SALES, PEOPLE];
  assert.deepEqual(await rows("SELECT rep FROM t1 UNION SELECT id FROM t2 ORDER BY 1 DESC", both, []), ["Dee", "Cy", "Bob", "Ada"]);
  assert.equal((await rows("SELECT rep FROM t1 UNION ALL SELECT id FROM t2", both, [])).length, 8);
  await bad("SELECT rep, amount FROM t1 UNION SELECT id FROM t2", /same number of columns/, both, []);
});

test("sql: helpful errors", async () => {
  await bad("SELECT regon FROM data", /Did you mean "region"/);
  await bad("SELECT * FROM sale", /Did you mean sales/);
  await bad("SELECT region FROM data WHERE SUM(amount) > 1", /HAVING/);
  await bad("SELECT * FROM data WHERE", /ends too early/);
  await bad("DELETE FROM data", /Only SELECT/);
  await bad("SELECT * FROM data WHERE amount = (SELECT amount FROM data)", /gave 5 rows.*IN \(SELECT/s);
  await bad("SELECT * FROM data WHERE rep IN (SELECT rep, amount FROM data)", /one column; this one has 2/);
  await bad("SELECT * FROM data WHERE amount > ALL (SELECT 1)", /MAX/);
  await bad("SELECT COALESCE(SELECT 1, 2)", /brackets/);
  await bad("WITH RECURSIVE x AS (SELECT 1) SELECT * FROM x", /RECURSIVE/);
  await bad("WITH x AS (SELECT 1), X AS (SELECT 2) SELECT * FROM x", /already used/);
  await bad("WITH x(a, b) AS (SELECT 1) SELECT * FROM x", /names 2 columns, but its query has 1/);
  await bad("WITH x AS (SELECT nope FROM data) SELECT 1", /No column called "nope"/); // checked even when unused
  await bad("SELECT (SELECT z.rep FROM data) FROM data", /No table or alias called "z"/);
  await bad("SELECT rep FROM (SELECT a.rep, b.rep FROM data a JOIN data b ON a.rep = b.rep) j", /its own name/);
  await bad("SELECT desc FROM data", /double quotes/);
  await bad("SELECT FOO(rep) FROM data", /Unknown function FOO/);
  await bad("SELECT 'abc FROM data", /never closed/);
  await bad("SELECT * FROM data RIGHT JOIN data b ON 1", /LEFT JOIN/);
  await bad("SELECT 1; SELECT 2", /one query/);
  await bad("", /Write a query/);
});

test("sql: WITH and subqueries", async () => {
  const both = [SALES, PEOPLE];
  const names = ["sales.csv", "people.csv"];
  assert.deepEqual(await rows("WITH totals AS (SELECT region, SUM(amount) AS total FROM sales GROUP BY region) SELECT region FROM totals WHERE total > (SELECT AVG(total) FROM totals)"), ["East"]);
  assert.deepEqual(await rows("WITH a(r, t) AS (SELECT rep, SUM(amount) FROM data GROUP BY rep), b AS (SELECT * FROM a WHERE t > 50) SELECT r, t FROM b ORDER BY t"), ["Bob,80", "Ada,360.5"]);
  assert.deepEqual(await rows("WITH sales AS (SELECT 1 AS one) SELECT * FROM sales"), ["1"]); // hides the file of that name
  assert.deepEqual(await rows("SELECT m FROM (SELECT region, MAX(amount) m FROM data GROUP BY region) WHERE region = 'North'"), ["120"]);
  assert.deepEqual(await rows("SELECT rep, amount FROM data WHERE amount = (SELECT MAX(amount) FROM data)"), ["Ada,200.5"]);
  assert.deepEqual(await rows("SELECT name FROM people WHERE id NOT IN (SELECT rep FROM sales)", both, names), ["Dee D"]);
  assert.deepEqual(await rows("SELECT (SELECT 1 WHERE 1 = 0) IS NULL"), ["1"]); // no rows is NULL
  assert.deepEqual(await rows("SELECT rep FROM data LIMIT (SELECT 2)"), ["Ada", "Bob"]);
});

test("sql: subqueries that read the outer row", async () => {
  const both = [SALES, PEOPLE];
  const names = ["sales.csv", "people.csv"];
  assert.deepEqual(await rows("SELECT name, (SELECT COUNT(*) FROM sales WHERE rep = p.id) n FROM people p", both, names), ["Ada Lovelace,3", "Bob Babbage,1", "Dee D,0"]);
  assert.deepEqual(await rows("SELECT name FROM people p WHERE NOT EXISTS (SELECT 1 FROM sales s WHERE s.rep = p.id)", both, names), ["Dee D"]);
  assert.deepEqual(await rows("SELECT region, amount FROM sales s WHERE amount = (SELECT MAX(amount) FROM sales WHERE region = s.region)"), ["North,120", "South,80", "East,200.5"]);
  // two levels up, and through a subquery in FROM
  assert.deepEqual(await rows("SELECT name FROM people p WHERE EXISTS (SELECT 1 FROM sales s WHERE s.rep = p.id AND s.amount > (SELECT AVG(x.amount) FROM sales x WHERE x.rep = p.id))", both, names), ["Ada Lovelace"]);
  assert.deepEqual(await rows("SELECT name FROM people p WHERE 1 < (SELECT n FROM (SELECT COUNT(*) n FROM sales WHERE rep = p.id) c)", both, names), ["Ada Lovelace"]);
});

test("sql: NULLs in subqueries follow the standard", () => {
  const db = [{ names: ["a"], head: ["v"], rows: [[1], [2], [null]] }, { names: ["b"], head: ["w"], rows: [[1], [null]] }, { names: ["none"], head: ["w"], rows: [] }];
  const one = (sql) => execute(sql, db).rows.map((r) => r[0]);
  assert.deepEqual(one("SELECT v IN (SELECT w FROM b) FROM a"), [1, null, null]);
  assert.deepEqual(one("SELECT v FROM a WHERE v NOT IN (SELECT w FROM b)"), []); // the classic trap
  assert.deepEqual(one("SELECT v IN (SELECT w FROM none) FROM a"), [0, 0, 0]);
  assert.deepEqual(one("SELECT v NOT IN (SELECT w FROM none) FROM a"), [1, 1, 1]);
  // text that looks like a number matches the number, as it does with =
  assert.deepEqual(execute("SELECT 7 IN (SELECT x FROM t), EXISTS (SELECT 1 FROM t WHERE x = o.n) FROM o", [{ names: ["t"], head: ["x"], rows: [["007"]] }, { names: ["o"], head: ["n"], rows: [[7]] }]).rows, [[1, 1]]);
});

test("sql: a subquery per row stays fast on big files", () => {
  const n = 50000;
  const db = [{ names: ["o"], head: ["id", "k"], rows: Array.from({ length: n }, (_, i) => [i, i % 9973]) }, { names: ["p"], head: ["id", "v"], rows: Array.from({ length: n }, (_, i) => [i, i % 11]) }];
  const t0 = performance.now();
  assert.equal(execute("SELECT COUNT(*) FROM o WHERE EXISTS (SELECT 1 FROM p WHERE p.id = o.id AND p.v > 5)", db).rows[0][0], 22725);
  assert.equal(execute("SELECT COUNT(*) FROM o WHERE k NOT IN (SELECT id FROM p WHERE v = 0)", db).rows[0][0], db[0].rows.filter(([, k]) => k % 11).length);
  assert.ok(performance.now() - t0 < 3000); // reading p once per row of o would take minutes
});

test("sql: quoted and messy column names", async () => {
  const csv = 'Unit Price,"Order ID",select\n3.5,A1,x\n';
  assert.deepEqual(await rows('SELECT "Unit Price" * 2, [Order ID], `select` FROM data', csv, []), ["7,A1,x"]);
  assert.deepEqual(await rows("SELECT unit_price, order_id FROM data", csv, []), ["3.5,A1"]); // snake_case finds "Unit Price"
  assert.match(await sql("SELECT * FROM data", "a;b\n1;2\n", []), /^a;b\n1;2/); // keeps the separator
});

test("sql: in pipes", async () => {
  const res = await runPipe(registry, 'data csv-clean | data sql --query "SELECT a, b * 10 AS b10 FROM data" | data csv-json', "A ,b\n x,1\n");
  assert.deepEqual(JSON.parse(res.output), [{ a: "x", b10: 10 }]);
  const two = await runPipe(registry, "data sql --query 'SELECT COUNT(*) FROM t2'", ["a\n1", "b\n1\n2"]);
  assert.equal(two.output.trim().split("\n")[1], "2");
});

test("sql: a big join uses the hash path", async () => {
  const n = 20000;
  const a = "id,v\n" + Array.from({ length: n }, (_, i) => `${i},${i % 7}`).join("\n");
  const b = "id,w\n" + Array.from({ length: n }, (_, i) => `${i},${i % 5}`).join("\n");
  const t0 = performance.now();
  const out = await rows("SELECT COUNT(*), SUM(v + w) FROM t1 JOIN t2 ON t1.id = t2.id", [a, b], []);
  assert.equal(out[0].split(",")[0], String(n));
  assert.ok(performance.now() - t0 < 3000);
  assert.ok(parse("SELECT 1").selects.length === 1);
  assert.equal(execute("SELECT 2 * 3", [], null).rows[0][0], 6);
});
