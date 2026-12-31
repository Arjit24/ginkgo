// Tests for the second batch of no-library tools.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createRegistry, tools, runPipe } from "../../packages/core/index.js";
import { diffLines } from "../../packages/core/tools/text/diff.js";
import { safeUrl } from "../../packages/core/tools/text/markdown.js";
import { parseColor, format, contrastRatio } from "../../packages/core/tools/design/color-math.js";
import { suggest } from "../../packages/core/tools/design/contrast.js";
import { luhn } from "../../packages/core/tools/security/redact.js";
import { niceTicks, SERIES } from "../../packages/core/tools/data/chart.js";
import { toCsv, readTable } from "../../packages/core/tools/data/csv.js";

const reg = createRegistry(tools);
const run = async (id, input, params) => (await reg.run(id, input, params, { runtime: "node" })).output;
const rejects = (p, code, re) => assert.rejects(p, (e) => (e.code === code && (!re || re.test(e.message))) || assert.fail(`${e.code}: ${e.message}`));
const b64url = (s) => Buffer.from(s).toString("base64url");

// ── dev.jwt ──
test("dev.jwt: decodes, explains dates, checks HMAC", async () => {
  const head = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ sub: "42", name: "Ada ✓", iat: 1700000000, exp: 1700003600 }));
  const sig = createHmac("sha256", "s3cret").update(`${head}.${body}`).digest("base64url");
  const token = `${head}.${body}.${sig}`;
  const out = JSON.parse(await run("dev.jwt", `Bearer ${token}\n`));
  assert.equal(out.payload.name, "Ada ✓");
  assert.equal(out.claims.issuedAt, "2023-11-14T22:13:20.000Z");
  assert.equal(out.claims.expired, true);
  assert.match(out.signature.status, /^not checked/);
  assert.equal(JSON.parse(await run("dev.jwt", token, { secret: "s3cret" })).signature.status, "valid");
  assert.match(JSON.parse(await run("dev.jwt", token, { secret: "nope" })).signature.status, /^invalid/);
  const none = `${b64url('{"alg":"none"}')}.${body}.`;
  assert.match(JSON.parse(await run("dev.jwt", none)).signature.status, /^none/);
  await rejects(run("dev.jwt", "a.b"), "BAD_INPUT", /3 parts/);
  await rejects(run("dev.jwt", "a.b.c.d.e"), "UNSUPPORTED", /encrypted/);
  await rejects(run("dev.jwt", `${head}.!!!.x`), "BAD_INPUT", /payload/);
});

// ── dev.regex ──
test("dev.regex: match, groups, replace, split, test, errors", async () => {
  const text = "ada@x.org, bob@y.com and nobody";
  assert.equal(await run("dev.regex", text, { pattern: "\\w+@[\\w.]+" }), "ada@x.org\nbob@y.com");
  assert.equal(await run("dev.regex", text, { pattern: "(\\w+)@", group: 1 }), "ada\nbob");
  assert.equal(await run("dev.regex", text, { pattern: "\\w+@", flags: "" }), "ada@"); // no g → first only
  assert.equal(await run("dev.regex", "a  b   c", { pattern: "\\s+", mode: "replace", replacement: "-" }), "a-b-c");
  assert.equal(await run("dev.regex", "2024-05-01", { pattern: "(\\d+)-(\\d+)-(\\d+)", mode: "replace", replacement: "$3/$2/$1" }), "01/05/2024");
  assert.equal(await run("dev.regex", "a,b;c", { pattern: "[,;]", mode: "split" }), "a\nb\nc");
  assert.equal(await run("dev.regex", "ABC", { pattern: "abc", flags: "gi", mode: "test" }), "true");
  assert.equal(await run("dev.regex", "", { pattern: "x*" }), ""); // empty matches don't loop forever
  await rejects(run("dev.regex", "x", { pattern: "(" }), "BAD_PARAM", /Invalid pattern/);
  await rejects(run("dev.regex", "x", { pattern: "" }), "BAD_PARAM", /Enter a pattern/);
  await rejects(run("dev.regex", "x", { pattern: "x", flags: "gq" }), "BAD_PARAM");
  await rejects(run("dev.regex", "ab", { pattern: "(a)", group: 3 }), "BAD_PARAM", /no group 3/);
});

// ── text.diff ──
test("text.diff: Myers ops rebuild both sides (fuzz)", () => {
  let seed = 7;
  const rnd = (n) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n);
  for (let t = 0; t < 300; t++) {
    const a = Array.from({ length: rnd(12) }, () => "abcd"[rnd(4)]);
    const b = Array.from({ length: rnd(12) }, () => "abcd"[rnd(4)]);
    const ops = diffLines(a, b);
    assert.deepEqual(ops.filter((o) => o.op !== "+").map((o) => o.text), a);
    assert.deepEqual(ops.filter((o) => o.op !== "-").map((o) => o.text), b);
    // Myers is minimal: edits = len(a) + len(b) − 2·LCS
    const L = Array.from({ length: a.length + 1 }, () => Array(b.length + 1).fill(0));
    for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    assert.equal(ops.filter((o) => o.op !== " ").length, a.length + b.length - 2 * L[0][0]);
  }
});

test("text.diff: unified output, options, errors", async () => {
  const before = "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n";
  const after = "one\ntwo\nTHREE\nfour\nfive\nsix\nseven\neight\nnine\n";
  assert.equal(
    await run("text.diff", [before, after], { context: 1 }),
    "--- before\n+++ after\n@@ -2,3 +2,3 @@\n two\n-three\n+THREE\n four\n@@ -8,1 +8,2 @@\n eight\n+nine"
  );
  assert.equal(await run("text.diff", ["a\nb", "a\nb\n"]), ""); // a final newline isn't a change
  assert.equal(await run("text.diff", ["Hello  World", "hello world"], { ignoreCase: true, ignoreWhitespace: true }), "");
  assert.match(await run("text.diff", ["", "new"]), /@@ -0,0 \+1,1 @@\n\+new/);
  await rejects(run("text.diff", "just one"), "BAD_INPUT", /two texts/);
});

// ── text.markdown ──
test("text.markdown: blocks and inline", async () => {
  const md = (s, p) => run("text.markdown", s, p);
  assert.equal(await md("# Hi *there*"), '<h1 id="hi-there">Hi <em>there</em></h1>');
  assert.equal(await md("a **b** _c_ ~~d~~ `<e>`"), "<p>a <strong>b</strong> <em>c</em> <del>d</del> <code>&lt;e&gt;</code></p>");
  assert.equal(await md("snake_case_name and 2*3*4"), "<p>snake_case_name and 2*3*4</p>");
  assert.equal(await md("- a\n- [x] b\n  - c"), '<ul>\n<li>a</li>\n<li class="task"><input type="checkbox" disabled checked> b\n<ul>\n<li>c</li>\n</ul></li>\n</ul>');
  assert.equal(await md("3. x\n4. y"), '<ol start="3">\n<li>x</li>\n<li>y</li>\n</ol>');
  assert.equal(await md("```js\nif (a < b) {}\n```"), '<pre><code class="language-js">if (a &lt; b) {}</code></pre>');
  assert.equal(await md("| a | b |\n|:-|-:|\n| 1 | 2 |"), '<table>\n<thead><tr><th align="left">a</th><th align="right">b</th></tr></thead>\n<tbody>\n<tr><td align="left">1</td><td align="right">2</td></tr>\n</tbody>\n</table>');
  assert.equal(await md("> q\n> r"), "<blockquote>\n<p>q\nr</p>\n</blockquote>");
  assert.equal(await md("Title\n==="), '<h1 id="title">Title</h1>');
  assert.equal(await md("a  \nb"), "<p>a<br>\nb</p>");
  assert.match(await md("# Doc", { document: true }), /^<!DOCTYPE html>[\s\S]*<title>Doc<\/title>/);
});

test("text.markdown: never outputs live HTML or unsafe links", async () => {
  const html = await run("text.markdown", '<script>alert(1)</script>\n\n[x](javascript:alert(1)) [y](JaVaScRiPt:1) <img src=x onerror=alert(1)>\n\n![p](data:text/html;base64,PHNjcmlwdD4=) [ok](https://e.com/?a=1&b="2") [rel](./a.md)');
  assert.doesNotMatch(html, /<script|<img src=x|onerror="|javascript:/i);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /href="https:\/\/e\.com\/\?a=1&amp;b=&quot;2&quot;"/);
  assert.match(html, /href="\.\/a\.md"/);
  assert.equal(safeUrl("data:image/png;base64,iVBORw0KGgo=", { image: true }), "data:image/png;base64,iVBORw0KGgo=");
  assert.equal(safeUrl("data:image/png;base64,iVBORw0KGgo="), "#"); // only for images
});

// ── design ──
test("design.color: parses and converts", async () => {
  assert.equal(await run("design.color", "tomato", { to: "hex" }), "#ff6347");
  assert.equal(await run("design.color", "#e3261b", { to: "rgb" }), "rgb(227 38 27)");
  assert.equal(await run("design.color", "rgb(255, 0, 0)", { to: "hsl" }), "hsl(0 100% 50%)");
  assert.equal(await run("design.color", "hsl(120 100% 25% / 50%)", { to: "hex" }), "#00800080");
  assert.equal(await run("design.color", "oklch(62.8% 0.2577 29.23)", { to: "hex" }), "#ff0000");
  assert.equal(await run("design.color", "#f00", { to: "name" }), "red");
  assert.equal(await run("design.color", "#123456", { to: "name" }), "(no CSS name)");
  assert.equal(await run("design.color", "red\nblue", { to: "hex" }), "#ff0000\n#0000ff");
  assert.equal(await run("design.color", "red"), "#ff0000\nrgb(255 0 0)\nhsl(0 100% 50%)\noklch(62.8% 0.258 29.2)\nred");
  await rejects(run("design.color", "red\nnope"), "BAD_INPUT", /^Line 2:/);
  // round trip through every format
  for (const hex of ["#e3261b", "#1f4fbf", "#0b7a3e", "#777777", "#000000", "#ffffff"]) {
    const c = parseColor(hex);
    for (const f of ["rgb", "hsl", "oklch"]) assert.equal(format.hex(parseColor(format[f](c))), hex, `${hex} via ${f}`);
  }
});

test("design.contrast: WCAG ratio, levels, suggestions", async () => {
  const r = await run("design.contrast", null, { foreground: "#777777", background: "#ffffff" });
  assert.equal(r.ratio, 4.47); // floored, so it can't round up to a pass
  assert.equal(r.passes["AA normal"], false);
  assert.equal(r.passes["AA large"], true);
  const fix = parseColor(r.suggestions["AA normal"]);
  assert.ok(contrastRatio(fix, parseColor("#fff")) >= 4.5);
  assert.ok(contrastRatio(fix, parseColor("#fff")) < 4.7, "the nearest passing colour, not black");
  assert.equal((await run("design.contrast", null, { foreground: "black", background: "white" })).ratio, 21);
  assert.equal((await run("design.contrast", null, { foreground: "#fff", background: "#000" })).suggestions["AA normal"], null);
  assert.equal(suggest(parseColor("#888"), parseColor("#808080"), 21), null); // impossible target
  await rejects(run("design.contrast", null, { foreground: "nope" }), "BAD_INPUT");
});

test("design.gradient and design.shadow: CSS out", async () => {
  assert.equal(await run("design.gradient", null, { colors: "red, blue 80%" }), "background: linear-gradient(90deg, red, blue 80%);");
  assert.equal(await run("design.gradient", null, { colors: "rgb(1, 2, 3), #fff", kind: "radial" }), "background: radial-gradient(circle, rgb(1, 2, 3), #fff);");
  assert.equal(await run("design.gradient", null, { colors: "red, blue", kind: "conic", angle: 45, repeating: true }), "background: repeating-conic-gradient(from 45deg, red, blue);");
  await rejects(run("design.gradient", null, { colors: "red" }), "BAD_PARAM", /two colours/);
  await rejects(run("design.gradient", null, { colors: "red, nope" }), "BAD_INPUT");
  assert.equal(await run("design.shadow", null, { layers: 1, y: 2, blur: 4, opacity: 50 }), "box-shadow: 0px 2px 4px rgb(0 0 0 / 0.5);");
  const three = await run("design.shadow", null, {});
  assert.equal(three.split(",\n").length, 3);
  assert.match(three, /^box-shadow: 0px 1\.143px 3\.429px rgb\(0 0 0 \/ 0\.107\)/);
  assert.match(await run("design.shadow", null, { inset: true, layers: 1 }), /^box-shadow: inset /);
});

// ── security.redact ──
test("security.redact: finds personal data, not dates or ids", async () => {
  const text = "Mail jane.doe@example.co.uk, call +1 (555) 123-4567 or +4915112345678.\nCard 4111 1111 1111 1111; ref 1234 5678 9012 3456; date 2024-05-01; id 12345678.\nIP 192.168.0.1 and fe80::1, see https://e.com/x. Alice met alice and Bob.";
  const out = await run("security.redact", text, { urls: true, words: "Alice" });
  assert.equal(out,
    "Mail [EMAIL], call [PHONE] or [PHONE].\nCard [CARD]; ref 1234 5678 9012 3456; date 2024-05-01; id 12345678.\nIP [IP] and [IP], see [URL]. [REDACTED] met [REDACTED] and Bob.");
  assert.match(await run("security.redact", "a@b.io", { style: "block" }), /^█████$/);
  assert.equal(await run("security.redact", "https://e.com"), "https://e.com"); // links off by default
  assert.ok(luhn("4111111111111111") && !luhn("4111111111111112"));
});

// ── data ──
const CSV = 'city,pop,country\nBerlin,"3,645,000",DE\nbonn,330000,DE\nParis,2161000,FR\nOslo,,NO';

test("data.csv-view: filter and sort, numbers numerically, blanks last", async () => {
  assert.equal(await run("data.csv-view", CSV, { sortBy: "pop", order: "desc" }), 'city,pop,country\nBerlin,"3,645,000",DE\nParis,2161000,FR\nbonn,330000,DE\nOslo,,NO');
  assert.equal(await run("data.csv-view", CSV, { sortBy: "pop" }), 'city,pop,country\nbonn,330000,DE\nParis,2161000,FR\nBerlin,"3,645,000",DE\nOslo,,NO');
  assert.equal(await run("data.csv-view", CSV, { filter: "de", column: "country", sortBy: "city" }), 'city,pop,country\nBerlin,"3,645,000",DE\nbonn,330000,DE');
  await assert.rejects(run("data.csv-view", CSV, { sortBy: "nope" }), (e) => e.code === "BAD_PARAM" && /Columns: city, pop, country/.test(e.hint));
});

test("data.csv-stats: types and numbers", async () => {
  const s = JSON.parse(await run("data.csv-stats", CSV + "\nRome,2800000,IT\nRome,2800000,IT", { top: 1 }));
  assert.equal(s.rows, 6);
  assert.equal(s.duplicateRows, 1);
  const pop = s.fields[1];
  assert.deepEqual([pop.type, pop.count, pop.missing, pop.min, pop.max, pop.median], ["integer", 5, 1, 330000, 3645000, 2800000]);
  assert.deepEqual(s.fields[2].top, [{ value: "DE", count: 2 }]);
  const types = JSON.parse(await run("data.csv-stats", "a,b,c,d\n1.5,yes,2024-01-02,x\n2,no,2024-03-04,"));
  assert.deepEqual(types.fields.map((f) => f.type), ["number", "boolean", "date", "text"]);
  assert.equal(types.fields[2].earliest, "2024-01-02");
  assert.equal(JSON.parse(await run("data.csv-stats", "m\n2024-01\n2024-02")).fields[0].type, "date"); // year-month
});

test("data.csv-clean: title lines, spaces, empties, duplicates, names", async () => {
  const messy = "Sales export\nGenerated today\n\n Name , Total Amount,,Name\n Ada ,10,,x\n\n Ada ,10,,x\nBob,20,,y\n,,,\n";
  const p = { skipRows: 2, trim: true, dropEmptyRows: true, dropEmptyColumns: true, dedupe: true };
  assert.equal(await run("data.csv-clean", messy, { ...p, headers: "snake" }), "name,total_amount,name_2\nAda,10,x\nBob,20,y");
  assert.equal(await run("data.csv-clean", messy, { ...p, headers: "title", output: "semicolon" }), "Name;Total Amount;Name 2\nAda;10;x\nBob;20;y");
  assert.equal(await run("data.csv-clean", "a,b\n x ,1\n x ,1", { trim: false, dedupe: false, dropEmptyRows: false, dropEmptyColumns: false }), 'a,b\n" x ",1\n" x ",1'); // spaces kept, so quoted
});

test("data.csv-split: names, limits, keep", async () => {
  assert.equal(await run("data.csv-split", "name,age\nAda King Lovelace,36\nAlan Turing,41\n,0", { column: "name", into: "first, last" }), "first,last,age\nAda,King Lovelace,36\nAlan,Turing,41\n,,0");
  assert.equal(await run("data.csv-split", "id,date\n1,2024-05-01", { column: "2", separator: "-", keep: true }), "id,date,date_1,date_2,date_3\n1,2024-05-01,2024,05,01");
  assert.equal(await run("data.csv-split", 'tags\n"a, b, c"', { separator: "comma", parts: 2 }), 'tags_1,tags_2\na,"b,c"');
  await rejects(run("data.csv-split", "a\n1", { column: "zzz" }), "BAD_PARAM");
});

test("data.yaml: JSON and CSV to YAML, quoting what YAML would misread", async () => {
  const y = await run("data.yaml", JSON.stringify({ v: "1.0", on: "yes", n: 8080, t: true, nil: null, e: "", d: "2024-05-01", k: "a: b", list: [{ id: 1, x: [] }, "z"], m: "l1\nl2" }));
  assert.equal(y, 'v: "1.0"\n"on": "yes"\n"n": 8080\nt: true\nnil: null\ne: ""\nd: "2024-05-01"\nk: "a: b"\nlist:\n- id: 1\n  x: []\n- z\nm: |-\n  l1\n  l2\n');
  assert.equal(await run("data.yaml", "name,age,ok\nAda,36,true\nBo,007,"), '- name: Ada\n  age: 36\n  ok: true\n- name: Bo\n  age: "007"\n  ok: ""\n');
  assert.equal(await run("data.yaml", '{"a":{"b":{"c":1}}}', { indent: "4" }), "a:\n    b:\n        c: 1\n");
  await rejects(run("data.yaml", "{bad json"), "BAD_INPUT", /isn't valid JSON/);
});

test("data.chart: SVG with the dataviz rules", async () => {
  const csv = "month,sales,costs\n2024-02,135,90\n2024-01,120,80\n2024-03,,95";
  const line = await run("data.chart", csv, { kind: "line", x: "month" });
  assert.match(line, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]*role="img"/);
  assert.ok(line.indexOf(">2024-01<") < line.indexOf(">2024-02<"), "dates in order");
  assert.match(line, new RegExp(`stroke="${SERIES[0]}" stroke-width="2"`));
  assert.match(line, /<title>2024-01 · sales: 120<\/title>/);
  assert.match(line, /costs 95/); // direct label at the end
  const bars = await run("data.chart", "region,amount\nN,10\nS,30\nN,5", { aggregate: "sum", sort: "desc" });
  assert.ok(bars.indexOf(">S<") < bars.indexOf(">N<"));
  assert.match(bars, /<title>N · amount: 15<\/title>/);
  assert.match(bars, /<title>amount by region<\/title>/);
  assert.doesNotMatch(bars, /aria-label="Legend"/); // one series: the title names it
  assert.match(await run("data.chart", "k\na\nb\na", { aggregate: "count" }), /<title>a · Count: 2<\/title>/);
  assert.match(await run("data.chart", "a,<b>\nx,1"), /&lt;b&gt;/); // labels are escaped
  await rejects(run("data.chart", "a,b\nx,y"), "BAD_PARAM", /no number column/);
  assert.deepEqual(niceTicks(0, 180), [0, 50, 100, 150, 200]);
  assert.deepEqual(niceTicks(-12, 47), [-20, 0, 20, 40, 60]);
});

test("csv helpers: quoting round-trips", () => {
  const rows = [["a,b", 'say "hi"', " pad "], ["line\nbreak", "", "x"]];
  const t = readTable(toCsv(["h1", "h2", "h3"], rows));
  assert.deepEqual(t.rows, rows);
});

// ── pipes with the new tools ──
test("pipes: new tools chain", async () => {
  const out = await runPipe(reg, 'echo "name,dept\nAda,R&D\nBo,Ops\nCy,R&D" | data csv-stats | data yaml', undefined, { runtime: "node" });
  assert.match(out.output, /^rows: 3\ncolumns: 2\n/);
  const pw = await runPipe(reg, 'echo "mail ada@x.org now" | security redact block | text transform upper', undefined, { runtime: "node" });
  assert.equal(pw.output, "MAIL █████ NOW");
  await assert.rejects(runPipe(reg, "echo a | text transform | text diff"), (e) => e.code === "PIPE_TYPE" && /only come first/.test(e.message));
});
