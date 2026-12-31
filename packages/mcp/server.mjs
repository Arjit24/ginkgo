#!/usr/bin/env node
// kit-mcp — Ginkgo as a local MCP server (stdio). No dependencies:
// newline-delimited JSON-RPC 2.0, the subset of MCP a tools-only server needs.
//
// Two tool lists. The default is short, to keep the agent's context small:
// find_tools (a one-line index of every tool), tool_help (one tool's options),
// run_flow (runs any tool or a chain of them) and the session tools.
// run_flow was called run_pipeline (with a `pipeline` field), and briefly
// run_workflow (`workflow`); the old names are still accepted, but only run_flow is listed.
// `kit-mcp --full` (or OTK_MCP_FULL=1) also lists every tool with its own schema.
// Either way, every tool can be called by name.
//
// Results stay on disk: a result longer than INLINE_MAX characters, or any
// binary result, is saved to a file and the agent gets the path and a summary. Files are read and written on this
// machine only; nothing is sent anywhere. run_flow can also run over a
// folder (input_dir → output_dir, or in_place), like `kit '<flow>' folder/ -o out/`.
// Calls are recorded in a session (options, inline text, file paths) that an
// agent can save with a note and reopen later: session_list/open/save/delete.
//
// Claude Desktop / Claude Code config:
//   { "mcpServers": { "ginkgo": { "command": "npx", "args": ["-y", "-p", "github:Arjit24/ginkgo", "kit-mcp"] } } }
//   add "--full" to args for one MCP tool per toolkit tool.

import { createInterface } from "node:readline";
import { readFile, writeFile, stat, mkdir } from "node:fs/promises";
import { resolve, basename, dirname, join } from "node:path";
import { batchFiles, combineFiles, cutFiles, cutsFiles, cutSummary } from "../cli/batch-fs.mjs";
import { readSession, writeSession, deleteSession, listSessions, listText, sessionPath, LAST } from "../cli/session-fs.mjs";
import { homedir } from "node:os";
import {
  createRegistry, tools, planPipe, runPipe, togetherAt, findTool, toToolError, formatError, fail, VERSION,
  manPage, PIPE_GUIDE, commandName, newSession, recordTool, recordPipe, summarizeSession, serializeSession,
  batchOutputName, CATEGORIES,
} from "../core/index.js";
import { imageFormat, MIME as IMAGE_MIME } from "../core/tools/images/meta.js";

export const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_RESULT = 200_000; // characters returned inline at most, with inline: true
const INLINE_MAX = 4_000; // longer results are saved to a file, with a summary returned
const PREVIEW_LINES = 5;
const RESERVED = ["text", "path", "paths", "texts", "output_path", "output_dir", "overwrite", "inline"];

const registry = createRegistry(tools);
export const toolName = (id) => id.replace(".", "_");
// Only tools that run here: browser-only ones (PDF to images) would just fail.
const usable = registry.list().filter((m) => m.runtimes.includes("node"));
const byName = new Map(usable.map((m) => [toolName(m.id), m]));

// ── schemas ──

/** Manifest params → plain JSON Schema (drops our UI-only keys). */
function paramSchema(m) {
  const props = {};
  for (const [k, d] of Object.entries(m.params?.properties ?? {})) {
    if (RESERVED.includes(k)) throw new Error(`${m.id}: param "${k}" clashes with an MCP input field`);
    const { secret, placeholder, ...rest } = d;
    props[k] = rest;
  }
  return props;
}

const IO_FIELDS = {
  output_path: { type: "string", description: `Optional. Where to write the result. Without it, results over ${INLINE_MAX.toLocaleString("en")} characters and binary results are saved next to the input file anyway (path and summary returned).` },
  overwrite: { type: "boolean", description: "Allow output_path to replace an existing file.", default: false },
  inline: { type: "boolean", description: "Return a large result in full instead of saving it to a file. Costs context: only when you must read all of it.", default: false },
};

// A tool that cuts a file into several writes a folder, not one result.
const CUT_FIELDS = {
  output_dir: { type: "string", description: "Optional. The folder for the pieces; it can't already hold pieces of the same file. Without it, a new folder is made next to the input file." },
};

const count = ({ min = 2, max = min }) => (min === max ? `exactly ${min}` : `${min} to ${max}`);

function inputFields(m) {
  if (m.input === null) return {};
  if (m.input.multiple) {
    return {
      texts: { type: "array", items: { type: "string" }, description: `The input texts, in order (${count(m.input)}).` },
      paths: { type: "array", items: { type: "string" }, description: `Or: paths of local files to read, in order (${count(m.input)}).` },
    };
  }
  return {
    text: { type: "string", description: `The input (${[m.input.type, ...(m.input.also ?? [])].join(" or ")}) as text.` },
    path: { type: "string", description: "Or: path of a local file to read as the input." },
  };
}

const oneLine = (m) => {
  const desc = m.description.split(/(?<!\be\.g|\bi\.e|\betc)\.\s+(?=[A-Z])/)[0].replace(/\.$/, "");
  const io = `${m.input ? [m.input.type, ...(m.input.also ?? [])].join("/") : "none"}→${m.output.type}`;
  return `${commandName(m.id)} · ${desc} · ${io}`;
};

/** find_tools: the whole index (grouped by category), or the tools matching every word of query. */
export function findTools({ query = "", category = "" } = {}) {
  const words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
  const cat = String(category).toLowerCase().trim();
  const hits = usable.filter((m) => {
    if (cat && m.category !== cat) return false;
    const hay = [m.id, m.title, m.description, ...(m.keywords ?? []), m.input?.type, m.output.type].join(" ").toLowerCase();
    return words.every((w) => hay.includes(w));
  });
  if (!hits.length) {
    return `No tool matches "${[query, category].filter(Boolean).join(" ")}". Categories: ${Object.keys(CATEGORIES).join(", ")}. Try one word, or no query for the full list.`;
  }
  const groups = new Map();
  for (const m of hits) groups.set(m.category, [...(groups.get(m.category) ?? []), oneLine(m)]);
  const body = [...groups].map(([c, lines]) => `## ${c}\n${lines.join("\n")}`).join("\n");
  return `${hits.length} tool${hits.length === 1 ? "" : "s"} (name · what it does · input→output). Run one with run_flow, e.g. flow "${commandName(hits[0].id)}" and path; tool_help shows its options.\n${body}`;
}

const FIND_TOOLS = {
  name: "find_tools",
  title: "Find a tool",
  description: "Index of the toolkit's tools, one line each: name, what it does, input→output. Search with query (all words must match), or list a category. Call this first instead of guessing names.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: 'Words to match, e.g. "csv clean" or "hash". Leave out for every tool.' },
      category: { type: "string", enum: Object.keys(CATEGORIES), description: "Only this category." },
    },
    additionalProperties: false,
  },
  annotations: { title: "Find a tool", readOnlyHint: true, openWorldHint: false },
};

const PIPE_FIELDS = {
  flow: { type: "string", description: 'One tool, or a chain of them separated by |: data csv-clean, or data csv-json | data json-format minify, or echo "text" | text transform slug' },
  text: { type: "string", description: "Input for the first step (unless the flow starts with echo or a generator). Prefer path for files." },
  path: { type: "string", description: "Or: a local file to read as the input." },
  paths: { type: "array", items: { type: "string" }, description: "Or: several files, for a first step that takes several (text diff). With output_dir or in_place: files to run the flow on one by one. If a step puts files together (pdf merge, pdf from-images, data csv-merge): the files that go into the one result." },
  input_dir: { type: "string", description: "Batch: run the flow on each file in this folder (and its subfolders) that the first step can read. Needs output_dir or in_place." },
  output_dir: { type: "string", description: "Batch: write each result here, keeping subfolders; the extension follows the output type (a.csv → a.json). Existing files are kept unless overwrite is true." },
  in_place: { type: "boolean", description: "Batch: overwrite each input file with its result instead of using output_dir. Refused if a file's type would change.", default: false },
};

/** The tools/list answer. Short by default; full: true adds one entry per toolkit tool. */
export function toolDefinitions({ full = false } = {}) {
  const flow = {
    name: "run_flow",
    title: "Run a tool or a flow",
    description: full
      ? `Chain toolkit tools in one call. ${PIPE_GUIDE}\nTools: ${usable.map((m) => commandName(m.id)).join(", ")}.`
      : `Run any toolkit tool, or chain several, on this machine. ${PIPE_GUIDE}\nFind tools with find_tools; options with tool_help.`,
    inputSchema: { type: "object", properties: { ...PIPE_FIELDS, ...IO_FIELDS }, required: ["flow"], additionalProperties: false },
    annotations: { title: "Run a tool or a flow", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  };
  const help = {
    name: "tool_help",
    title: "Tool help",
    description: "The full help page for one tool: options, choices, defaults and examples. Name it like `text transform` or `text_transform`.",
    inputSchema: { type: "object", properties: { tool: { type: "string" } }, required: ["tool"], additionalProperties: false },
    annotations: { title: "Tool help", readOnlyHint: true, openWorldHint: false },
  };
  if (!full) return [FIND_TOOLS, flow, help, ...SESSION_TOOLS];
  const defs = usable.map((m) => ({
    name: toolName(m.id),
    title: m.title,
    description: `${m.description} Input: ${m.input ? [m.input.type, ...(m.input.also ?? [])].join(" or ") : "none"}. Output: ${m.output.type}.${m.examples?.length ? ` CLI form: ${m.examples[0]}` : ""}`,
    inputSchema: { type: "object", properties: { ...inputFields(m), ...paramSchema(m), ...(registry.get(m.id).stream ? CUT_FIELDS : IO_FIELDS) }, additionalProperties: false },
    annotations: { title: m.title, readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }));
  return [...defs, FIND_TOOLS, flow, ...SESSION_TOOLS, help];
}


// ── sessions ──
// Every tool call is recorded in the active session (options, inline text,
// file paths; never file contents) and saved to its file: "last" until the
// agent names it with session_save, or opens another with session_open.

const SESSION_TOOLS = [
  {
    name: "session_list",
    title: "List saved sessions",
    description: "Saved sessions on this machine, newest first: name, last change, what was being worked on, and the note. \"last\" is the automatic save of the most recent work.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "List saved sessions", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "session_open",
    title: "Open a session",
    description: "Pick up where you (or the person) left off: open a saved session by name (\"last\" for the automatic save) or by the path of a .otk-session.json file exported from the web app. Returns its note, each tool's options and typed text, the pipe, file paths and recent steps; later calls are recorded in it. With new: true, start a fresh session instead.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "A saved session's name, or \"last\"." },
        path: { type: "string", description: "Or: a session file (.otk-session.json)." },
        new: { type: "boolean", description: "Start a new, empty session (give name to save it under that name).", default: false },
        note: { type: "string", description: "With new: what this session is for." },
      },
      additionalProperties: false,
    },
    annotations: { title: "Open a session", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "session_save",
    title: "Save the session",
    description: "Keep the active session under a name (or at a path), with a note saying what's done and what's next, so a later agent or the person in the web app can pick it up. Call it before you stop.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Name to keep it under. Optional if the session already has one." },
        note: { type: "string", description: "What's done and what's next. Replaces the old note." },
        path: { type: "string", description: "Or: write it to this file (end it in .otk-session.json); the web app can import it." },
      },
      additionalProperties: false,
    },
    annotations: { title: "Save the session", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "session_delete",
    title: "Delete a saved session",
    description: "Delete a saved session by name.",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false },
    annotations: { title: "Delete a saved session", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
];

/** The active session and where it saves: a name, a path, or null for "last". */
const active = { session: newSession(), ref: null };
export const activeSession = () => active;
export function resetSession() {
  active.session = newSession();
  active.ref = null;
}

const titleOf = (id) => registry.get(id)?.manifest.title ?? id;

async function autosave() {
  try {
    await writeSession(active.session, active.ref ?? LAST);
  } catch (e) {
    process.stderr.write(`kit-mcp: couldn't save the session: ${e.message}\n`);
  }
}

/** Record one call in the active session (after it ran). */
async function record(name, args, err) {
  const files = [args.path, ...(args.paths ?? []), args.input_dir].filter(Boolean).map((p) => expand(p));
  const result = { log: true, ok: !err, ...(err ? { error: toToolError(err).message } : {}) };
  if (name === "run_flow") {
    if (!args.flow) return;
    active.session = recordPipe(active.session, { line: String(args.flow), input: typeof args.text === "string" ? args.text : null, files, ...result });
  } else {
    const m = byName.get(name);
    if (!m) return;
    const params = Object.fromEntries(Object.entries(args).filter(([k]) => !RESERVED.includes(k)));
    const inputs = typeof args.text === "string" ? { input: args.text } : Object.fromEntries((args.texts ?? []).map((t, i) => [`input${i + 1}`, String(t)]));
    active.session = recordTool(active.session, { id: m.id, params, inputs, files, ...result });
  }
  await autosave();
}

async function sessionCall(name, args) {
  if (name === "session_list") return listText(await listSessions());
  if (name === "session_delete") {
    const file = await deleteSession(String(args.name ?? ""));
    if (active.ref && sessionPath(active.ref) === file) active.ref = null;
    return `Deleted ${file}`;
  }
  if (name === "session_open") {
    if (args.new) {
      active.session = newSession({ name: args.name ?? "", note: args.note ?? "" });
      active.ref = args.name || null;
      const file = await writeSession(active.session, active.ref ?? LAST);
      return `Started a new session${args.name ? ` "${args.name}"` : ""}. Saving to ${file}.`;
    }
    const ref = args.path ?? args.name;
    if (!ref) throw fail("BAD_PARAM", "Give name or path, or new: true.", "Use session_list to see saved sessions.");
    const { session, file } = await readSession(ref);
    active.session = session;
    active.ref = ref === LAST ? null : ref;
    const json = serializeSession(session);
    const body = json.length > MAX_RESULT ? `(The full session is ${json.length.toLocaleString("en")} characters; read it from the file.)` : `Session JSON:\n${json}`;
    return `${summarizeSession(session, { title: titleOf })}\n\nFile: ${file}\nLater calls are recorded in this session.\n\n${body}`;
  }
  if (name === "session_save") {
    const ref = args.path ?? (args.name || null) ?? active.ref;
    if (!ref || ref === LAST) throw fail("BAD_PARAM", "Give the session a name (or a path) to keep it.");
    active.session = {
      ...active.session,
      ...(args.name ? { name: String(args.name).trim().slice(0, 100) } : {}),
      ...(typeof args.note === "string" ? { note: args.note.slice(0, 5000) } : {}),
      updatedAt: Date.now(),
    };
    active.ref = ref;
    return `Saved the session to ${await writeSession(active.session, ref)}`;
  }
  return null;
}

// ── files ──

const expand = (p) => resolve(String(p).replace(/^~(?=$|[\\/])/, homedir()));

async function readPath(p) {
  try {
    return new Uint8Array(await readFile(expand(p)));
  } catch (e) {
    throw fail("NOT_FOUND", `Can't read "${p}": ${e.code === "ENOENT" ? "no such file" : e.code === "EISDIR" ? "it's a folder" : e.message}.`);
  }
}

async function inputFrom(args, needsMany) {
  if (needsMany) {
    if (args.paths?.length) return Promise.all(args.paths.map(readPath));
    if (args.texts?.length) return args.texts;
    if (args.path) return [await readPath(args.path)];
    if (args.text !== undefined) return [args.text];
    return undefined;
  }
  if (args.path) return readPath(args.path);
  return args.text;
}

const exists = (p) => stat(p).then(() => true, () => false);
const outDir = () => expand(process.env.OTK_OUT_DIR || join(homedir(), ".offline-toolkit", "out"));

/**
 * Where a result goes when the agent gave no output_path: next to the input file
 * (people.csv → people.out.json), or in ~/.offline-toolkit/out for typed input.
 * Never replaces a file: adds -2, -3… instead.
 */
async function autoPath(output, args, info) {
  const input = args.path ?? args.paths?.[0];
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
  const name = input ? basename(String(input)) : `${info.label}-${stamp}.txt`;
  let file = batchOutputName(name, info.outputType, input ? info.inputType : "text", output);
  if (input) file = file.replace(/(\.[^.]+)?$/, ".out$1"); // never the input's own name
  const dirs = input ? [dirname(expand(input)), outDir()] : [outDir()];
  for (const dir of dirs) {
    try {
      await mkdir(dir, { recursive: true });
      const dot = file.lastIndexOf(".");
      const [stem, ext] = dot > 0 ? [file.slice(0, dot), file.slice(dot)] : [file, ""];
      let target = join(dir, file);
      for (let n = 2; await exists(target); n++) target = join(dir, `${stem}-${n}${ext}`);
      await writeFile(target, new Uint8Array(0), { flag: "wx" }); // can we write here?
      return target;
    } catch {
      // read-only folder: try the next one
    }
  }
  throw fail("BAD_PARAM", "Couldn't save the result: no writable folder.", "Pass output_path.");
}

/** A few lines about a saved result, so the agent needn't read the file. */
export function summarize(text, outputType) {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const facts = [];
  if (outputType === "csv") {
    facts.push(`${Math.max(lines.length - 1, 0).toLocaleString("en")} rows`, `columns: ${lines[0]?.slice(0, 300) ?? ""}`);
  } else if (outputType === "json") {
    try {
      const v = JSON.parse(text);
      if (Array.isArray(v)) facts.push(`array of ${v.length.toLocaleString("en")} items${v[0] && typeof v[0] === "object" ? `, keys: ${Object.keys(v[0]).slice(0, 20).join(", ")}` : ""}`);
      else if (v && typeof v === "object") facts.push(`object, keys: ${Object.keys(v).slice(0, 20).join(", ")}`);
    } catch {}
  }
  facts.push(`${lines.length.toLocaleString("en")} lines`);
  const head = lines.slice(0, PREVIEW_LINES).map((l) => (l.length > 200 ? `${l.slice(0, 200)}…` : l));
  return `${facts.join(" · ")}\nFirst ${head.length} lines:\n${head.join("\n")}`;
}

async function deliver(output, args, info) {
  const text = output instanceof Uint8Array ? null : typeof output === "string" ? output : JSON.stringify(output, null, 2);
  const bytes = () => (text === null ? output : Buffer.from(text));
  let target;
  if (args.output_path) {
    target = expand(args.output_path);
    if (!args.overwrite && (await exists(target))) {
      throw fail("BAD_PARAM", `"${args.output_path}" already exists.`, "Pass overwrite: true to replace it, or choose another output_path.");
    }
  } else if (text !== null && (text.length <= INLINE_MAX || args.inline)) {
    if (text.length > MAX_RESULT) return `${text.slice(0, MAX_RESULT)}\n\n… truncated: ${text.length.toLocaleString("en")} characters in total. Pass output_path to get all of it.`;
    return text;
  } else {
    target = await autoPath(output, args, info);
  }
  const b = bytes();
  await writeFile(target, b);
  const saved = `${args.output_path ? "Wrote" : "Saved"} ${b.length.toLocaleString("en")} bytes to ${target}`;
  if (text !== null) {
    return args.output_path ? saved : `${saved}\nPass this path to the next call instead of reading the file.\n${summarize(text, info.outputType)}`;
  }
  // Images up to 5 MB come back inline too when asked, so the agent can look at them.
  const fmt = imageFormat(output);
  const mime = fmt && fmt !== "svg" ? IMAGE_MIME[fmt] : null;
  if (args.inline && mime && output.length <= 5 * 1024 * 1024) {
    return [{ type: "image", data: Buffer.from(output).toString("base64"), mimeType: mime }, { type: "text", text: `${saved} (${fmt.toUpperCase()} image)` }];
  }
  return `${saved}${fmt ? ` (${fmt.toUpperCase()} image; pass inline: true to see it)` : ""}`;
}

// ── batch: run_flow over a folder ──

const MAX_LISTED = 100;

async function batch(plan, args, signal) {
  if (args.output_path) throw fail("BAD_PARAM", "A batch writes to output_dir (or in_place), not output_path.");
  const paths = [args.input_dir, ...(args.paths ?? []), args.path].filter(Boolean).map(expand);
  const outDir = args.output_dir ? expand(args.output_dir) : null;
  const res = await batchFiles(registry, plan, { paths, outDir, inPlace: !!args.in_place, overwrite: !!args.overwrite, signal });
  const total = res.ok + res.failed;
  const extra = [res.failed && `${res.failed} failed`, res.skipped && `${res.skipped} skipped (not a type the first step reads)`].filter(Boolean).join(", ");
  const lines = res.files.map((f) => (f.error ? `✗ ${f.file}: ${formatError(f.error).replace(/\n\s*/g, " ")}` : `✓ ${f.file} → ${f.out}`));
  const shown = [...lines.filter((l) => l.startsWith("✗")), ...lines.filter((l) => l.startsWith("✓"))].slice(0, MAX_LISTED);
  const text = [
    `${res.ok} of ${total} file${total === 1 ? "" : "s"} done ${outDir ? `→ ${outDir}` : "in place"}${extra ? ` (${extra})` : ""}.`,
    ...shown,
    ...(lines.length > shown.length ? [`… and ${lines.length - shown.length} more.`] : []),
  ].join("\n");
  if (!res.ok) throw fail("BAD_INPUT", `Every file failed.\n${shown.join("\n")}`);
  return text;
}

// ── one file into many (data csv-pieces) ──

/** Cut files into a folder, without reading them whole. The agent gets the folder and the counts, never the rows. */
async function cut(plan, args, signal) {
  const { id } = plan.steps[0];
  if (args.output_path || args.in_place) throw fail("BAD_PARAM", `${id} makes several files, so it writes to a folder.`, "Pass output_dir, or leave it out for a new folder next to the file.");
  const paths = [args.input_dir, ...(args.paths ?? []), args.path].filter(Boolean).map(expand);
  if (!args.output_dir && (paths.length > 1 || args.input_dir)) throw fail("BAD_PARAM", "Several files need an output_dir for their pieces.");
  let outDir = args.output_dir && expand(args.output_dir);
  if (!outDir) {
    const base = `${paths[0].replace(/\.[^./\\]*$/, "")}-pieces`;
    outDir = base;
    for (let n = 2; await exists(outDir); n++) outDir = `${base}-${n}`;
  }
  const res = await cutFiles(registry, plan, { paths, outDir, signal });
  const lines = res.files.map((f) => {
    if (f.error) return `✗ ${f.file}: ${formatError(f.error).replace(/\n\s*/g, " ")}`;
    const [first, last] = [f.pieces[0].rows, f.pieces.at(-1).rows];
    const each = f.pieces.length > 1 ? `, ${first.toLocaleString("en")} rows in each${last < first ? ` and ${last.toLocaleString("en")} in the last` : ""}` : "";
    return `✓ ${f.file}: ${cutSummary(f)}${each}, in ${f.out}`;
  });
  if (!res.ok) throw fail("BAD_INPUT", `Every file failed.\n${lines.slice(0, MAX_LISTED).join("\n")}`);
  return [
    ...lines.slice(0, MAX_LISTED),
    ...(lines.length > MAX_LISTED ? [`… and ${lines.length - MAX_LISTED} more.`] : []),
    `To work on all the pieces, call run_flow with input_dir: ${outDir} (data csv-merge puts the results together).`,
  ].join("\n");
}

// ── tool calls ──

const errorResult = (err) => {
  const e = toToolError(err);
  return { content: [{ type: "text", text: `${formatError(e)}\n${JSON.stringify({ error: e.toJSON() })}` }], isError: true };
};
const ok = (out) => ({ content: Array.isArray(out) ? out : [{ type: "text", text: out }] });

export async function callTool(name, args = {}, signal) {
  // Old names: run_pipeline (chain in `pipeline`) and run_workflow (chain in `workflow`).
  if (name === "run_pipeline" || name === "run_workflow") name = "run_flow";
  if (name === "run_flow" && args.flow === undefined) {
    const { pipeline, workflow, ...rest } = args;
    if (workflow !== undefined || pipeline !== undefined) args = { ...rest, flow: workflow ?? pipeline };
  }
  const ctx = { runtime: "node", signal, inputNames: (args.paths ?? (args.path ? [args.path] : [])).map((p) => basename(String(p))) };
  if (String(name ?? "").startsWith("session_")) {
    try {
      const text = await sessionCall(name, args);
      return text === null ? null : ok(text);
    } catch (err) {
      return errorResult(err);
    }
  }
  if (name !== "tool_help" && name !== "find_tools" && (name === "run_flow" || byName.has(name))) {
    const result = await runCall(name, args, signal, ctx);
    await record(name, args, result.isError ? result.error : null);
    delete result.error;
    return result;
  }
  const result = await runCall(name, args, signal, ctx);
  if (result) delete result.error;
  return result;
}

async function runCall(name, args, signal, ctx) {
  try {
    if (name === "find_tools") return ok(findTools(args));
    if (name === "tool_help") {
      const words = String(args.tool ?? "").replace("_", " ").split(/[\s.]+/).filter(Boolean);
      return ok(manPage(findTool(registry, words)[0].manifest));
    }
    if (name === "run_flow") {
      const plan = planPipe(registry, String(args.flow ?? ""));
      const joins = togetherAt(plan);
      const paths = [args.input_dir, ...(args.paths ?? []), args.path].filter(Boolean).map(expand);
      if (paths.length && cutsFiles(registry, plan)) return ok(await cut(plan, args, signal));
      if (joins >= 0 && (args.input_dir || args.output_dir || args.in_place || (joins > 0 && paths.length > 1))) {
        if (args.in_place) throw fail("BAD_PARAM", `${plan.steps[joins].id} puts all the files into one, so it can't write in place.`, "Pass output_path.");
        const one = await combineFiles(registry, plan, { paths, signal });
        const out = { ...args };
        if (args.output_dir && !args.output_path) {
          await mkdir(expand(args.output_dir), { recursive: true });
          out.output_path = join(expand(args.output_dir), one.name);
        }
        return ok(await deliver(one.output, out, { outputType: plan.outputType, inputType: plan.inputType ?? "text", label: plan.steps.at(-1).id.replace(".", "-") }));
      }
      if (args.input_dir || args.output_dir || args.in_place) return ok(await batch(plan, args, signal));
      const first = plan.steps[0].manifest;
      const input = plan.source || first.input === null ? undefined : await inputFrom(args, first.input.multiple);
      const { output, type } = await runPipe(registry, plan, input, ctx);
      const label = plan.steps.at(-1).id.replace(".", "-");
      return ok(await deliver(output, args, { outputType: type, inputType: first.input?.type ?? "text", label }));
    }
    const m = byName.get(name);
    if (!m) return null; // unknown tool → protocol error
    const params = Object.fromEntries(Object.entries(args).filter(([k]) => !RESERVED.includes(k)));
    if (registry.get(m.id).stream && args.path) return ok(await cut({ steps: [{ id: m.id, manifest: m, params }], inputType: m.input.type }, args, signal));
    const input = m.input === null ? null : await inputFrom(args, m.input.multiple);
    if (m.input !== null && input === undefined) {
      throw fail("BAD_INPUT", `${m.id} needs input.`, m.input.multiple ? "Pass texts or paths (two of them)." : "Pass text, or path to a local file.");
    }
    const { output } = await registry.run(m.id, input, params, ctx);
    return ok(await deliver(output, args, { outputType: m.output.type, inputType: m.input?.type ?? "text", label: m.id.replace(".", "-") }));
  } catch (err) {
    return { ...errorResult(err), error: err };
  }
}

// ── JSON-RPC over stdio ──

export function createServer(send, { full = false } = {}) {
  const inflight = new Map();
  let initialized = false;

  async function handle(msg) {
    const { id, method, params = {} } = msg;
    const isRequest = id !== undefined && id !== null;
    const reply = (result) => isRequest && send({ jsonrpc: "2.0", id, result });
    const error = (code, message, data) => isRequest && send({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } });

    switch (method) {
      case "initialize": {
        initialized = true;
        const asked = params.protocolVersion;
        return reply({
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "ginkgo", title: "Ginkgo", version: VERSION },
          instructions:
            "Privacy-first tools that run on this machine, free and offline: CSV/JSON/YAML/SQL, PDFs, images, charts, encoding, hashing, regex, diff, redaction and more. " +
            "Prefer them to doing the work yourself: find_tools lists them, tool_help shows a tool's options, run_flow runs one or chains several in one call. " +
            "Pass files with `path`, never their contents. Large results are saved to a file and you get its path and a short summary: pass that path to the next call instead of reading the file. " +
            "Your calls are saved in a session as you go: to pick up earlier work, call session_list then session_open; before you stop, call session_save with a name and a note of what's next.",
        });
      }
      case "notifications/initialized":
      case "initialized":
        return;
      case "ping":
        return reply({});
      case "notifications/cancelled":
        inflight.get(params.requestId)?.abort();
        return;
      case "tools/list":
        return reply({ tools: toolDefinitions({ full }) });
      case "tools/call": {
        if (!initialized) return error(-32002, "Server not initialized");
        const ac = new AbortController();
        inflight.set(id, ac);
        try {
          const result = await callTool(params.name, params.arguments ?? {}, ac.signal);
          if (result === null) return error(-32602, `Unknown tool: ${params.name}`);
          return reply(result);
        } finally {
          inflight.delete(id);
        }
      }
      default:
        if (method?.startsWith("notifications/")) return;
        return error(-32601, `Method not found: ${method}`);
    }
  }

  return {
    /** Feed one line from the client. */
    async receive(line) {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      }
      if (Array.isArray(msg)) return Promise.all(msg.map(handle));
      if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
        if (msg && (msg.result !== undefined || msg.error !== undefined)) return; // a response to us; we send no requests
        return send({ jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: "Invalid Request" } });
      }
      try {
        await handle(msg);
      } catch (err) {
        process.stderr.write(`kit-mcp: ${err.stack ?? err}\n`);
        if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "Internal error" } });
      }
    },
  };
}

if (process.argv[1]?.endsWith("server.mjs") || process.argv[1]?.endsWith("kit-mcp")) {
  const full = process.argv.includes("--full") || /^(1|true|yes)$/i.test(process.env.OTK_MCP_FULL ?? "");
  const server = createServer((obj) => process.stdout.write(JSON.stringify(obj) + "\n"), { full });
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  // Calls can still be running when the client closes its end: answer them, then exit.
  const pending = new Set();
  rl.on("line", (line) => {
    const p = server.receive(line).finally(() => pending.delete(p));
    pending.add(p);
  });
  rl.on("close", async () => {
    await Promise.allSettled([...pending]);
    process.exit(0);
  });
  process.stderr.write(`kit-mcp ${VERSION}: ${usable.length} tools ready (stdio, ${full ? "full tool list" : "short tool list; --full for all"})\n`);
}
