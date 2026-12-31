// Everyday utilities: QR codes, invoices, WAV reading/writing and audio trim.
// (Decoding the QR codes with a real scanner is checked in the browser.)
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRegistry, tools } from "../../packages/core/index.js";
import { encodeQr, byteCapacity } from "../../packages/core/tools/utils/qr-encode.js";
import { wifiText } from "../../packages/core/tools/utils/qr.js";
import { TEMPLATE, totals } from "../../packages/core/tools/utils/invoice.js";
import { decodeWav, encodeWav, guessSampleRate } from "../../packages/core/tools/utils/wav.js";
import { parseTime } from "../../packages/core/tools/utils/audio-trim.js";
import { batchOutputName } from "../../packages/core/batch.js";
import { pdfLib } from "../../packages/core/tools/pdf/lib.js";

const registry = createRegistry(tools);
const run = async (id, input, params = {}) => (await registry.run(id, input, params, { runtime: "node" })).output;
const rejects = (p, code, re) => assert.rejects(p, (e) => e.code === code && (!re || re.test(e.message)));

test("QR: the textbook example, and sizes by capacity", () => {
  const q = encodeQr("HELLO WORLD", { ecc: "Q" });
  assert.deepEqual([q.version, q.size, q.mode, q.mask], [1, 21, "alnum", 6]);
  assert.equal(encodeQr("01234567", { ecc: "M" }).mode, "numeric");
  assert.equal(encodeQr("café", { ecc: "M" }).mode, "byte");
  // the standard's byte capacities
  assert.equal(byteCapacity(1, "L"), 17);
  assert.equal(byteCapacity(1, "H"), 7);
  assert.equal(byteCapacity(40, "L"), 2953);
  assert.equal(byteCapacity(40, "H"), 1273);
  // exactly full stays at that version; one more byte moves up
  for (const v of [1, 10, 27]) {
    assert.equal(encodeQr("a".repeat(byteCapacity(v, "M")), { ecc: "M" }).version, v);
    assert.equal(encodeQr("a".repeat(byteCapacity(v, "M") + 1), { ecc: "M" }).version, v + 1);
  }
  assert.throws(() => encodeQr("a".repeat(2954), { ecc: "L" }), (e) => e.code === "TOO_LARGE");
  // finder pattern in the top-left corner: a dark 7×7 ring around a light ring around a 3×3 block
  const m = encodeQr("x", { ecc: "L" }).modules;
  const dark = (r, c) => !!m[r][c];
  assert.ok([0, 6].every((r) => [0, 1, 2, 3, 4, 5, 6].every((c) => dark(r, c))));
  assert.ok(!dark(1, 1) && !dark(5, 5) && dark(2, 2) && dark(4, 4) && dark(3, 3));
});

test("QR: SVG and PNG output, Wi-Fi text, bad colours", async () => {
  const svg = await run("utils.qr", "https://example.com", { format: "svg" });
  assert.match(new TextDecoder().decode(svg), /^<svg[^>]+viewBox="0 0 \d+ \d+"/);
  const png = await run("utils.qr", "https://example.com", { format: "png", scale: 4 });
  assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  assert.equal(wifiText({ ssid: 'Café; "Home"', password: "p@ss:w,rd\\1" }), 'WIFI:T:WPA;S:Café\\; \\"Home\\";P:p@ss\\:w\\,rd\\\\1;;');
  await rejects(run("utils.qr", "x", { color: "blue-ish" }), "BAD_PARAM");
  await rejects(run("utils.qr", ""), "BAD_INPUT");
});

test("invoice: totals in minor units, tax per rate after the discount", () => {
  const t = totals(TEMPLATE);
  assert.deepEqual([t.subtotal, t.tax, t.total], [98500, 20700, 119200]);
  const mixed = totals({
    items: [
      { description: "a", quantity: 1, price: 80, tax: 23 },
      { description: "b", quantity: 1, price: 40, tax: 6 },
      { description: "c", quantity: 1, price: 30, tax: 0 },
    ],
    discount: 30,
  });
  assert.deepEqual([mixed.subtotal, mixed.discount, mixed.taxes.map((x) => [x.rate, x.base, x.tax]), mixed.total],
    [15000, 3000, [[23, 6400, 1472], [6, 3200, 192]], 13664]); // the discount is spread before tax
  assert.equal(totals({ items: [{ quantity: 3, price: 1234 }] }, 0).total, 3702); // yen: no minor units
});

test("invoice: makes a PDF, and explains bad input", async () => {
  const bytes = await run("utils.invoice", JSON.stringify(TEMPLATE));
  const { PDFDocument, PDFName, PDFDict } = await pdfLib();
  const doc = await PDFDocument.load(bytes);
  assert.equal(doc.getPageCount(), 1);
  // every font says how wide its characters are (viewers spaced € wrongly without)
  const fonts = [...doc.context.enumerateIndirectObjects()].map(([, o]) => o).filter((o) => o instanceof PDFDict && o.get(PDFName.of("Type"))?.toString() === "/Font");
  assert.ok(fonts.length >= 2 && fonts.every((f) => f.has(PDFName.of("Widths"))));
  const many = { ...TEMPLATE, items: Array.from({ length: 60 }, (_, i) => ({ description: `Line ${i}`, quantity: 1, price: 1 })) };
  assert.ok((await PDFDocument.load(await run("utils.invoice", JSON.stringify(many), { paper: "letter" }))).getPageCount() > 1);
  await rejects(run("utils.invoice", JSON.stringify({ ...TEMPLATE, items: [] })), "BAD_INPUT", /no items/);
  await rejects(run("utils.invoice", JSON.stringify({ ...TEMPLATE, notes: "日本" })), "BAD_INPUT", /"日"/);
  await rejects(run("utils.invoice", "{oops"), "BAD_INPUT");
});

const tone = (rate, secs, ch = 1) => ({
  sampleRate: rate,
  channels: Array.from({ length: ch }, (_, c) => Float32Array.from({ length: rate * secs }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * (c + 1) * i) / rate))),
});

test("WAV: 16-bit round trip, other bit depths, and sample rates from headers", () => {
  const a = tone(8000, 1, 2);
  const back = decodeWav(encodeWav(a));
  assert.equal(back.sampleRate, 8000);
  assert.equal(back.channels.length, 2);
  assert.ok(Math.abs(back.channels[1][123] - a.channels[1][123]) < 1e-4);
  // a 24-bit, 1-sample file: 0x400000 is +0.5
  const w24 = encodeWav({ sampleRate: 8000, channels: [new Float32Array(1)] });
  const v = new DataView(w24.buffer);
  v.setUint16(32, 3, true); v.setUint16(34, 24, true); v.setUint32(40, 3, true);
  const b24 = new Uint8Array([...w24.subarray(0, 44), 0x00, 0x00, 0x40]);
  new DataView(b24.buffer).setUint32(4, 36 + 3, true);
  assert.equal(decodeWav(b24).channels[0][0], 0.5);
  assert.throws(() => decodeWav(new Uint8Array(20)), (e) => e.code === "BAD_INPUT");
  const mp3 = new Uint8Array(64);
  mp3.set([0xff, 0xfb, 0x90, 0x64]);
  assert.equal(guessSampleRate(mp3), 44100);
  assert.equal(guessSampleRate(new Uint8Array(64)), null);
});

test("audio trim: times, fades, mono, normalise, errors", async () => {
  assert.equal(parseTime("1:05.5", 100, "x"), 65.5);
  assert.equal(parseTime("75,25", 100, "x"), 75.25);
  assert.equal(parseTime("-2", 10, "x"), 8);
  assert.equal(parseTime("", 10, "x"), null);
  assert.throws(() => parseTime("abc", 10, "The start"), (e) => e.code === "BAD_PARAM");

  const wav = encodeWav(tone(8000, 4, 2));
  const out = decodeWav(await run("utils.audio-trim", wav, { start: "1", end: "-1", fadeIn: 0.5, fadeOut: 0.5, mono: true, normalize: true }));
  assert.equal(out.channels.length, 1);
  assert.equal(out.channels[0].length, 2 * 8000);
  assert.equal(out.channels[0][0], 0); // faded in
  assert.equal(out.channels[0].at(-1), 0); // faded out
  const peak = out.channels[0].reduce((m, s) => Math.max(m, Math.abs(s)), 0);
  assert.ok(Math.abs(peak - 10 ** (-1 / 20)) < 0.01, `peak ${peak}`);
  await rejects(run("utils.audio-trim", wav, { start: "9" }), "BAD_PARAM", /outside/);
  await rejects(run("utils.audio-trim", wav, { start: "2", end: "1" }), "BAD_PARAM", /after the start/);
  await rejects(run("utils.audio-trim", new Uint8Array([0xff, 0xfb, 0x90, 0x64, 0, 0])), "UNSUPPORTED");
  assert.equal(batchOutputName("song.mp3", "audio", "audio", await run("utils.audio-trim", wav)), "song.wav");
});

test("screen recorder needs a browser", async () => {
  const t = registry.get("utils.screen-record");
  assert.deepEqual(t.manifest.runtimes, ["browser"]);
  await rejects(t.run(null, {}, {}), "UNSUPPORTED");
});
