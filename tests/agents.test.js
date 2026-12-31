// The kit CLI (as a real process) and the MCP server (in-process and over stdio).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { createServer, toolDefinitions, callTool, resetSession } from "../packages/mcp/server.mjs";
import { tools } from "../packages/core/index.js";

// Sessions autosave on every MCP call: keep them out of the real home folder.
process.env.OTK_SESSION_DIR = mkdtempSync(join(tmpdir(), "otk-sessions-"));

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const KIT = join(ROOT, "packages/cli/kit.mjs");
const SERVER = join(ROOT, "packages/mcp/server.mjs");
const kit = (args, input) => spawnSync("node", [KIT, ...args], { input, encoding: "utf8", cwd: ROOT });

test("kit: one tool from a file, from stdin, and to -o", () => {
  let r = kit(["data", "csv-json", "tests/fixtures/sample.csv"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout)[0].name, "Doe, Jane");
  r = kit(["text", "transform", "upper"], "hello");
  assert.equal(r.stdout, "HELLO\n");
  const out = join(mkdtempSync(join(tmpdir(), "kit-")), "x.txt");
  r = kit(["text", "transform", "slug", "-o", out], "Hello World");
  assert.equal(r.status, 0);
  assert.equal(readFileSync(out, "utf8"), "hello-world\n");
});

test("kit: pipes, quoted or as | arguments", () => {
  assert.equal(kit(['echo "Crème Brûlée" | text transform slug | security hash md5']).stdout.trim(), "532ca94abdbd3cffb562dd8a31171d1e");
  assert.equal(kit(["echo", "hi", "|", "text", "transform", "upper", "|", "dev", "encode", "base64"]).stdout.trim(), "SEk=");
  assert.equal(kit(["data csv-json | data yaml"], "a,b\n1,x\n").stdout, "- a: 1\n  b: x\n");
});

test("kit: generators, two-file tools, help and listing", () => {
  assert.equal(kit(["security", "generate", "12", "4"]).stdout.trim().split("\n").length, 4);
  assert.match(kit(["text", "diff", "tests/fixtures/sample.txt", "tests/fixtures/sample.txt"]).stdout, /^\n?$/);
  assert.match(kit(["help", "dev", "encode"]).stdout, /--scheme base64\|base64url\|url\|html/);
  assert.match(kit(["data", "chart", "--help"]).stdout, /Chart maker/);
  assert.equal(JSON.parse(kit(["ls", "design", "--json"]).stdout).length, 4);
  assert.match(kit([]).stdout, /Usage:/);
});

test("kit: errors give a hint and the right exit code", () => {
  let r = kit(["text", "transfrom", "upper"], "");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Did you mean: text transform/);
  r = kit(["--json", "data", "json-format"], "{bad");
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(r.stderr).error.code, "BAD_INPUT");
  r = kit(["data", "csv-json", "missing.csv"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /no such file/);
  r = kit(["text", "transform", "upper", "a.txt", "b.txt"]); // two files for a one-file tool → a batch
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Can't read "a.txt": no such file/);
});

test("kit: batch over a folder or several files", () => {
  const dir = mkdtempSync(join(tmpdir(), "kit-batch-"));
  const run = (args) => spawnSync("node", [KIT, ...args], { encoding: "utf8", cwd: dir });
  mkdirSync(join(dir, "m/sub"), { recursive: true });
  writeFileSync(join(dir, "m/a.json"), '{"b":1,"a":2}');
  writeFileSync(join(dir, "m/sub/b.json"), "[1,2]");
  writeFileSync(join(dir, "m/bad.json"), "{bad");
  writeFileSync(join(dir, "m/notes.txt"), "skip me");
  // a folder: default output folder, subfolders kept, other kinds skipped, failures reported
  let r = run(["data json-format --sortKeys | data yaml", "m"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /✗ m[\\/]bad.json: error\[BAD_INPUT\]/); // the OS's own separator
  assert.match(r.stderr, /2 of 3 files done → kit-out\/ \(1 failed, 1 skipped\)/);
  assert.equal(readFileSync(join(dir, "kit-out/a.txt"), "utf8"), "a: 2\nb: 1\n");
  assert.ok(existsSync(join(dir, "kit-out/sub/b.txt")));
  // several files, -o folder, --json report
  r = run(["--json", "text", "transform", "upper", "m/notes.txt", "m/a.json", "-o", "up"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).files.map((f) => f.out.replaceAll("\\", "/")), ["up/notes.txt", "up/a.json"]); // the OS's own separator
  assert.equal(readFileSync(join(dir, "up/notes.txt"), "utf8"), "SKIP ME\n");
  // --in-place overwrites; it refuses to change a file's kind; -o can't be the source folder
  r = run(["data", "json-format", "minify", "m/a.json", "--in-place"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(join(dir, "m/a.json"), "utf8"), '{"b":1,"a":2}\n');
  r = run(["data", "yaml", "m/a.json", "--in-place"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /would turn m\/a.json|would turn a.json/);
  assert.match(run(["data", "json-format", "m", "-o", "m"]).stderr, /is the folder being read/);
  assert.match(run(["text", "diff", "m"]).stderr, /file by file/);
});

test("mcp: every tool gets a schema; manifests' UI keys are dropped", () => {
  const defs = toolDefinitions({ full: true });
  assert.equal(defs.length, tools.filter((t) => t.manifest.runtimes.includes("node")).length + 7);
  for (const d of defs) {
    assert.match(d.name, /^[a-zA-Z0-9_-]{1,64}$/);
    assert.equal(d.inputSchema.type, "object");
  }
  const jwt = defs.find((d) => d.name === "dev_jwt").inputSchema.properties;
  assert.equal(jwt.secret.secret, undefined);
  assert.ok(defs.find((d) => d.name === "text_diff").inputSchema.properties.texts);
  assert.equal(defs.find((d) => d.name === "design_contrast").inputSchema.properties.text, undefined);
});

test("mcp: tool calls, pipelines, help and errors", async () => {
  const text = async (name, args) => (await callTool(name, args)).content[0].text;
  assert.equal(await text("text_transform", { text: "Hello World", mode: "slug" }), "hello-world");
  assert.equal(JSON.parse(await text("data_csv-json", { path: join(ROOT, "tests/fixtures/sample.csv") }))[0].city, "São Paulo");
  assert.equal(await text("run_flow", { flow: "text transform upper | dev encode base64", text: "hi" }), "SEk=");
  assert.match(await text("text_diff", { texts: ["a\nb", "a\nc"] }), /-b\n\+c/);
  assert.match(await text("tool_help", { tool: "dev_encode" }), /^dev encode/);
  const bad = await callTool("data_json-format", { text: "{bad" });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /"code":"BAD_INPUT"/);
  assert.equal((await callTool("text_count", {})).isError, true); // no input
  assert.equal(await callTool("nope", {}), null);
});

test("mcp: output_path writes a file and won't overwrite by default", async () => {
  const out = join(mkdtempSync(join(tmpdir(), "mcp-")), "c.svg");
  const args = { text: "x,y\na,1\nb,2", output_path: out };
  assert.match((await callTool("data_chart", args)).content[0].text, /^Wrote/);
  assert.match(readFileSync(out, "utf8"), /^<svg/);
  assert.equal((await callTool("data_chart", args)).isError, true);
  assert.equal((await callTool("data_chart", { ...args, overwrite: true })).isError, undefined);
});

test("mcp: run_flow over a folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-batch-"));
  mkdirSync(join(dir, "m/sub"), { recursive: true });
  writeFileSync(join(dir, "m/a.csv"), "x,y\n1,2\n");
  writeFileSync(join(dir, "m/sub/b.csv"), "x\n3\n");
  writeFileSync(join(dir, "m/bad.csv"), 'x\n"open\n');
  writeFileSync(join(dir, "m/readme.txt"), "skip");
  const call = (args) => callTool("run_flow", { flow: "data csv-json", ...args });
  const text = (r) => r.content[0].text;
  let r = await call({ input_dir: join(dir, "m"), output_dir: join(dir, "out") });
  assert.equal(r.isError, undefined, text(r));
  assert.match(text(r), /^2 of 3 files done → .*out \(1 failed, 1 skipped/);
  assert.match(text(r), /✗ .*bad.csv: error\[BAD_INPUT\]/);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "out/sub/b.json"), "utf8")), [{ x: 3 }]);
  // existing results are kept unless overwrite is true
  r = await call({ input_dir: join(dir, "m"), output_dir: join(dir, "out") });
  assert.match(text(r), /would replace existing files/);
  assert.equal(r.isError, true);
  r = await call({ input_dir: join(dir, "m"), output_dir: join(dir, "out"), overwrite: true });
  assert.equal(r.isError, undefined, text(r));
  // a batch needs somewhere to write; in_place refuses to change a file's type
  assert.match(text(await call({ input_dir: join(dir, "m") })), /needs an output folder/);
  assert.match(text(await call({ input_dir: join(dir, "m"), in_place: true })), /in place would turn/);
  r = await callTool("run_flow", { flow: "text transform upper", paths: [join(dir, "m/readme.txt")], in_place: true });
  assert.equal(readFileSync(join(dir, "m/readme.txt"), "utf8"), "SKIP\n");
  assert.equal((await call({ paths: [join(dir, "m/bad.csv")], output_dir: join(dir, "o2") })).isError, true);
});

test("mcp: JSON-RPC lifecycle in-process", async () => {
  const sent = [];
  const s = createServer((m) => sent.push(m));
  await s.receive(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "text_count", arguments: { text: "a" } } }));
  assert.equal(sent.pop().error.code, -32002); // before initialize
  await s.receive(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } }));
  assert.equal(sent.pop().result.protocolVersion, "2025-06-18");
  await s.receive("not json");
  assert.equal(sent.pop().error.code, -32700);
  await s.receive(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
  assert.equal(sent.length, 0);
  await s.receive(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "nope" }));
  assert.equal(sent.pop().error.code, -32601);
});

test("mcp: real stdio handshake", async () => {
  const proc = spawn("node", [SERVER], { stdio: ["pipe", "pipe", "ignore"] });
  const rl = createInterface({ input: proc.stdout });
  const replies = new Map();
  rl.on("line", (l) => {
    const m = JSON.parse(l);
    replies.get(m.id)?.(m);
  });
  const call = (id, method, params) => new Promise((res) => {
    replies.set(id, res);
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  try {
  const init = await call(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  assert.equal(init.result.protocolVersion, "2025-03-26");
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  assert.equal((await call(2, "tools/list", {})).result.tools.length, 7); // the short list by default
  const r = await call(3, "tools/call", { name: "run_flow", arguments: { flow: 'echo "Crème Brûlée" | text transform slug | security hash md5' } });
  assert.equal(r.result.content[0].text, "532ca94abdbd3cffb562dd8a31171d1e");
  } finally {
    proc.stdin.end();
    await new Promise((res) => (proc.exitCode !== null ? res() : proc.on("exit", res)));
  }
});

test("mcp: sessions autosave, save with a note, list, reopen, delete", async () => {
  resetSession();
  const text = (r) => r.content[0].text;
  await callTool("text_transform", { text: "Hello World", mode: "slug" });
  await callTool("run_flow", { flow: "text transform upper", path: "tests/fixtures/sample.txt" });
  await callTool("data_csv-json", { path: "/no/such.csv" });
  assert.match(text(await callTool("session_open", { name: "last" })), /text\.transform: params \{"mode":"slug"\} · inputs: input \(11 chars\)/);
  assert.equal((await callTool("session_save", {})).isError, true); // needs a name first
  assert.match(text(await callTool("session_save", { name: "Report prep", note: "Next: chart it" })), /report-prep\.otk-session\.json$/);
  assert.match(text(await callTool("session_list", {})), /Report prep .*“Next: chart it”/);
  resetSession();
  const opened = text(await callTool("session_open", { name: "report prep" }));
  assert.match(opened, /^Session: Report prep\nUpdated: .*\nNote: Next: chart it\nCurrent: CSV to JSON/);
  assert.match(opened, /Flow: text transform upper · files: (\/|[A-Z]:\\).*sample\.txt/); // an absolute path, on any OS
  assert.match(opened, /data\.csv-json failed: Can't read/);
  // Later calls land in the opened session's own file.
  await callTool("text_count", { text: "one two" });
  const file = join(process.env.OTK_SESSION_DIR, "report-prep.otk-session.json");
  assert.ok(JSON.parse(readFileSync(file, "utf8")).tools["text.count"]);
  assert.match(text(await callTool("session_delete", { name: "Report prep" })), /Deleted/);
  assert.equal((await callTool("session_open", { name: "report prep" })).isError, true);
  const created = await callTool("session_open", { new: true, name: "Fresh" });
  assert.match(text(created), /new session "Fresh"/);
});

test("kit: --session records runs; kit session ls / show / rm", () => {
  assert.equal(kit(["--session", "cli work", "text", "transform", "upper", "tests/fixtures/sample.txt"]).status, 0);
  assert.equal(kit(["text", "transform", "slug", "--session=cli work"], "Hi There").stdout, "hi-there\n");
  assert.match(kit(["session", "ls"]).stdout, /cli work .* flow/);
  const s = JSON.parse(kit(["session", "show", "cli work", "--json"]).stdout);
  assert.equal(s.pipe.line, "text transform slug");
  assert.deepEqual(s.log.map((e) => e.line), ["text transform upper", "text transform slug"]);
  assert.ok(s.log[0].files[0].replaceAll("\\", "/").endsWith("tests/fixtures/sample.txt"));
  assert.match(kit(["session", "rm", "cli work"]).stdout, /Deleted/);
  assert.equal(kit(["session", "show", "cli work"]).status, 2);
});
