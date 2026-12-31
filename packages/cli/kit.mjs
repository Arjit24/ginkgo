#!/usr/bin/env node
// kit — Ginkgo on the command line. Same core and flow (pipe) engine as the web app.
//
//   kit data csv-json people.csv
//   cat people.csv | kit data csv-json | kit data yaml
//   kit 'echo "Hi there" | text transform slug | security hash md5'
//   kit text transform upper notes.txt -o NOTES.txt
//   kit 'sql format | sql case --keywords upper' models/ -o fixed/   batch: every .sql file, into fixed/
//   kit sql format models/*.sql --in-place                            batch: overwrite the files
//   kit 'images strip | pdf from-images' receipts/ -o receipts.pdf    all the files into one
//   kit data csv-pieces big.csv -o pieces/                            one big file into many, of any size
//   kit help dev encode        kit ls        kit ls --json
//   kit --session q3 data csv-clean people.csv    record the run in the saved session "q3"
//   kit session ls             kit session show q3        kit session rm q3
//
// Exit codes: 0 ok · 1 the tool failed (bad input, too large…) · 2 usage (unknown tool,
// bad option, pipe syntax or types) · 130 cancelled (Ctrl+C). A batch exits 1 if any file failed.

import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, relative } from "node:path";
import { batchFiles, combineFiles, cutFiles, cutsFiles, cutSummary, isDir, readPath, toBytes } from "./batch-fs.mjs";
import { readSession, writeSession, deleteSession, listSessions, listText } from "./session-fs.mjs";
import {
  createRegistry, tools, planPipe, runPipe, togetherAt, findTool, hasPipe, parsePipe, tokenize,
  formatError, toToolError, fail, VERSION, manPage, toolIndex, PIPE_GUIDE, commandName, CATEGORIES,
  pipeToLine, newSession, recordPipe, summarizeSession, serializeSession,
} from "../core/index.js";

const registry = createRegistry(tools);
const USAGE_CODES = new Set(["BAD_PARAM", "PIPE_SYNTAX", "PIPE_TYPE", "NOT_FOUND"]);

const usage = () =>
  [
    `kit ${VERSION} — privacy-first tools. Everything runs on this machine; nothing is uploaded.`,
    "",
    "Usage:",
    "  kit <category> <tool> [files…] [options]     run one tool",
    "  kit '<tool> | <tool> | …' [files…]           run a flow (quote it)",
    "  cat file | kit <tool>                        read input from stdin",
    "  kit '<flow>' <folder|files…> [-o <dir>]      batch: run on each file, write to a folder (default kit-out/)",
    "  kit '<flow>' <folder|files…> --in-place      batch: overwrite each file with its result",
    "  kit '<flow>' <folder|files…> -o <file>       with a step that puts files together: one result from them all",
    "  kit data csv-pieces <file> [-o <dir>]        cut a CSV of any size into smaller files (default kit-out/)",
    "  kit help <tool>    kit ls [category] [--json]    kit version",
    "  kit session ls | show <name|file> [--json] | rm <name>     saved sessions (shared with MCP and the web app)",
    "",
    "Global options: --json (errors as JSON; must come first)   -o, --out <file|folder>   --in-place",
    "                --session <name|file> (record this run in a saved session)   -h, --help",
    "",
    PIPE_GUIDE,
    "",
    toolIndex(registry),
  ].join("\n");

/** Pull kit's own flags out of argv; the rest belongs to the tools. */
export function splitArgs(argv) {
  const opts = { json: false, out: null, help: false, inPlace: false, session: null };
  const rest = [];
  let leading = true;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-o" || a === "--out") {
      if (argv[i + 1] === undefined) throw fail("BAD_PARAM", `${a} needs a file name.`);
      opts.out = argv[++i];
    } else if (a.startsWith("--out=")) opts.out = a.slice(6);
    else if (a === "--session") {
      if (argv[i + 1] === undefined) throw fail("BAD_PARAM", "--session needs a session name.");
      opts.session = argv[++i];
    } else if (a.startsWith("--session=")) opts.session = a.slice(10);
    else if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "--in-place") opts.inPlace = true;
    else if (leading && a === "--json") opts.json = true;
    else {
      leading = false;
      rest.push(a);
    }
  }
  return { opts, rest };
}

/** argv words → a parsed pipe: one quoted line, or words split on "|" arguments. */
export function parseArgs(rest) {
  // A quoted first word is a pipe line, with or without "|": kit 'a | b' files…, kit 'images rotate 90' folder
  if (hasPipe(rest[0] ?? "") || /\s/.test((rest[0] ?? "").trim())) {
    // the words after the quoted line are the first step's files
    const parsed = parsePipe(rest[0]);
    parsed.steps[0].words.push(...rest.slice(1));
    return parsed;
  }
  const groups = [[]];
  for (const a of rest) {
    if (a === "|") groups.push([]);
    else groups.at(-1).push(a);
  }
  if (groups.some((g) => !g.length)) throw fail("PIPE_SYNTAX", "There's an empty step in the flow.", "Each | needs a tool on both sides.");
  let source = null;
  if (groups[0][0]?.toLowerCase() === "echo") {
    source = { kind: "echo", text: groups.shift().slice(1).join(" ") };
    if (!groups.length) throw fail("PIPE_SYNTAX", "Nothing to send the text to.");
  }
  return { source, steps: groups.map((words, i) => ({ n: i + 1, words })) };
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return new Uint8Array(Buffer.concat(chunks));
}

/** The first step's input: files named on the command line, else stdin. */
async function gatherInput(plan) {
  const first = plan.steps[0];
  if (plan.source || first.manifest.input === null) {
    if (first.args.length) throw fail("PIPE_SYNTAX", `${first.id} doesn't take files: "${first.args.join(" ")}".`);
    return undefined;
  }
  const multi = first.manifest.input.multiple;
  if (first.args.length > 1 && !multi) {
    throw fail("PIPE_SYNTAX", `${first.id} takes one file, but got ${first.args.length}: ${first.args.join(", ")}.`, "Options look like --name value.");
  }
  if (first.args.length) {
    const files = await Promise.all(first.args.map(readPath));
    return multi ? files : files[0];
  }
  if (!process.stdin.isTTY) {
    const data = await readStdin();
    if (multi && (first.manifest.input.min ?? 2) <= 1) return [data];
    if (multi) throw fail("BAD_INPUT", `${first.id} needs ${first.manifest.input.min ?? 2} files.`, `Name them: kit ${commandName(first.id)} a.txt b.txt`);
    return data;
  }
  throw fail("BAD_INPUT", `${first.id} needs input.`, `Give a file (kit ${commandName(first.id)} file.txt) or pipe data in (cat file | kit ${commandName(first.id)}).`);
}

// ── batch: one pipe over a folder or several files ──

/** Is this a batch run? A folder among the files, several files for a one-file tool, or --in-place. */
async function isBatch(plan, opts) {
  const first = plan.steps[0];
  if (opts.inPlace) return true;
  if (plan.source || first.manifest.input === null || !first.args.length) return false;
  if (first.args.length > 1 && !first.manifest.input.multiple) return true;
  for (const a of first.args) if (await isDir(a)) return true;
  return false;
}

/** One job on several files with one result: a step puts them together, and there's a folder or more files than the first step takes at once. */
async function isCombine(plan, opts) {
  const at = togetherAt(plan);
  if (at < 0 || plan.source || plan.steps[0].manifest.input === null) return false;
  if (opts.inPlace) throw fail("BAD_PARAM", `${plan.steps[at].id} puts all the files into one, so it can't write in place.`, "Use -o <file>.");
  const { args } = plan.steps[0];
  if (at > 0 && args.length > 1) return true;
  for (const a of args) if (await isDir(a)) return true;
  return false;
}

async function batch(plan, opts, io, signal) {
  const outDir = opts.inPlace ? null : opts.out ?? "kit-out";
  if (opts.inPlace && opts.out) throw fail("BAD_PARAM", "Use -o <folder> or --in-place, not both.");
  const progress = io.stderr.isTTY && !opts.json;
  const res = await batchFiles(registry, plan, {
    paths: plan.steps[0].args,
    outDir,
    inPlace: opts.inPlace,
    signal,
    onFile: (r, i, n) => progress && io.stderr.write(`\r${i + 1}/${n} ${r.name}`.slice(0, 120).padEnd(60) + (i + 1 === n ? "\r" + " ".repeat(60) + "\r" : "")),
  });
  const total = res.ok + res.failed;
  if (opts.json) {
    const files = res.files.map((f) => (f.error ? { file: f.file, error: f.error.toJSON() } : f));
    io.stdout.write(JSON.stringify({ ok: res.ok, failed: res.failed, skipped: res.skipped, out: outDir, files }, null, 2) + "\n");
  } else {
    for (const f of res.files) if (f.error) io.stderr.write(`✗ ${f.file}: ${formatError(f.error)}\n`);
    const where = opts.inPlace ? "in place" : `→ ${relative(process.cwd(), resolve(outDir)) || "."}/`;
    const extra = [res.failed && `${res.failed} failed`, res.skipped && `${res.skipped} skipped`].filter(Boolean).join(", ");
    io.stderr.write(`${res.ok} of ${total} file${total === 1 ? "" : "s"} done ${where}${extra ? ` (${extra})` : ""}\n`);
  }
  if (res.failed) io.exitCode = 1;
}

/** One file into many: read and written bit by bit, so its size doesn't matter. */
async function cut(plan, opts, io, signal) {
  const { args } = plan.steps[0];
  if (opts.inPlace) throw fail("BAD_PARAM", `${plan.steps[0].id} makes several files, so it can't write in place.`, "Use -o <folder>.");
  if (!args.length && process.stdin.isTTY) return void (await gatherInput(plan)); // says what's missing
  const outDir = opts.out ?? "kit-out";
  const progress = io.stderr.isTTY && !opts.json;
  let res;
  try {
    res = await cutFiles(registry, plan, {
      paths: args, stdin: args.length ? null : process.stdin, outDir, signal,
      onProgress: (f, note) => progress && io.stderr.write(`\r${f ? `${Math.floor(f * 100)}% ` : ""}${note}`.slice(0, 78).padEnd(78)),
    });
  } finally {
    if (progress) io.stderr.write(`\r${" ".repeat(78)}\r`);
  }
  if (opts.json) {
    const files = res.files.map((f) => (f.error ? { file: f.file, error: f.error.toJSON() } : f));
    io.stdout.write(JSON.stringify({ ok: res.ok, failed: res.failed, skipped: res.skipped, out: outDir, files }, null, 2) + "\n");
  } else {
    for (const f of res.files) {
      const name = res.files.length > 1 ? `${f.file}: ` : "";
      io.stderr.write(f.error ? `✗ ${name}${formatError(f.error)}\n` : `${name}${cutSummary(f)} in ${relative(process.cwd(), resolve(f.out)) || "."}/\n`);
    }
    if (res.skipped) io.stderr.write(`${res.skipped} skipped\n`);
  }
  if (res.failed) io.exitCode = 1;
}

function list(rest, opts) {
  const cat = rest[1];
  if (cat && !Object.hasOwn(CATEGORIES, cat)) throw fail("NOT_FOUND", `No category "${cat}".`, `Categories: ${Object.keys(CATEGORIES).join(", ")}.`);
  const manifests = registry.list().filter((m) => !cat || m.category === cat);
  if (rest.includes("--json")) return JSON.stringify(manifests, null, 2);
  if (!cat) return toolIndex(registry);
  return manifests.map((m) => `${commandName(m.id).padEnd(24)} ${m.description}`).join("\n");
}

/** kit session ls | show <name> | rm <name> */
async function sessionCommand(rest, write) {
  const [, sub = "ls", ref] = rest;
  const json = rest.includes("--json");
  if (sub === "ls" || sub === "list") {
    const list = await listSessions();
    return write(json ? JSON.stringify(list, null, 2) : listText(list));
  }
  if (!ref) throw fail("BAD_PARAM", `kit session ${sub} needs a session name.`, "kit session ls lists them.");
  if (sub === "show") {
    const { session, file } = await readSession(ref);
    return write(json ? serializeSession(session) : `${summarizeSession(session, { title: (id) => registry.get(id)?.manifest.title ?? id })}\nFile: ${file}`);
  }
  if (sub === "rm" || sub === "delete") return write(`Deleted ${await deleteSession(ref)}`);
  throw fail("BAD_PARAM", `Unknown session command "${sub}".`, "Use kit session ls, show <name> or rm <name>.");
}

/** With --session: add this run to the saved session (created if new). Never fails the run. */
async function recordRun(ref, plan, files, err, io) {
  try {
    const { session } = await readSession(ref).catch((e) => {
      if (e.code === "NOT_FOUND") return { session: newSession({ name: /[\\/]/.test(ref) ? "" : ref }) };
      throw e;
    });
    const next = recordPipe(session, {
      line: pipeToLine({ ...plan, steps: plan.steps.map((st, i) => (i ? st : { ...st, args: [] })) }), files: files.map((f) => resolve(f)), log: true, ok: !err, ...(err ? { error: toToolError(err).message } : {}),
    });
    await writeSession(next, ref);
  } catch (e) {
    io.stderr.write(`kit: couldn't save the session: ${e.message}\n`);
  }
}

export async function main(argv, io = process) {
  const { opts, rest } = splitArgs(argv);
  const write = (s) => io.stdout.write(s.endsWith("\n") ? s : s + "\n");
  const first = rest[0]?.toLowerCase();

  if (!rest.length || first === "help") {
    if (rest.length > 1) return write(manPage(findTool(registry, rest.slice(1))[0].manifest));
    return write(usage());
  }
  if (first === "version" || first === "--version" || first === "-v") return write(`kit ${VERSION}`);
  if (first === "ls" || first === "list") return write(list(rest, opts));
  if (first === "session" || first === "sessions") return sessionCommand(rest, write);
  if (opts.help) return write(manPage(findTool(registry, rest)[0].manifest));

  const ac = new AbortController();
  const onInt = () => ac.abort();
  process.once("SIGINT", onInt);
  let steps = 1;
  let plan = null;
  let failed = null;
  try {
    const parsed = parseArgs(rest);
    steps = typeof parsed === "string" ? 2 : parsed.steps.length;
    plan = planPipe(registry, parsed);
    steps = plan.steps.length;
    // -o pieces.zip asks for one file: that goes the usual way, in memory.
    if (cutsFiles(registry, plan) && !/\.zip$/i.test(opts.out ?? "")) return await cut(plan, opts, io, ac.signal);
    if (await isCombine(plan, opts)) {
      const { output, name, from, skipped } = await combineFiles(registry, plan, { paths: plan.steps[0].args, signal: ac.signal });
      const bytes = toBytes(output);
      if (!opts.out) return void io.stdout.write(bytes);
      const target = opts.out.endsWith("/") || (await isDir(opts.out)) ? join(opts.out, name) : opts.out;
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, bytes);
      io.stderr.write(`${from} file${from === 1 ? "" : "s"} → ${relative(process.cwd(), resolve(target))} (${bytes.length} bytes${skipped ? `, ${skipped} skipped` : ""})\n`);
      return;
    }
    if (await isBatch(plan, opts)) return await batch(plan, opts, io, ac.signal);
    const input = await gatherInput(plan);
    const inputNames = plan.source ? [] : plan.steps[0].args.map((p) => basename(p));
    const { output } = await runPipe(registry, plan, input, { runtime: "node", signal: ac.signal, inputNames });
    const bytes = toBytes(output);
    if (opts.out) {
      await writeFile(opts.out, bytes);
      if (io.stderr.isTTY) io.stderr.write(`wrote ${basename(opts.out)} (${bytes.length} bytes)\n`);
    } else io.stdout.write(bytes);
  } catch (err) {
    // With a single tool, "Step 1 (data.csv-json): " is noise.
    const e = toToolError(err);
    if (steps === 1) e.message = e.message.replace(/^Step 1(?: \([^)]*\))?: /, "");
    failed = e;
    throw e;
  } finally {
    process.off("SIGINT", onInt);
    if (opts.session && plan) await recordRun(opts.session, plan, plan.source ? [] : plan.steps[0].args, failed ?? (io.exitCode === 1 ? fail("BAD_INPUT", "Some files failed.") : null), io);
  }
}

// Run when executed directly (not when imported by tests).
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("/kit") || process.argv[1]?.endsWith("kit.mjs")) {
  const json = process.argv.slice(2).includes("--json") && process.argv[2] === "--json";
  main(process.argv.slice(2)).catch((err) => {
    const e = toToolError(err);
    process.stderr.write(json ? JSON.stringify({ error: e.toJSON() }) + "\n" : formatError(e) + "\n");
    process.exitCode = e.code === "CANCELLED" ? 130 : USAGE_CODES.has(e.code) ? 2 : 1;
  });
}

export { tokenize };
