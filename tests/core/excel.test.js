// Excel workbooks: the reader, Excel to CSV, and every CSV tool opening .xlsx files.
// tests/fixtures/orders.xlsx is packed and laid out the way Excel writes files: a hidden
// sheet, shared and rich strings, a cell area that starts at B3, dates in four formats.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRegistry, tools, detectType, isAssignable, planPipe, runPipe, zip } from "../../packages/core/index.js";
import { openWorkbook, formatKind, dateText } from "../../packages/core/tools/data/xlsx.js";

const reg = createRegistry(tools);
const book = new Uint8Array(await readFile(new URL("../fixtures/orders.xlsx", import.meta.url)));
const run = async (id, input, params, opts) => (await reg.run(id, input, params, opts)).output;

test("excel-csv: values, dates, formulas and text as people see them", async () => {
  assert.equal(await run("data.excel-csv", book), [
    "person_id,ordered,amount,note,paid",
    '1,2024-01-31,0.3,"rush, ""today""",TRUE',
    "2,2024-01-31 14:30,1200.5,two parts,FALSE",
    "1,2024-02-01,0.0015,東京,",
    ",,,,",
    '2,,#DIV/0!,"line\nbreak & more",a<b',
  ].join("\n"));
});

test("excel-csv: choosing a sheet by name or number, hidden ones too", async () => {
  const team = "id,name,shift\n1,Ana,27:15\n2,Ben,";
  assert.equal(await run("data.excel-csv", book, { sheet: "r&d TEAM" }), team);
  assert.equal(await run("data.excel-csv", book, { sheet: "3" }), team);
  assert.equal(await run("data.excel-csv", book, { sheet: "Notes" }), "9");
  assert.equal(await run("data.excel-csv", book, { sheet: "3", output: "semicolon" }), team.replaceAll(",", ";"));
  await assert.rejects(run("data.excel-csv", book, { sheet: "Q9" }), (e) => /Orders, R&D team/.test(e.hint));
});

test("every CSV tool opens a workbook's first sheet that shows", async () => {
  for (const m of reg.list().filter((m) => m.input && [m.input.type, ...(m.input.also ?? [])].includes("csv"))) {
    if (m.id === "data.sql" || m.id === "data.chart") continue; // below, and it needs a column of numbers
    assert.ok(await run(m.id, book), m.id);
  }
  assert.equal(JSON.parse(await run("data.csv-json", book))[0].ordered, "2024-01-31");
  assert.equal(JSON.parse(await run("data.csv-stats", book)).rows, 5); // the blank row in the middle is kept, as Excel does in its own CSV
});

test("sql: each sheet is a table; a workbook with one sheet goes by the file's name", async () => {
  const query = "SELECT p.name, COUNT(*) n FROM orders o JOIN r_d_team p ON p.id = o.person_id GROUP BY p.name ORDER BY 1";
  assert.equal(await run("data.sql", [book], { query }, { inputNames: ["shop.xlsx"] }), "name,n\nAna,2\nBen,2");
  assert.equal(await run("data.sql", [book, "id,city\n1,Lisbon"], { query: "SELECT t.name, c.city FROM r_d_team t JOIN cities c USING (id)" }, { inputNames: ["shop.xlsx", "cities.csv"] }), "name,city\nAna,Lisbon");
  const single = workbook('<row><c><v>5</v></c></row><row><c><v>6</v></c></row>');
  assert.equal(await run("data.sql", [single], { query: "SELECT * FROM shop" }, { inputNames: ["shop.xlsx"] }), "5\n6");
});

test("flows and file types: .xlsx goes where CSV goes, and nowhere else", async () => {
  assert.equal(detectType({ name: "a.xlsx", head: book.subarray(0, 16) }), "xlsx");
  assert.equal(detectType({ name: "a.docx", head: book.subarray(0, 16) }), "zip");
  assert.ok(isAssignable("xlsx", "csv") && !isAssignable("xlsx", "text") && !isAssignable("csv", "xlsx"));
  assert.ok(reg.forInput("xlsx").some((m) => m.id === "data.csv-stats"));
  const plan = planPipe(reg, "data excel-csv --sheet 3 | data csv-json");
  assert.deepEqual(JSON.parse((await runPipe(reg, plan, book)).output)[0], { id: 1, name: "Ana", shift: "27:15" });
});

/** A small workbook around some rows, with names and prefixes as asked. */
function workbook(rows, { prefix = "", pr = "", styles = "" } = {}) {
  const p = prefix;
  const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const body = rows.replace(/<(\/?)(row|c|v|is|t)\b/g, `<$1${p}$2`);
  return zip([
    { path: "_rels/.rels", data: `<Relationships><Relationship Id="a" Type="${R}/officeDocument" Target="/xl/workbook.xml"/></Relationships>` },
    { path: "xl/workbook.xml", data: `<${p}workbook>${pr}<${p}sheets><${p}sheet name="Sheet1" r:id="x"/></${p}sheets></${p}workbook>` },
    { path: "xl/_rels/workbook.xml.rels", data: `<Relationships><Relationship Target="worksheets/a.xml" Type="${R}/worksheet" Id="x"/><Relationship Target="styles.xml" Type="${R}/styles" Id="y"/></Relationships>` },
    { path: "xl/styles.xml", data: `<styleSheet><cellXfs>${styles}</cellXfs></styleSheet>` },
    { path: "xl/worksheets/a.xml", data: `<${p}worksheet><${p}sheetData>${body}</${p}sheetData></${p}worksheet>` },
  ]);
}

test("excel: other writers' files: a prefix on every tag, no cell addresses, dates counted from 1904", async () => {
  assert.equal(await run("data.excel-csv", workbook('<row><c t="inlineStr"><is><t>a</t></is></c><c><v>2</v></c></row>', { prefix: "x:" })), "a,2");
  const dates = { styles: '<xf numFmtId="0"/><xf numFmtId="14"/>' };
  const row = '<row r="1"><c r="A1" s="1"><v>43860</v></c></row>';
  assert.equal(await run("data.excel-csv", workbook(row, dates)), "2020-01-30");
  assert.equal(await run("data.excel-csv", workbook(row, { ...dates, pr: '<workbookPr date1904="1"/>' })), "2024-01-31");
});

test("excel: number formats that mean a date or a time", () => {
  const cases = { "yyyy-mm-dd": "date", "[$-409]mmm d, yyyy;@": "date", "h:mm AM/PM": "time", "mm:ss.0": "time", "[h]:mm:ss": "elapsed", "d/m/yy h:mm": "datetime", '"due "0.00': null, "#,##0.00 [$€-407]": null, "0.00E+00": null, General: null, "[Red]0": null, "\\d0": null };
  for (const [code, want] of Object.entries(cases)) assert.equal(formatKind(164, code), want, code);
  assert.deepEqual([14, 22, 20, 46, 0, 10].map((id) => formatKind(id)), ["date", "datetime", "time", "elapsed", null, null]);
  assert.equal(dateText(1, "date"), "1900-01-01");
  assert.equal(dateText(59, "date"), "1900-02-28");
  assert.equal(dateText(61, "date"), "1900-03-01");
  assert.equal(dateText(0.5, "time"), "12:00");
  assert.equal(dateText(45322.999999, "datetime"), "2024-02-01 00:00"); // rounds to the second, as Excel shows it
  assert.equal(dateText(-1, "date"), null);
});

test("excel: files that aren't readable say what they are", async () => {
  const is = (input, want) => assert.rejects(openWorkbook(input), (e) => e.code === "BAD_INPUT" && want.test(e.message), String(want));
  await is(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), /old \.xls file, or an Excel file with a password/);
  await is(new TextEncoder().encode("a,b"), /isn't an Excel workbook/);
  await is(book.subarray(0, 900), /damaged/);
  await is(zip([{ path: "word/document.xml", data: "<w/>" }]), /zip file, not an Excel workbook/);
  await assert.rejects(run("data.excel-csv", workbook("")), /empty/);
  const broken = book.slice();
  for (let i = 300; i < broken.length - 1200; i += 7) broken[i] ^= 0x5a;
  await assert.rejects(run("data.excel-csv", broken), (e) => e.code === "BAD_INPUT");
});
