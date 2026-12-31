// Sessions on disk (Node only), shared by the kit CLI and the MCP server.
// One file per session: <dir>/<slug>.otk-session.json, the same format the
// web app exports (core/session.js). The folder is ~/.offline-toolkit/sessions
// unless OTK_SESSION_DIR says otherwise. "last" is the MCP server's autosave.

import { readFile, writeFile, readdir, mkdir, rename, rm } from "node:fs/promises";
import { join, resolve, dirname, basename } from "node:path";
import { homedir } from "node:os";
import { normalizeSession, serializeSession, sessionFileName, sessionSlug, SESSION_EXT, fail } from "../core/index.js";

export const LAST = "last";
const expand = (p) => resolve(String(p).replace(/^~(?=$|[\\/])/, homedir()));

export const sessionDir = () => expand(process.env.OTK_SESSION_DIR || join(homedir(), ".offline-toolkit", "sessions"));

/** A session name, or a path to a session file (anything with a slash or ending in .json). */
export const isPath = (ref) => /[\\/]/.test(ref) || ref.endsWith(".json");

export function sessionPath(ref) {
  const r = String(ref ?? "").trim();
  if (!r) throw fail("BAD_PARAM", "Name the session.", "Use session_list (or `kit session ls`) to see saved sessions.");
  if (isPath(r)) return expand(r);
  if (r === LAST) return join(sessionDir(), LAST + SESSION_EXT);
  if (!sessionSlug(r)) throw fail("BAD_PARAM", `"${r}" can't be used as a session name.`, "Use letters or numbers.");
  return join(sessionDir(), sessionFileName(r));
}

export async function readSession(ref) {
  const file = sessionPath(ref);
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") throw fail("NOT_FOUND", `No session "${ref}".`, "Use session_list (or `kit session ls`) to see saved sessions.");
    throw fail("BAD_INPUT", `Can't read "${file}": ${e.message}`);
  }
  return { session: normalizeSession(text), file };
}

let writes = 0;

/** Write atomically (temp file, then rename), creating the folder. Returns the path. */
export async function writeSession(session, ref) {
  const file = ref ? sessionPath(ref) : sessionPath(session.name || LAST);
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${++writes}.tmp`; // unique per write: saves can overlap (MCP calls run concurrently)
  await writeFile(tmp, serializeSession(session));
  await rename(tmp, file);
  return file;
}

export async function deleteSession(ref) {
  if (isPath(ref)) throw fail("BAD_PARAM", "Delete takes a session name, not a path.");
  const file = sessionPath(ref);
  await readSession(ref); // NOT_FOUND if missing
  await rm(file);
  return file;
}

/** Every session in the folder, newest first: { name, file, updatedAt, note, current }. */
export async function listSessions() {
  let names;
  try {
    names = (await readdir(sessionDir())).filter((n) => n.endsWith(SESSION_EXT));
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
  const out = [];
  for (const n of names) {
    try {
      const file = join(sessionDir(), n);
      const s = normalizeSession(await readFile(file, "utf8"));
      const slug = basename(n, SESSION_EXT);
      out.push({ name: slug === LAST ? LAST : s.name || slug, file, updatedAt: s.updatedAt, note: s.note, current: s.current });
    } catch {
      /* not a session file: skip it */
    }
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function listText(list) {
  if (!list.length) return `No saved sessions in ${sessionDir()}.`;
  return list.map((s) => {
    const cur = s.current?.kind === "tool" ? s.current.id : s.current?.kind === "pipe" ? "flow" : "";
    const note = s.note.trim().split("\n")[0];
    return [s.name, new Date(s.updatedAt).toISOString(), cur, note && `“${note.slice(0, 80)}”`].filter(Boolean).join("  ·  ");
  }).join("\n");
}
