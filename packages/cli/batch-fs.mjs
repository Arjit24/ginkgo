// Batch on disk (Node only): run one pipe over a folder or several files and
// write the results. Shared by the kit CLI and the MCP server; the pure part
// (running each file, naming outputs) is core/batch.js.

import { readFile, writeFile, readdir, stat, mkdir, open } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { checkBatchable, runBatch, togetherAt, wantsFile, batchOutputName, fail } from "../core/index.js";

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

export async function readPath(p) {
  try {
    return new Uint8Array(await readFile(p));
  } catch (e) {
    throw fail("NOT_FOUND", `Can't read "${p}": ${e.code === "ENOENT" ? "no such file" : e.code === "EISDIR" ? "it's a folder" : e.message}.`);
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
