// Saved sessions: one JSON format (.otk-session.json) shared by the web app,
// kit and MCP, so a person or an agent can pick up where they left off.
// Files are never stored: only their names (browser) or paths (CLI/MCP).
// Typed text is kept, up to MAX_TEXT characters per input. Text given to the
// tools people paste secrets into (PRIVATE_TOOLS) is left out, unless the caller
// says `keepPrivate`: only the web app does, for its own storage on this device,
// where the page says so and has a button to clear it. Session files never have it.
import { fail } from "./errors.js";
import { splitSegments, tokenize, quote } from "./pipe.js";
import { manifest as hash } from "./tools/security/hash.js";
import { manifest as redact } from "./tools/security/redact.js";
import { manifest as jwt } from "./tools/dev/jwt.js";
import { manifest as pdfRedact } from "./tools/pdf/redact.js";

export const SESSION_FORMAT = "offline-toolkit-session";
export const SESSION_VERSION = 1;
export const SESSION_EXT = ".otk-session.json";
export const MAX_TEXT = 200_000;
export const MAX_LOG = 50;
export const MAX_FILES = 200;

/**
 * Tools whose input is likely to be a secret or someone's personal data, with
 * the options that are too. A session file has their other options, nothing else.
 */
export const PRIVATE_TOOLS = Object.freeze({
  "security.redact": ["words"],
  "security.hash": [],
  "dev.jwt": ["secret"],
  "pdf.redact": ["search"], // the words to black out
});
export const isPrivateTool = (id) => Object.hasOwn(PRIVATE_TOOLS, id);

/** The private tool a flow step names ("dev jwt", "dev.jwt" or "jwt") → { id, used: words in the name }, or null. */
function privateStep([a = "", b = ""]) {
  [a, b] = [a.toLowerCase(), b.toLowerCase()];
  const id = Object.keys(PRIVATE_TOOLS).find((x) => x === a || x === `${a}.${b}` || x.split(".")[1] === a);
  return id ? { id, used: id === `${a}.${b}` ? 2 : 1 } : null;
}

const MANIFESTS = { [hash.id]: hash, [redact.id]: redact, [jwt.id]: jwt, [pdfRedact.id]: pdfRedact };
/** Options that are passwords (`secret` in the manifest): never kept, not even with keepPrivate. */
const passwordsOf = (id) => PRIVATE_TOOLS[id].filter((k) => MANIFESTS[id].params.properties[k].secret);
const optionName = (s) => s.toLowerCase().replaceAll("-", "");

/**
 * A private step with only what is known to be harmless: its name, its other
 * options, and values that are one of their choices. Anything else may be a
 * secret: a token typed after the tool's name, or after a misspelt option.
 */
function withoutSecrets(words, { id, used }) {
  const props = Object.entries(MANIFESTS[id].params.properties).filter(([k]) => !PRIVATE_TOOLS[id].includes(k));
  const option = (key) => {
    const name = optionName(key);
    return props.find(([k]) => optionName(k) === name)?.[1] ?? props.find(([k, d]) => d.type === "boolean" && `no${optionName(k)}` === name)?.[1];
  };
  const yesNo = (v) => /^(true|false)$/i.test(v ?? "");
  const fits = (d, v) => v !== undefined && (d.enum ? d.enum.some((e) => String(e).toLowerCase() === v.toLowerCase())
    : d.type === "boolean" ? yesNo(v) : d.type === "string" ? !v.startsWith("--") : Number.isFinite(Number(v)) && v.trim() !== "");
  const isChoice = (w) => props.some(([, d]) => d.enum && fits(d, w));
  const out = words.slice(0, used);
  for (let i = used; i < words.length; i++) {
    const w = words[i];
    if (!w.startsWith("--")) {
      if (isChoice(w)) out.push(w);
      continue;
    }
    const [key, value] = w.slice(2).split(/=(.*)/s);
    const d = option(key);
    const next = words[i + 1];
    if (value !== undefined) {
      if (d && fits(d, value)) out.push(`--${key}=${quote(value)}`);
    } else if (d?.type === "boolean") {
      out.push(w);
      if (yesNo(next)) out.push(words[++i]);
    } else {
      if (d && fits(d, next)) out.push(w, quote(next));
      if (next !== undefined && !next.startsWith("--")) i++; // its value goes too
    }
  }
  return out.join(" ");
}

/**
 * A flow line as it may be kept: { line, secret }. If one of its steps is a
 * private tool, the echo text and anything in that step that may be a secret are left out.
 * With keepPrivate, only steps that take a password lose what may be one.
 */
export function keepableLine(line, { keepPrivate = false } = {}) {
  let segments;
  try {
    segments = splitSegments(line).map((s) => s.trim());
  } catch {
    // A quote is still open, so the steps can't be told apart: keep nothing if one may be private.
    const named = Object.keys(PRIVATE_TOOLS).filter((id) => new RegExp(`\\b${id.split(".")[1]}\\b`, "i").test(line));
    const drop = keepPrivate ? named.some((id) => passwordsOf(id).length) : named.length > 0;
    return { line: drop ? "" : line, secret: named.length > 0 };
  }
  const steps = segments.map((s) => ({ s, words: tokenize(s) })).map((x) => ({ ...x, tool: privateStep(x.words) }));
  if (!steps.some((x) => x.tool)) return { line, secret: false };
  const kept = keepPrivate ? steps : steps.filter((x, i) => i > 0 || x.words[0]?.toLowerCase() !== "echo");
  const strip = (x) => x.tool && (!keepPrivate || passwordsOf(x.tool.id).length > 0);
  return { line: kept.map((x) => (strip(x) ? withoutSecrets(x.words, x.tool) : x.s)).join(" | "), secret: true };
}

const TOOL_ID = /^[a-z]+\.[a-z0-9-]+$/;
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v, d) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const str = (v, max = Infinity) => (typeof v === "string" ? v.slice(0, max) : "");
const strings = (v, max = MAX_FILES) => (Array.isArray(v) ? v.filter((s) => typeof s === "string").slice(0, max) : []);
const newId = (now) => `s-${now.toString(36)}-${Math.random().toString(36).slice(2, 8).padEnd(6, "0")}`;

function pick(obj, keep) {
  if (!isObj(obj)) return {};
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => keep(v)));
}

function cleanTool(id, v, now = Date.now(), keepPrivate = false) {
  const t = isObj(v) ? v : {};
  const secret = isPrivateTool(id) && !keepPrivate;
  const params = pick(t.params, (x) => ["string", "number", "boolean"].includes(typeof x) && (typeof x !== "number" || Number.isFinite(x)));
  if (isPrivateTool(id)) for (const k of secret ? PRIVATE_TOOLS[id] : passwordsOf(id)) delete params[k];
  return {
    params,
    inputs: secret ? {} : pick(t.inputs, (x) => typeof x === "string" && x.length <= MAX_TEXT),
    fields: secret ? {} : pick(t.fields, (x) => typeof x === "boolean" || (typeof x === "string" && x.length <= MAX_TEXT)),
    files: strings(t.files),
    at: num(t.at, now),
  };
}

function cleanPipe(v, now = Date.now(), keepPrivate = false) {
  if (!isObj(v) || typeof v.line !== "string" || !v.line.trim()) return null;
  const { line, secret } = keepableLine(v.line.trim(), { keepPrivate });
  if (!line) return null;
  return {
    line,
    tab: typeof v.tab === "string" ? v.tab : null,
    input: (keepPrivate || !secret) && typeof v.input === "string" && v.input.length <= MAX_TEXT ? v.input : null,
    files: strings(v.files),
    at: num(v.at, now),
  };
}

function cleanCurrent(v) {
  if (!isObj(v)) return null;
  if (v.kind === "tool" && typeof v.id === "string" && TOOL_ID.test(v.id)) return { kind: "tool", id: v.id };
  if (v.kind === "pipe") return { kind: "pipe" };
  return null;
}

function cleanLog(v) {
  if (!Array.isArray(v)) return [];
  return v.filter(isObj).slice(-MAX_LOG).map((e) => {
    const out = { at: num(e.at, 0), kind: e.kind === "pipe" ? "pipe" : "tool" };
    if (typeof e.id === "string") out.id = e.id;
    if (typeof e.line === "string") out.line = keepableLine(e.line).line;
    out.files = strings(e.files);
    out.ok = e.ok !== false;
    if (typeof e.error === "string") out.error = e.error;
    return out;
  });
}

export function newSession({ name = "", note = "", now = Date.now() } = {}) {
  return {
    format: SESSION_FORMAT, version: SESSION_VERSION, id: newId(now),
    name: str(name, 100).trim(), note: str(note, 5000),
    createdAt: now, updatedAt: now, current: null, tools: {}, pipe: null, log: [],
  };
}

/** Any object or JSON text → a clean session, or a BAD_INPUT error. keepPrivate: see the top of this file. */
export function normalizeSession(obj, { keepPrivate = false } = {}) {
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj);
    } catch {
      throw fail("BAD_INPUT", "This isn't a session file: it isn't valid JSON.");
    }
  }
  if (!isObj(obj) || obj.format !== SESSION_FORMAT) {
    throw fail("BAD_INPUT", "This isn't a Ginkgo session file.", "Session files end in .otk-session.json.");
  }
  if (typeof obj.version === "number" && obj.version > SESSION_VERSION) {
    throw fail("UNSUPPORTED", "This session was saved by a newer version of the toolkit.");
  }
  const now = Date.now();
  const tools = {};
  if (isObj(obj.tools)) for (const [id, t] of Object.entries(obj.tools)) if (TOOL_ID.test(id)) tools[id] = cleanTool(id, t, now, keepPrivate);
  return {
    format: SESSION_FORMAT,
    version: SESSION_VERSION,
    id: typeof obj.id === "string" && obj.id ? obj.id.slice(0, 64) : newId(now),
    name: str(obj.name, 100).trim(),
    note: str(obj.note, 5000),
    createdAt: num(obj.createdAt, now),
    updatedAt: num(obj.updatedAt, now),
    current: cleanCurrent(obj.current),
    tools,
    pipe: cleanPipe(obj.pipe, now, keepPrivate),
    log: cleanLog(obj.log),
  };
}

function logEntry(entry, { log, ok, error }) {
  if (!log) return null;
  return { ...entry, ok: ok !== false, ...(typeof error === "string" ? { error } : {}) };
}
const appendLog = (session, entry) => (entry ? [...session.log, entry].slice(-MAX_LOG) : session.log);

/** The state of one tool (options, typed text, file names) → a new session. */
export function recordTool(session, { id, params = {}, inputs = {}, fields = {}, files = [], now = Date.now(), log = false, ok = true, error, keepPrivate = false } = {}) {
  const tool = cleanTool(id, { params, inputs, fields, files, at: now }, now, keepPrivate);
  return {
    ...session,
    tools: { ...session.tools, [id]: tool },
    current: { kind: "tool", id },
    updatedAt: now,
    log: appendLog(session, logEntry({ at: now, kind: "tool", id, files: tool.files }, { log, ok, error })),
  };
}

/** The pipe being worked on → a new session. */
export function recordPipe(session, { line, tab = null, input = null, files = [], now = Date.now(), log = false, ok = true, error, keepPrivate = false } = {}) {
  const pipe = cleanPipe({ line, tab, input, files, at: now }, now, keepPrivate);
  return {
    ...session,
    pipe,
    current: { kind: "pipe" },
    updatedAt: now,
    log: appendLog(session, logEntry({ at: now, kind: "pipe", line: keepableLine(String(line ?? "").trim()).line, files: pipe?.files ?? [] }, { log, ok, error })),
  };
}

export function forgetTool(session, id, now = Date.now()) {
  const { [id]: _, ...tools } = session.tools;
  const current = session.current?.kind === "tool" && session.current.id === id ? null : session.current;
  return { ...session, tools, current, updatedAt: now };
}

/** Does this session hold private text for a tool (its id) or for the flow ("pipe")? */
export function holdsPrivate(session, id) {
  if (id === "pipe") {
    const p = session.pipe;
    if (!p) return false;
    const strict = keepableLine(p.line);
    return strict.secret && (!!p.input || strict.line !== keepableLine(p.line, { keepPrivate: true }).line);
  }
  const t = session.tools[id];
  if (!t || !isPrivateTool(id)) return false;
  return [...Object.values(t.inputs), ...Object.values(t.fields), ...PRIVATE_TOOLS[id].map((k) => t.params[k])].some((v) => typeof v === "string" && v.trim() !== "");
}

/** The session without that private text. Options that aren't private, and file names, stay. */
export function forgetPrivate(session, id) {
  if (!holdsPrivate(session, id)) return session;
  if (id === "pipe") return { ...session, pipe: cleanPipe(session.pipe, session.pipe.at) };
  return { ...session, tools: { ...session.tools, [id]: cleanTool(id, session.tools[id], session.tools[id].at) } };
}

export const hasContent = (s) => !!(s && (Object.keys(s.tools ?? {}).length || s.pipe || s.note?.trim() || s.log?.length));

export function sessionSlug(name) {
  return String(name ?? "")
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
    .slice(0, 60).replace(/-+$/, "");
}

export const sessionFileName = (name) => (sessionSlug(name) || "session") + SESSION_EXT;

export const serializeSession = (session) => JSON.stringify(normalizeSession(session), null, 2) + "\n";

const iso = (t) => new Date(t).toISOString();

/** Plain text for people and agents: what was being done, and with what. */
export function summarizeSession(session, { title = (id) => id } = {}) {
  const s = normalizeSession(session);
  const lines = [`Session: ${s.name || "Untitled"}`, `Updated: ${iso(s.updatedAt)}`];
  if (s.note.trim()) lines.push(`Note: ${s.note.trim()}`);
  if (s.current?.kind === "tool") lines.push(`Current: ${title(s.current.id)} (${s.current.id})`);
  else if (s.current?.kind === "pipe") lines.push("Current: flow");
  const tools = Object.entries(s.tools).sort(([, a], [, b]) => b.at - a.at);
  if (tools.length) {
    lines.push("Tools:");
    for (const [id, t] of tools) {
      const parts = [];
      if (Object.keys(t.params).length) parts.push(`params ${JSON.stringify(t.params)}`);
      const inputs = Object.entries(t.inputs).map(([k, v]) => `${k} (${v.length} chars)`);
      if (inputs.length) parts.push(`inputs: ${inputs.join(", ")}`);
      if (t.files.length) parts.push(`files: ${t.files.join(", ")}`);
      lines.push(`- ${id}${parts.length ? `: ${parts.join(" · ")}` : ""}`);
    }
  }
  if (s.pipe) {
    const extra = [s.pipe.input !== null && `input (${s.pipe.input.length} chars)`, s.pipe.files.length && `files: ${s.pipe.files.join(", ")}`].filter(Boolean);
    lines.push(`Flow: ${s.pipe.line}${extra.length ? ` · ${extra.join(" · ")}` : ""}`);
  }
  if (s.log.length) {
    lines.push("Recent steps:");
    for (const e of s.log.slice(-10).reverse()) {
      lines.push(`- ${iso(e.at)} ${e.kind === "pipe" ? e.line : e.id} ${e.ok ? "ok" : `failed${e.error ? `: ${e.error}` : ""}`}`);
    }
  }
  return lines.join("\n");
}
