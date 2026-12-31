// Batch on disk (Node only): run one pipe over a folder or several files and
// write the results. Shared by the kit CLI and the MCP server; the pure part
// (running each file, naming outputs) is core/batch.js.

import { createReadStream } from "node:fs";
import { readFile, writeFile, readdir, stat, mkdir, open, rm, rmdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { checkBatchable, runBatch, togetherAt, wantsFile, batchOutputName, fail, toToolError } from "../core/index.js";
import { pieceNames } from "../core/tools/data/csv-pieces.js";

const SKIP_DIRS = new Set(["node_modules"]);

/** Relative paths of the files under dir, sorted; skips hidden entries and node_modules. */
async function walk(dir, prefix = "") {
  const out = [];
  const entries = (await readdir(join(dir, prefix), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue;
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await walk(dir, rel)));
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

async function readHead(path) {
  const fh = await open(path, "r");
  try {
    const { buffer, bytesRead } = await fh.read(Buffer.alloc(16), 0, 16, 0);
    return new Uint8Array(buffer.subarray(0, bytesRead));
  } finally {
    await fh.close();
  }
}

const cantRead = (p, e) => fail("NOT_FOUND", `Can't read "${p}": ${e.code === "ENOENT" ? "no such file" : e.code === "EISDIR" ? "it's a folder" : e.message}.`);

export async function readPath(p) {
  try {
    return new Uint8Array(await readFile(p));
  } catch (e) {
    throw cantRead(p, e);
  }
}

/** A tool's output as file bytes; text ends with a newline. */
export function toBytes(output) {
  if (output instanceof Uint8Array) return output;
  const text = typeof output === "string" ? output : JSON.stringify(output, null, 2);
  return Buffer.from(text.endsWith("\n") || text === "" ? text : text + "\n");
}

export const isDir = async (p) => (await stat(p).catch(() => null))?.isDirectory() ?? false;

/** Files to run on: [{ name (output path, relative), path }], the folders read, and how many files a folder had that the pipe can't read. */
async function collect(plan, paths) {
  if (!paths.length) throw fail("BAD_INPUT", "A batch needs files or a folder.", "Example: kit sql format models/ -o fixed/");
  const items = [];
  const dirs = [];
  let skipped = 0;
  for (const p of paths) {
    const st = await stat(p).catch(() => null);
    if (!st) throw fail("NOT_FOUND", `Can't read "${p}": no such file or folder.`);
    if (!st.isDirectory()) {
      items.push({ name: basename(p), path: p });
      continue;
    }
    dirs.push(resolve(p));
    const under = paths.length > 1 ? basename(resolve(p)) + "/" : "";
    for (const rel of await walk(p)) {
      const path = join(p, rel);
      if (wantsFile(plan, { name: rel, head: await readHead(path) })) items.push({ name: under + rel, path });
      else skipped++;
    }
  }
  return { items, dirs, skipped };
}

/**
 * Run a plan that puts files together (togetherAt) on every file in `paths` (files and
 * folders). Nothing is written. Returns { output, name (e.g. "combined.pdf"), from, skipped }.
 */
export async function combineFiles(registry, plan, { paths, signal } = {}) {
  checkBatchable(plan);
  const { items, skipped } = await collect(plan, paths);
  if (!items.length) throw nothingToRead(plan, skipped);
  const input = await Promise.all(items.map((it) => readPath(it.path)));
  const { results: [r] } = await runBatch(registry, plan, items.map((it, i) => ({ name: it.name, input: input[i] })), { runtime: "node", signal });
  if (!r.ok) throw r.error;
  return { output: r.output, name: r.outName, from: items.length, skipped };
}

const nothingToRead = (plan, skipped) =>
  fail("BAD_INPUT", `No files ${plan.steps[0].id} can read${skipped ? ` (skipped ${skipped})` : ""}.`, `It takes ${plan.inputType} files.`);

/**
 * Run a plan on each file in `paths` (files and folders) and write the results to
 * outDir (keeping subfolders) or, with inPlace, over the files themselves.
 * Every check that can refuse the job runs before any file is read or written.
 * overwrite: false refuses when a result would replace a file in outDir (in place always overwrites).
 * Returns { ok, failed, skipped, files: [{ file, out } | { file, error }] }; error is a ToolError.
 */
export async function batchFiles(registry, plan, { paths, outDir = null, inPlace = false, overwrite = true, signal, onFile } = {}) {
  checkBatchable(plan);
  if (togetherAt(plan) >= 0) throw fail("BAD_PARAM", `${plan.steps[togetherAt(plan)].id} puts all the files into one, so there's one result to write, not one per file.`);
  if (inPlace && outDir) throw fail("BAD_PARAM", "Write to an output folder or in place, not both.");
  if (!inPlace && !outDir) throw fail("BAD_PARAM", "A batch needs an output folder, or in place to overwrite the files.");
  const { items, dirs, skipped } = await collect(plan, paths);
  if (!items.length) throw nothingToRead(plan, skipped);
  if (outDir && dirs.includes(resolve(outDir))) {
    throw fail("BAD_PARAM", `The output folder "${outDir}" is the folder being read.`, "Choose another output folder, or overwrite the files in place.");
  }
  const inType = plan.steps[0].manifest.input.type;
  const targets = items.map((it) => {
    const outName = batchOutputName(it.name, plan.outputType, inType);
    if (inPlace && outName !== it.name) {
      throw fail("BAD_PARAM", `Writing in place would turn ${it.path} into ${basename(outName)}; nothing was written.`, "Write to an output folder instead.");
    }
    return inPlace ? it.path : join(outDir, outName);
  });
  if (!overwrite && !inPlace) {
    const taken = [];
    for (const t of targets) if (await stat(t).then(() => true, () => false)) taken.push(t);
    if (taken.length) {
      throw fail("BAD_PARAM", `${taken.length} result${taken.length === 1 ? "" : "s"} would replace existing files, e.g. ${taken[0]}.`, "Pass overwrite: true, or choose an empty output folder.");
    }
  }

  const input = await Promise.all(items.map((it) => readPath(it.path)));
  const res = await runBatch(registry, plan, items.map((it, i) => ({ name: it.name, input: input[i] })), { runtime: "node", signal, onFile });
  const files = [];
  for (const [i, r] of res.results.entries()) {
    if (r.ok) {
      await mkdir(dirname(targets[i]), { recursive: true });
      await writeFile(targets[i], toBytes(r.output));
      files.push({ file: items[i].path, out: targets[i] });
    } else files.push({ file: items[i].path, error: r.error });
  }
  return { ok: res.ok, failed: res.failed, skipped, files };
}

// ── one file into many, bit by bit ──

/** Does this plan cut files into pieces without reading them whole? One step, whose tool has stream(). */
export const cutsFiles = (registry, plan) => plan.steps.length === 1 && !plan.source && !!registry.get(plan.steps[0].id).stream;

/** A file on disk as a source (core registry.stream): read as it's needed, 1 MB at a time. */
async function fileSource(path) {
  const { size } = await stat(path).catch((e) => { throw cantRead(path, e); });
  return {
    name: basename(path),
    size,
    async *chunks() {
      try {
        yield* createReadStream(path, { highWaterMark: 1 << 20 });
      } catch (e) {
        throw cantRead(path, e);
      }
    },
  };
}

/** New files in a folder, as a sink. It never replaces a file, and undo() removes only what it wrote. */
function folderSink(dir) {
  const made = [];
  let current = null;
  let newDir = false;
  return {
    async file(name) {
      if (!made.length) newDir = !!(await mkdir(dir, { recursive: true }));
      const path = join(dir, name);
      const fh = (current = await open(path, "wx"));
      made.push(path);
      return { write: (bytes) => fh.writeFile(bytes), close: () => ((current = null), fh.close()) };
    },
    async undo() {
      await current?.close().catch(() => {});
      for (const path of made) await rm(path, { force: true });
      if (newDir) await rmdir(dir).catch(() => {}); // not if something else is in it by now
    },
  };
}

/** Refuse a folder where the pieces of `file` would be mixed up with other files: a flow over it would count rows twice. */
async function checkFolder(dir, file) {
  const st = await stat(dir).catch(() => null);
  if (!st) return;
  if (!st.isDirectory()) throw fail("BAD_PARAM", `"${dir}" is a file, and the pieces need a folder.`);
  if (resolve(dir) === resolve(dirname(file))) {
    throw fail("BAD_PARAM", `The output folder "${dir}" is where ${basename(file)} is, so the next flow over it would read every row twice.`, "Choose another folder, e.g. -o pieces/");
  }
  const [stem, ext] = pieceNames(file);
  const old = (await readdir(dir)).find((n) => n.startsWith(`${stem}-`) && /^\d+$/.test(n.slice(stem.length + 1, -ext.length - 1)) && n.endsWith(`.${ext}`));
  if (old) {
    throw fail("BAD_PARAM", `"${dir}" already has ${old}, which looks like a piece of ${basename(file)}. Nothing was written.`, "Choose another folder, or delete the old pieces first. Next to new ones, their rows would be counted twice.");
  }
}

/**
 * Cut each file in `paths` (files and folders) into pieces in outDir, keeping subfolders,
 * or cut `stdin`. The files are read and written bit by bit, so they can be of any size.
 * onProgress(fraction, note) is for the file being cut. One file that fails throws; with
 * several, the others still run.
 * Returns { ok, failed, skipped, files: [{ file, out (folder), rows, pieces: [{ name, rows, bytes }] } | { file, error }] }.
 */
export async function cutFiles(registry, plan, { paths, stdin, outDir, signal, onProgress = () => {} }) {
  const [{ id, params }] = plan.steps;
  const { items, dirs, skipped } = stdin ? { items: [{ name: "piece.csv" }], dirs: [], skipped: 0 } : await collect(plan, paths);
  if (!items.length) throw nothingToRead(plan, skipped);
  if (dirs.includes(resolve(outDir))) throw fail("BAD_PARAM", `The output folder "${outDir}" is the folder being read.`, "Choose another output folder.");
  const taken = new Set();
  for (const it of items) {
    it.dir = join(outDir, dirname(it.name));
    const key = join(it.dir, pieceNames(it.name).join("."));
    if (taken.has(key)) throw fail("BAD_PARAM", `Two of the files are called ${basename(it.name)}, so their pieces would have the same names.`, "Cut them one at a time, into different folders.");
    taken.add(key);
    await checkFolder(it.dir, it.path ?? it.name);
  }
  const files = [];
  for (const [i, it] of items.entries()) {
    try {
      const source = stdin ? { name: it.name, once: true, chunks: () => stdin } : await fileSource(it.path);
      const { output } = await registry.stream(id, source, folderSink(it.dir), params, {
        runtime: "node", signal,
        onProgress: (f, note) => onProgress(f, items.length > 1 ? `${i + 1}/${items.length} ${it.name}: ${note}` : note),
      });
      files.push({ file: it.path ?? "-", out: it.dir, rows: output.rows, pieces: output.files });
    } catch (e) {
      const error = toToolError(e);
      if (items.length === 1 || error.code === "CANCELLED") throw error;
      files.push({ file: it.path, error });
    }
  }
  const failed = files.filter((f) => f.error).length;
  return { ok: files.length - failed, failed, skipped, files };
}

/** "10,000,000 rows → 10 files (sales-01.csv to sales-10.csv)" */
export function cutSummary({ rows, pieces }) {
  const n = pieces.length;
  const count = (k, what) => `${k.toLocaleString("en")} ${what}${k === 1 ? "" : "s"}`;
  return `${count(rows, "row")} → ${count(n, "file")} (${n === 1 ? pieces[0].name : `${pieces[0].name} to ${pieces.at(-1).name}`})`;
}
