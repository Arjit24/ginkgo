// data csv-pieces on real files: kit, the MCP server, and memory use.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

process.env.OTK_SESSION_DIR = mkdtempSync(join(tmpdir(), "pieces-sessions-"));
process.env.OTK_OUT_DIR = mkdtempSync(join(tmpdir(), "pieces-out-"));
const { callTool, toolDefinitions } = await import("../packages/mcp/server.mjs");

const KIT = fileURLToPath(new URL("../packages/cli/kit.mjs", import.meta.url));
const temp = () => mkdtempSync(join(tmpdir(), "pieces-"));
const kit = (args, { input, cwd } = {}) => spawnSync(process.execPath, [KIT, ...args], { input, cwd, encoding: "utf8" });
const read = (...p) => readFileSync(join(...p), "utf8");

test("kit: the pieces go to a folder the next flow can use", () => {
  const cwd = temp();
  writeFileSync(join(cwd, "sales.csv"), 'client,amount\na,1\nb,2\na,"3"\nb,4\na,5\n');
  const r = kit(["data", "csv-pieces", "sales.csv", "--rows", "2", "-o", "pieces/"], { cwd });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /5 rows → 3 files \(sales-01\.csv to sales-03\.csv\) in pieces\//);
  assert.deepEqual(readdirSync(join(cwd, "pieces")), ["sales-01.csv", "sales-02.csv", "sales-03.csv"]);
  assert.equal(read(cwd, "pieces", "sales-02.csv"), 'client,amount\na,"3"\nb,4\n');
  const flow = 'data sql --query "SELECT client, SUM(amount) AS part FROM data GROUP BY client" | data csv-merge | data sql --query "SELECT client, SUM(part) AS total FROM data GROUP BY client ORDER BY client"';
  assert.equal(kit([flow, "pieces/"], { cwd }).stdout.trim(), "client,total\na,9\nb,6");
});

test("kit: old pieces, the file's own folder and a file are refused, and nothing is replaced", () => {
  const cwd = temp();
  writeFileSync(join(cwd, "sales.csv"), "n\n1\n2\n");
  mkdirSync(join(cwd, "old"));
  writeFileSync(join(cwd, "old", "sales-7.csv"), "mine");
  for (const [out, why] of [["old", /already has sales-7\.csv/], [".", /read every row twice/], ["sales.csv", /is a file/]]) {
    const r = kit(["data", "csv-pieces", "sales.csv", "-o", out], { cwd });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, why);
  }
  assert.deepEqual(readdirSync(join(cwd, "old")), ["sales-7.csv"]);
  assert.equal(read(cwd, "old", "sales-7.csv"), "mine");
  assert.equal(kit(["data", "csv-pieces", "sales.csv", "--in-place"], { cwd }).status, 2);
});

test("kit: a broken file leaves nothing behind; the others in the folder are still cut", () => {
  const cwd = temp();
  mkdirSync(join(cwd, "in", "a"), { recursive: true });
  writeFileSync(join(cwd, "in", "bad.csv"), 'n\n1\n"2\n');
  writeFileSync(join(cwd, "in", "a", "good.csv"), "n\n1\n2\n");
  const one = kit(["data", "csv-pieces", "in/bad.csv", "-o", "out"], { cwd });
  assert.equal(one.status, 1);
  assert.match(one.stderr, /line 3 is never closed/);
  assert.ok(!existsSync(join(cwd, "out")));
  const piped = kit(["data", "csv-pieces", "--rows", "1", "-o", "out"], { cwd, input: 'n\n1\n"2\n' }); // written as it's read
  assert.equal(piped.status, 1);
  assert.ok(!existsSync(join(cwd, "out")));
  const all = kit(["--json", "data", "csv-pieces", "in", "-o", "out", "--rows", "1"], { cwd });
  assert.equal(all.status, 1);
  const report = JSON.parse(all.stdout);
  assert.deepEqual([report.ok, report.failed], [1, 1]);
  assert.deepEqual(report.files.find((f) => f.rows).pieces.map((p) => p.rows), [1, 1]);
  assert.deepEqual(readdirSync(join(cwd, "out", "a")), ["good-01.csv", "good-02.csv"]);
});

test("kit: from stdin, and as a zip when asked", () => {
  const cwd = temp();
  assert.equal(kit(["data", "csv-pieces", "--rows", "1", "-o", "p"], { cwd, input: "n\n1\n2\n" }).status, 0);
  assert.deepEqual(readdirSync(join(cwd, "p")), ["piece-0001.csv", "piece-0002.csv"]);
  writeFileSync(join(cwd, "a.csv"), "n\n1\n");
  assert.equal(kit(["data", "csv-pieces", "a.csv", "-o", "a.zip"], { cwd }).status, 0);
  assert.equal(read(cwd, "a.zip").slice(0, 2), "PK");
});

test("mcp: the agent gets the folder and the counts, never the rows", async () => {
  const dir = temp();
  const path = join(dir, "sales.csv");
  writeFileSync(path, "client,amount\nsecret-1,1\nsecret-2,2\nsecret-3,3\n");
  const text = (r) => r.content[0].text;
  const first = text(await callTool("run_flow", { flow: "data csv-pieces --rows 2", path }));
  assert.match(first, /3 rows → 2 files \(sales-01\.csv to sales-02\.csv\), 2 rows in each and 1 in the last, in .*sales-pieces\n/);
  assert.match(first, /input_dir: .*sales-pieces/);
  assert.doesNotMatch(first, /secret|amount/);
  // By its own name, again: a new folder, nothing replaced.
  assert.match(text(await callTool("data_csv-pieces", { path, rows: 1 })), /3 rows → 3 files .* in .*sales-pieces-2\n/);
  const out = join(dir, "mine");
  assert.match(text(await callTool("data_csv-pieces", { path, output_dir: out })), /1 file \(sales-01\.csv\), in .*mine/);
  const again = await callTool("run_flow", { flow: "data csv-pieces", path, output_dir: out, overwrite: true });
  assert.ok(again.isError);
  assert.match(text(again), /already has sales-01\.csv/);
  assert.match(text(await callTool("run_flow", { flow: "data csv-pieces", path, output_path: join(dir, "x.csv") })), /writes to a folder/);
  assert.match(text(await callTool("run_flow", { flow: "data csv-pieces", input_dir: dir })), /need an output_dir/);
  assert.match(text(await callTool("run_flow", { flow: "data csv-pieces" })), /needs input/);
  const def = toolDefinitions({ full: true }).find((d) => d.name === "data_csv-pieces");
  assert.ok(def.inputSchema.properties.output_dir && !def.inputSchema.properties.output_path);
});

test("memory: a 100 MB file is cut with 40 MB of heap, and the rows all arrive", { timeout: 60_000 }, () => {
  const cwd = temp();
  const file = join(cwd, "big.csv");
  const fd = openSync(file, "w");
  writeSync(fd, "id,client,note\n");
  const ROWS = 3_000_000;
  for (let i = 0; i < ROWS; ) {
    let s = "";
    for (const end = i + 50_000; i < end; i++) s += `${i},client-${i % 1000},${i % 7 ? "a plain note é" : '"two\nlines"'}\n`;
    writeSync(fd, s);
  }
  closeSync(fd);
  try {
    // Read whole, the file alone is over twice this heap, and as text it couldn't be held.
    const probe = join(cwd, "probe.mjs");
    writeFileSync(probe, `import { main } from ${JSON.stringify(new URL("../packages/cli/kit.mjs", import.meta.url).href)};\nawait main(["data", "csv-pieces", "big.csv", "-o", "pieces"]);\nconsole.log(process.resourceUsage().maxRSS);`);
    const r = spawnSync(process.execPath, ["--max-old-space-size=40", probe], { cwd, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /3,000,000 rows → 3 files/);
    const peak = Number(r.stdout) / 1024;
    assert.ok(peak < 200, `peak memory was ${Math.round(peak)} MB`);
    const names = readdirSync(join(cwd, "pieces"));
    const pieces = names.map((n) => readFileSync(join(cwd, "pieces", n)));
    const top = "id,client,note\n".length;
    const joined = Buffer.concat([pieces[0], ...pieces.slice(1).map((p) => p.subarray(top))]);
    assert.ok(joined.equals(readFileSync(file)), "put together, the pieces are the original file");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
