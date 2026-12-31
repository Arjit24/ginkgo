// MCP server: the short tool list (find_tools) and results saved to files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tools } from "../packages/core/index.js";

// Before the server loads: keep sessions and saved results out of the home folder.
process.env.OTK_SESSION_DIR = mkdtempSync(join(tmpdir(), "mcp-lite-sessions-"));
process.env.OTK_OUT_DIR = mkdtempSync(join(tmpdir(), "mcp-lite-out-"));
const { toolDefinitions, callTool, findTools, summarize, createServer } = await import("../packages/mcp/server.mjs");

const text = (r) => r.content[0].text;
const FULL = tools.filter((t) => t.manifest.runtimes.includes("node")).length + 7;
const SHORT = ["find_tools", "run_flow", "tool_help", "session_list", "session_open", "session_save", "session_delete"];

function peopleCsv() {
  const dir = mkdtempSync(join(tmpdir(), "mcp-lite-"));
  const rows = Array.from({ length: 2000 }, (_, i) => `p${i},${i}`);
  writeFileSync(join(dir, "people.csv"), `name,age\n${rows.join("\n")}\n`);
  return { dir, path: join(dir, "people.csv") };
}

test("mcp lite: a short tool list by default, every tool with full", () => {
  const short = toolDefinitions();
  assert.deepEqual(short.map((d) => d.name), SHORT);
  assert.ok(JSON.stringify(short).length < 8000);
  const full = toolDefinitions({ full: true }).map((d) => d.name);
  assert.equal(full.length, FULL);
  assert.ok(full.includes("find_tools") && full.includes("data_csv-json"));
});

test("mcp lite: find_tools lists, searches and filters", async () => {
  const all = findTools();
  assert.match(all, /## data/);
  assert.match(all, /data csv-clean · /);
  const csv = findTools({ query: "csv clean" });
  assert.match(csv, /data csv-clean/);
  assert.doesNotMatch(csv, /text diff/);
  const sql = findTools({ category: "sql" });
  assert.match(sql, /sql format/);
  assert.doesNotMatch(sql, /data csv-json/);
  assert.match(findTools({ query: "zzzz" }), /No tool matches/);
  assert.match(text(await callTool("find_tools", { query: "hash" })), /security hash/);
  assert.doesNotMatch(findTools({ query: "yaml" }), / e\.g ·/); // "e.g." doesn't end the sentence
});

test("mcp lite: tools are callable by name in either mode", async () => {
  assert.equal(text(await callTool("text_transform", { text: "Hello World", mode: "slug" })), "hello-world");
});

test("mcp lite: a large result is saved next to the input, with a summary", async () => {
  const { dir, path } = peopleCsv();
  const r = text(await callTool("run_flow", { flow: "data csv-json", path }));
  assert.match(r, /^Saved [\d,]+ bytes to .*people\.out\.json/);
  assert.match(r, /array of 2,000 items, keys: name, age/);
  assert.match(r, /First 5 lines/);
  assert.ok(r.length < 1000, `summary is ${r.length} chars`);
  assert.equal(JSON.parse(readFileSync(join(dir, "people.out.json"), "utf8")).length, 2000);
  // never replaces a file
  assert.match(text(await callTool("run_flow", { flow: "data csv-json", path })), /people\.out-2\.json/);
  assert.ok(existsSync(join(dir, "people.out.json")) && existsSync(join(dir, "people.out-2.json")));
});

test("mcp lite: small results stay inline; inline: true returns large ones whole", async () => {
  assert.deepEqual(JSON.parse(text(await callTool("run_flow", { flow: "data csv-json", text: "a,b\n1,2" }))), [{ a: 1, b: 2 }]);
  const { path } = peopleCsv();
  assert.equal(JSON.parse(text(await callTool("run_flow", { flow: "data csv-json", path, inline: true }))).length, 2000);
});

test("mcp lite: large results from typed input go to OTK_OUT_DIR", async () => {
  assert.match(text(await callTool("run_flow", { flow: "text transform upper", text: "x".repeat(10000) })), /^Saved/);
  const files = readdirSync(process.env.OTK_OUT_DIR).filter((f) => f.startsWith("text-transform-"));
  assert.equal(files.length, 1);
});

test("mcp lite: output_path still decides where the result goes", async () => {
  const out = join(mkdtempSync(join(tmpdir(), "mcp-lite-")), "people.json");
  const { path } = peopleCsv();
  assert.match(text(await callTool("run_flow", { flow: "data csv-json", path, output_path: out })), /^Wrote/);
  assert.ok(existsSync(out));
});

test("mcp lite: summaries of CSV and JSON", () => {
  assert.match(summarize("a,b\n1,2\n3,4\n", "csv"), /2 rows · columns: a,b/);
  assert.match(summarize('{"x":1,"y":2}', "json"), /object, keys: x, y/);
});

test("mcp lite: tools/list follows the server's mode", async () => {
  for (const full of [true, false]) {
    const sent = [];
    const s = createServer((m) => sent.push(m), full ? { full: true } : undefined);
    await s.receive(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }));
    await s.receive(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }));
    assert.equal(sent.pop().result.tools.length, full ? FULL : SHORT.length);
  }
});

test("mcp lite: the old names (run_pipeline, run_workflow) still work, but aren't listed", async () => {
  assert.equal(text(await callTool("run_pipeline", { pipeline: 'echo "Crème brûlée" | text transform slug' })), "creme-brulee");
  assert.equal(text(await callTool("run_flow", { pipeline: "text transform upper", text: "hi" })), "HI");
  assert.equal(text(await callTool("run_workflow", { workflow: "text transform upper", text: "hi" })), "HI");
  assert.ok(!toolDefinitions().some((d) => d.name === "run_workflow"));
  assert.ok(!toolDefinitions().some((d) => d.name === "run_pipeline"));
  assert.ok(!toolDefinitions({ full: true }).some((d) => d.name === "run_pipeline"));
});
