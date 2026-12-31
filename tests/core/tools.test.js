import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRegistry, tools } from "../../packages/core/index.js";

const reg = createRegistry(tools);
const fixture = (name) => readFile(new URL(`../fixtures/${name}`, import.meta.url));
const run = async (id, input, params) => (await reg.run(id, input, params, { runtime: "node" })).output;
const rejects = (p, code, re) => assert.rejects(p, (e) => e.code === code && (!re || re.test(e.message)));

test("data.json-format: indent, minify, sort, bytes input", async () => {
  const bytes = await fixture("sample.json"); // Uint8Array, as a dropped file would be
  const pretty = await run("data.json-format", bytes);
  assert.match(pretty, /^\{\n  "name": "Offline Toolkit",/);
  assert.ok(!pretty.endsWith("\n"));
  assert.match(await run("data.json-format", bytes, { indent: "4" }), /\n {4}"name"/);
  assert.match(await run("data.json-format", bytes, { indent: "tab" }), /\n\t"name"/);
  assert.equal(await run("data.json-format", '{ "a" : [1, 2] }', { indent: "minify" }), '{"a":[1,2]}');

  const sorted = await run("data.json-format", bytes, { sortKeys: true, indent: "minify" });
  assert.equal(sorted, '{"name":"Offline Toolkit","nested":{"a":1,"b":2},"ok":true,"tags":["pdf","json"]}');
  assert.equal(await run("data.json-format", "﻿[1]", { indent: "minify" }), "[1]"); // BOM
});

test("data.json-format: errors point at the problem", async () => {
  const broken = await fixture("broken.json");
  await assert.rejects(run("data.json-format", broken), (e) => {
    assert.equal(e.code, "BAD_INPUT");
    assert.match(e.message, /line 3, column \d+/);
    assert.equal(e.details.line, 3);
    assert.ok(e.hint);
    return true;
  });
  await rejects(run("data.json-format", "   "), "BAD_INPUT", /no JSON/);
  await rejects(run("data.json-format", "{"), "BAD_INPUT", /Invalid JSON at line 1, column 2/);
  await rejects(run("data.json-format", '{"a": tru}'), "BAD_INPUT", /line 1, column 7/);
  await rejects(run("data.json-format", "[1]\n[2]"), "BAD_INPUT", /line 2, column 1/);
  await rejects(run("data.json-format", "{}", { indent: "3" }), "BAD_PARAM");
});

test("dev.encode: base64 round-trips unicode", async () => {
  const s = "héllo wörld ✓ 🦊";
  const b64 = await run("dev.encode", s);
  assert.equal(b64, Buffer.from(s).toString("base64"));
  assert.equal(await run("dev.encode", b64, { direction: "decode" }), s);
  assert.equal(await run("dev.encode", "aGk", { direction: "decode" }), "hi"); // missing padding

  const url64 = await run("dev.encode", "??>>", { scheme: "base64url" });
  assert.equal(url64, Buffer.from("??>>").toString("base64url"));
  assert.equal(await run("dev.encode", url64, { scheme: "base64url", direction: "decode" }), "??>>");

  await rejects(run("dev.encode", "not base64!", { direction: "decode" }), "BAD_INPUT", /Base64/);
  await rejects(run("dev.encode", "/w==", { direction: "decode" }), "BAD_INPUT", /isn't text/); // byte 0xFF
});

test("dev.encode: url and html", async () => {
  assert.equal(await run("dev.encode", "a b&c=d/é", { scheme: "url" }), "a%20b%26c%3Dd%2F%C3%A9");
  assert.equal(await run("dev.encode", "a+b%20c%C3%A9", { scheme: "url", direction: "decode" }), "a b cé");
  await rejects(run("dev.encode", "%zz", { scheme: "url", direction: "decode" }), "BAD_INPUT");

  assert.equal(await run("dev.encode", `<a href="x">Tom & 'Jo'</a>`, { scheme: "html" }), "&lt;a href=&quot;x&quot;&gt;Tom &amp; &#39;Jo&#39;&lt;/a&gt;");
  assert.equal(await run("dev.encode", "&lt;p&gt; &amp;amp; &#169; &#x1F98A; &copy; &bogus;", { scheme: "html", direction: "decode" }), "<p> &amp; © 🦊 © &bogus;");
  await rejects(run("dev.encode", "x", { scheme: "rot13" }), "BAD_PARAM");
});

test("text.count: counts a sample", async () => {
  const r = await run("text.count", await fixture("sample.txt"));
  assert.equal(r.words, 22); // the em dash is not a word
  assert.equal(r.sentences, 4);
  assert.equal(r.paragraphs, 2);
  assert.equal(r.lines, 4); // trailing newline makes an empty last line
  assert.ok(r.characters > r.charactersNoSpaces);
  assert.equal(r.readingSeconds, Math.round((22 / 238) * 60));
});

test("text.count: edge cases", async () => {
  assert.deepEqual(await run("text.count", ""), {
    characters: 0, charactersNoSpaces: 0, words: 0, sentences: 0, paragraphs: 0, lines: 0, readingSeconds: 0, speakingSeconds: 0,
  });
  const emoji = await run("text.count", "👍🏽 ok");
  assert.equal(emoji.characters, 4); // one grapheme for the skin-tone emoji
  assert.equal((await run("text.count", "don't stop-me now")).words, 3);
  assert.equal((await run("text.count", "No ending punctuation")).sentences, 1);
});

// ── text.transform ──
test("text.transform: case modes", async () => {
  const t = (s, mode) => run("text.transform", s, { mode });
  assert.equal(await t("Hello wörld", "upper"), "HELLO WÖRLD");
  assert.equal(await t("Hello WÖRLD", "lower"), "hello wörld");
  assert.equal(await t("the QUICK fox's tail", "title"), "The Quick Fox's Tail");
  assert.equal(await t("HELLO THERE. how are you? fine!", "sentence"), "Hello there. How are you? Fine!");
  assert.equal(await t("parse HTTPServer response-code", "camel"), "parseHttpServerResponseCode");
  assert.equal(await t("user_id value", "pascal"), "UserIdValue");
  assert.equal(await t("userId fooBar", "snake"), "user_id_foo_bar");
  assert.equal(await t("User Id\nFoo Bar", "kebab"), "user-id\nfoo-bar");
  assert.equal(await t("  Crème Brûlée: it's 100% good!  ", "slug"), "creme-brulee-its-100-good");
});

test("text.transform: line modes", async () => {
  const t = (s, mode) => run("text.transform", s, { mode });
  assert.equal(await t("item 10\nItem 2\nitem 1", "sort"), "item 1\nItem 2\nitem 10");
  assert.equal(await t("a\r\nb\r\na\nc", "unique"), "a\nb\nc");
  assert.equal(await t("1\n2\n3", "reverse"), "3\n2\n1");
  assert.equal(await t("  a  \n\tb", "trim"), "a\nb");
  await rejects(run("text.transform", "x", { mode: "shout" }), "BAD_PARAM");
});

// ── security.hash ──
test("security.hash: known digests, bytes and text agree", async () => {
  const h = (input, p) => run("security.hash", input, p);
  assert.equal(await h("abc", { algorithm: "md5" }), "900150983cd24fb0d6963f7d28e17f72");
  assert.equal(await h("", { algorithm: "md5" }), "d41d8cd98f00b204e9800998ecf8427e");
  assert.equal(await h("abc", { algorithm: "sha1" }), "a9993e364706816aba3e25717850c26c9cd0d89d");
  assert.equal(await h("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(await h("abc", { format: "base64" }), "ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=");
  assert.equal((await h("abc", { algorithm: "sha512" })).length, 128);
  // A file's bytes hash the same as the same text (UTF-8).
  assert.equal(await h(new TextEncoder().encode("héllo"), { algorithm: "md5" }), await h("héllo", { algorithm: "md5" }));
  // MD5 across a 64-byte block boundary and > 1 MB (exercises the progress path).
  const { createHash } = await import("node:crypto");
  for (const n of [55, 56, 64, 1_100_000]) {
    const s = "x".repeat(n);
    assert.equal(await h(s, { algorithm: "md5" }), createHash("md5").update(s).digest("hex"), `length ${n}`);
  }
});

// ── dev.timestamp ──
test("dev.timestamp: seconds, milliseconds and dates", async () => {
  const t = (s, p) => run("dev.timestamp", s, p);
  assert.equal(await t("1700000000"), "2023-11-14T22:13:20.000Z");
  assert.equal(await t("1700000000123"), "2023-11-14T22:13:20.123Z"); // auto → ms
  assert.equal(await t("1700000000", { unit: "ms" }), "1970-01-20T16:13:20.000Z");
  assert.equal(await t("2024-05-01T12:00:00Z", { to: "unix" }), "1714564800");
  assert.equal(await t("2024-05-01T12:00:00.5Z", { to: "unixms" }), "1714564800500");
  assert.equal(await t("0", { to: "http" }), "Thu, 01 Jan 1970 00:00:00 GMT");
  assert.equal(await t("0\n\n86400"), "1970-01-01T00:00:00.000Z\n\n1970-01-02T00:00:00.000Z"); // blank lines kept
  assert.match(await t("now", { to: "unix" }), /^\d{10}$/);
});

test("dev.timestamp: errors name the line", async () => {
  await assert.rejects(run("dev.timestamp", "0\nnot a date"), (e) => e.code === "BAD_INPUT" && /^Line 2:/.test(e.message) && e.details.line === 2);
  await rejects(run("dev.timestamp", "   "), "BAD_INPUT");
});

// ── data.csv-json ──
test("data.csv-json: quotes, CRLF, BOM, types, blanks", async () => {
  const rows = JSON.parse(await run("data.csv-json", await fixture("sample.csv")));
  assert.deepEqual(rows, [
    { name: "Doe, Jane", city: "São Paulo", age: 34, member: true },
    { name: "Lee", city: "Line one\r\nline two", age: "007", member: false }, // 007 stays text
    { name: "", city: "Oslo", age: "", member: "" },
  ]);
  const raw = JSON.parse(await run("data.csv-json", "a,b\n1,true", { types: false }));
  assert.deepEqual(raw, [{ a: "1", b: "true" }]);
});

test("data.csv-json: delimiters, no header, ragged rows, odd headers", async () => {
  const j = async (s, p) => JSON.parse(await run("data.csv-json", s, p));
  assert.deepEqual(await j("a;b\n1;2"), [{ a: 1, b: 2 }]); // auto: semicolon
  assert.deepEqual(await j("a\tb\n1\t2"), [{ a: 1, b: 2 }]); // auto: tab
  assert.deepEqual(await j("a|b\n1|2", { delimiter: "pipe" }), [{ a: 1, b: 2 }]);
  assert.deepEqual(await j('x,"say ""hi"""\n', { header: false }), [["x", 'say "hi"']]);
  assert.deepEqual(await j("a,b\n1\n1,2,3"), [{ a: 1, b: null }, { a: 1, b: 2, column3: 3 }]);
  assert.deepEqual(await j("id,,id\n1,2,3"), [{ id: 1, column2: 2, id_2: 3 }]);
  assert.deepEqual(await j("a,b\n\n1,2\n\n"), [{ a: 1, b: 2 }]); // blank lines skipped
});

test("data.csv-json: unclosed quote names the line", async () => {
  await assert.rejects(run("data.csv-json", 'a,b\n1,2\n3,"oops\n4,5'), (e) => e.code === "BAD_INPUT" && e.details.line === 3);
  await rejects(run("data.csv-json", "\n\n"), "BAD_INPUT");
});

// ── security.generate ──
test("security.generate: passwords follow the rules", async () => {
  const g = (p) => run("security.generate", null, p);
  for (let i = 0; i < 50; i++) {
    const pw = await g({ length: 12 });
    assert.equal(pw.length, 12);
    assert.match(pw, /[A-Z]/);
    assert.match(pw, /[a-z]/);
    assert.match(pw, /[0-9]/);
    assert.match(pw, /[^A-Za-z0-9]/); // every chosen set is used
  }
  assert.match(await g({ length: 40, uppercase: false, symbols: false }), /^[a-z0-9]{40}$/);
  assert.doesNotMatch(await g({ length: 200, avoidAmbiguous: true }), /[Il1O0o|]/);
  const five = (await g({ count: 5 })).split("\n");
  assert.equal(new Set(five).size, 5);
  await rejects(g({ uppercase: false, lowercase: false, digits: false, symbols: false }), "BAD_PARAM");
  await rejects(g({ length: 3 }), "BAD_PARAM"); // below the manifest minimum
});

test("security.generate: pin, token, uuid, strength", async () => {
  const g = (p) => run("security.generate", null, p);
  assert.match(await g({ kind: "pin", length: 6 }), /^\d{6}$/);
  assert.match(await g({ kind: "token", length: 32 }), /^[A-Za-z0-9_-]{32}$/);
  assert.match(await g({ kind: "uuid" }), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const { entropyBits } = await import("../../packages/core/tools/security/generate.js");
  assert.equal(entropyBits({ kind: "password", length: 20, uppercase: true, lowercase: true, digits: true, symbols: true }), 128); // 87 characters
  assert.equal(entropyBits({ kind: "pin", length: 4 }), 13);
  assert.equal(entropyBits({ kind: "password", length: 20 }), 0); // no sets on
});
