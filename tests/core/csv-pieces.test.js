// Cutting a big CSV into pieces (packages/core/tools/data/csv-pieces.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRegistry, tools, zipNames } from "../../packages/core/index.js";
import { parseCsv } from "../../packages/core/tools/data/csv-json.js";
import { toBytes, toText } from "../../packages/core/tools/shared.js";
import { MAX_PIECES, pieceNames } from "../../packages/core/tools/data/csv-pieces.js";

const reg = createRegistry(tools);
const ID = "data.csv-pieces";

/** Cut text or bytes given in chunks of `step` bytes. Returns the summary and the files as text. */
async function cut(input, params = {}, { step = Infinity, name = "sales.csv", once = false, ...options } = {}) {
  const bytes = toBytes(input);
  const files = new Map();
  let undone = false;
  const source = {
    name, once, size: once ? null : bytes.length,
    async *chunks() {
      for (let i = 0; i < bytes.length; i += step) yield bytes.subarray(i, i + step);
    },
  };
  const sink = {
    file(n) {
      assert.ok(!files.has(n), `${n} is written once`);
      const f = { parts: [], closed: false };
      files.set(n, f);
      return { write: async (b) => void f.parts.push(b.slice()), close: async () => void (f.closed = true) };
    },
    undo: () => (files.clear(), (undone = true)),
  };
  let output;
  try {
    ({ output } = await reg.stream(ID, source, sink, params, { runtime: "node", ...options }));
  } catch (e) {
    e.undone = undone;
    e.left = files.size;
    throw e;
  }
  assert.ok([...files.values()].every((f) => f.closed), "every file is closed");
  return { ...output, names: [...files.keys()], text: [...files.values()].map((f) => Buffer.concat(f.parts).toString("utf8")) };
}
const code = (c, re) => (e) => (assert.equal(e.code, c, e.message), re && assert.match(e.message, re), true);

test("every piece starts with the column names, and the names sort in order", async () => {
  const r = await cut("id,n\n1,a\n2,b\n3,c\n4,d\n5,e\n", { rows: 2 });
  assert.deepEqual(r.names, ["sales-01.csv", "sales-02.csv", "sales-03.csv"]);
  assert.deepEqual(r.text, ["id,n\n1,a\n2,b\n", "id,n\n3,c\n4,d\n", "id,n\n5,e\n"]);
  assert.equal(r.rows, 5);
  assert.deepEqual(r.files.map((f) => f.rows), [2, 2, 1]);
  assert.deepEqual(r.files.map((f) => f.bytes), r.text.map((t) => t.length));
  const many = await cut("id\n" + Array.from({ length: 120 }, (_, i) => i).join("\n"), { rows: 1 });
  assert.deepEqual([many.names[0], many.names[119]], ["sales-001.csv", "sales-120.csv"]);
  assert.deepEqual(many.names, [...many.names].sort());
});

test("the default leaves room for the column names in Excel", () => {
  assert.ok(reg.get(ID).manifest.params.properties.rows.default + 1 <= 1_048_576);
});

test("a full last piece doesn't start an empty one", async () => {
  assert.deepEqual((await cut("id\n1\n2\n3\n4\n", { rows: 2 })).files.map((f) => f.rows), [2, 2]);
  assert.deepEqual((await cut("id\n1\n2\n3\n4\n\n\r\n\n", { rows: 2 })).text, ["id\n1\n2\n", "id\n3\n4\n\n\r\n\n"]);
});

test("line breaks, separators and quotes inside quoted cells never end a row", async () => {
  const rows = ['1,"two\nlines"', '2,"a, b"', '3,"say ""hi""\r\nthere"', '4,""', '5,"""\n"""', '6,ab"c', '7,"x" y"z'];
  for (const step of [1, 2, 3, 7, Infinity]) {
    const r = await cut(`id,note\n${rows.join("\n")}`, { rows: 1 }, { step });
    assert.deepEqual(r.text, rows.map((x, i) => `id,note\n${x}${i < rows.length - 1 ? "\n" : ""}`), `in chunks of ${step}`);
  }
});

test("CRLF, lone CR, no line break at the end, and quoted column names over two lines", async () => {
  assert.deepEqual((await cut("a,b\r\n1,2\r\n3,4", { rows: 1 }, { step: 1 })).text, ["a,b\r\n1,2\r\n", "a,b\r\n3,4"]);
  assert.deepEqual((await cut("a\r1\r2\r", { rows: 1 }, { step: 1 })).text, ["a\r1\r", "a\r2\r"]);
  assert.deepEqual((await cut('"a\nb",c\n1,2\n3,4\n', { rows: 1 })).text, ['"a\nb",c\n1,2\n', '"a\nb",c\n3,4\n']);
});

test("a BOM stays at the start of every piece, so Excel reads accents right", async () => {
  for (const step of [1, Infinity]) {
    const r = await cut('\ufeff"náme",n\nÅsa,1\n日本,2\n😀,3\n', { rows: 1 }, { step });
    assert.deepEqual(r.text, ['\ufeff"náme",n\nÅsa,1\n', '\ufeff"náme",n\n日本,2\n', '\ufeff"náme",n\n😀,3\n']);
  }
});

test("bytes that aren't UTF-8 are kept as they are", async () => {
  const latin = Uint8Array.from([...Buffer.from("n\ncaf"), 0xe9, 10, ...Buffer.from("na"), 0xef, 10]);
  const files = [];
  const sink = { file: () => (files.push([]), { write: (b) => void files.at(-1).push(...b), close() {} }), undo() {} };
  await reg.stream(ID, { name: "x.csv", size: latin.length, chunks: () => [latin] }, sink, { rows: 1 }, { runtime: "node" });
  assert.deepEqual(files, [[110, 10, 99, 97, 102, 0xe9, 10], [110, 10, 110, 97, 0xef, 10]]);
});

test("the separator is found, or given: it decides where a quoted cell can start", async () => {
  for (const [name, d] of Object.entries({ comma: ",", semicolon: ";", tab: "\t", pipe: "|" })) {
    const text = `a${d}b\n1${d}"x\ny"\n2${d}z\n`;
    const want = [`a${d}b\n1${d}"x\ny"\n`, `a${d}b\n2${d}z\n`];
    assert.deepEqual((await cut(text, { rows: 1 })).text, want, name);
    assert.deepEqual((await cut(text, { rows: 1, delimiter: name })).text, want, name);
  }
});

test("without column names, every row is data", async () => {
  assert.deepEqual((await cut("1,a\n2,b\n3,c\n", { rows: 2, header: false })).text, ["1,a\n2,b\n", "3,c\n"]);
});

test("random files: the pieces hold the same rows, and put together they are the same file", async () => {
  let seed = 7;
  const rnd = (n) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 8) % n;
  const CELLS = ["", "a", "12.50", "x y", '"q"', '"a,b"', '"l1\nl2"', '"l1\r\nl2"', '""""', '"say ""no"""', "é", "日本語", "😀", 'mid"dle', '";"', '"\r"', '"end" x'];
  for (let k = 0; k < 400; k++) {
    const nl = ["\n", "\r\n", "\r"][rnd(3)];
    const d = [",", ";", "\t", "|"][rnd(4)];
    const width = 2 + rnd(3);
    const n = 1 + rnd(12);
    const body = Array.from({ length: n }, () => Array.from({ length: width }, () => CELLS[rnd(CELLS.length)]).join(d) + (rnd(6) ? "" : nl)).join(nl);
    const text = (rnd(3) ? "" : "\ufeff") + Array.from({ length: width }, (_, i) => `c${i}`).join(d) + nl + body + (rnd(2) ? nl : "");
    const rows = 1 + rnd(5);
    const r = await cut(text, { rows }, { step: 1 + rnd(9), once: !rnd(4) });
    const [head, ...all] = parseCsv(toText(text), d);
    const parsed = r.text.map((t) => parseCsv(toText(t), d));
    assert.ok(parsed.every((p) => p[0].join() === head.join()), "column names");
    assert.deepEqual(parsed.flatMap((p) => p.slice(1)), all, JSON.stringify(text));
    assert.deepEqual(r.files.map((f) => f.rows), parsed.map((p) => p.length - 1));
    assert.ok(r.files.every((f, i) => f.rows === (i < r.files.length - 1 ? rows : f.rows) && f.rows > 0 && f.rows <= rows));
    // Take the column names off every piece but the first: the original, byte for byte.
    const top = text.slice(0, text.length - body.length - (text.endsWith(body) ? 0 : nl.length));
    assert.ok(r.text.every((t) => t.startsWith(top)));
    assert.equal(top + r.text.map((t) => t.slice(top.length)).join(""), text);
  }
});

test("a file that can only be read once is cut in one go, with names that still sort", async () => {
  const r = await cut("id\n1\n2\n3\n", { rows: 1 }, { once: true, step: 2 });
  assert.deepEqual(r.names, ["sales-0001.csv", "sales-0002.csv", "sales-0003.csv"]);
});

test("files that can't be cut are refused before anything is written", async () => {
  await assert.rejects(cut('id,n\n1,a\n2,"b\n3,c\n', { rows: 1 }), code("BAD_INPUT", /starts on line 3 is never closed/));
  await assert.rejects(cut("id,n\n"), code("BAD_INPUT", /no rows/));
  await assert.rejects(cut("\ufeff"), code("BAD_INPUT", /no CSV/));
  await assert.rejects(cut("\n\n\n"), code("BAD_INPUT", /no CSV/));
  await assert.rejects(cut(""), code("BAD_INPUT", /no CSV/));
  await assert.rejects(cut(Uint8Array.from([0x50, 0x4b, 3, 4, 1, 2])), code("BAD_INPUT", /Excel workbook/));
  await assert.rejects(cut(Uint8Array.from([0xff, 0xfe, 0x61, 0, 10, 0])), code("BAD_INPUT", /UTF-16/));
  await assert.rejects(cut("id\n1\n", { rows: 0 }), code("BAD_PARAM"));
  await assert.rejects(cut("id\n" + "1\n".repeat(MAX_PIECES + 1), { rows: 1 }), code("TOO_LARGE", /more than 9,999 files/));
  await assert.rejects(cut(`"id\n${"1,2\n".repeat(1_100_000)}`, {}, { step: 65_536 }), code("BAD_INPUT", /line 1 is never closed/));
});

test("if it fails or is cancelled halfway, nothing is left behind", async () => {
  await assert.rejects(cut('id\n1\n2\n"3\n', { rows: 1 }, { once: true }), (e) => e.undone && e.left === 0 && code("BAD_INPUT")(e));
  const ac = new AbortController();
  const text = "id\n" + "12345678\n".repeat(200_000);
  const onProgress = (f, note) => /Writing file 3/.test(note) && ac.abort();
  await assert.rejects(cut(text, { rows: 50_000 }, { step: 70_000, signal: ac.signal, onProgress }), (e) => e.undone && e.left === 0 && code("CANCELLED")(e));
});

test("progress goes up from 0 to 1 and says what it's doing", async () => {
  const seen = [];
  await cut("id\n" + "12345678\n".repeat(100_000), { rows: 40_000 }, { step: 70_000, onProgress: (f, note) => seen.push([f, note]) });
  assert.deepEqual(seen.map(([f]) => f), seen.map(([f]) => f).sort((a, b) => a - b));
  assert.equal(seen.at(-1)[0], 1);
  assert.equal(seen[0][1], "Counting the rows");
  assert.equal(seen.at(-1)[1], "Writing file 3 of 3");
});

test("in a flow it gives a zip; a TSV stays a TSV", async () => {
  const { output } = await reg.run(ID, "a\tb\n1\t2\n3\t4\n", { rows: 1 }, { runtime: "node", inputNames: ["shop.tsv"] });
  assert.deepEqual(zipNames(output), ["shop-01.tsv", "shop-02.tsv"]);
  assert.deepEqual(pieceNames("exports/May 2026.CSV"), ["May 2026", "csv"]);
  assert.deepEqual(pieceNames("rows"), ["rows", "csv"]);
});
