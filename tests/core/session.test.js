// The session format shared by the web app, kit and MCP.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  newSession, normalizeSession, recordTool, recordPipe, forgetTool, hasContent, sessionSlug, sessionFileName,
  serializeSession, summarizeSession, MAX_TEXT, MAX_LOG, SESSION_FORMAT,
} from "../../packages/core/index.js";

test("session: new, record a tool and a pipe, round trip", () => {
  let s = newSession({ name: " Q3 ", now: 1000 });
  assert.equal(s.name, "Q3");
  assert.equal(hasContent(s), false);
  s = recordTool(s, { id: "text.transform", params: { mode: "slug", bad: { x: 1 } }, inputs: { input: "Hi" }, files: ["a.txt"], now: 2000 });
  assert.deepEqual(s.tools["text.transform"], { params: { mode: "slug" }, inputs: { input: "Hi" }, fields: {}, files: ["a.txt"], at: 2000 });
  assert.deepEqual(s.current, { kind: "tool", id: "text.transform" });
  assert.equal(s.log.length, 0); // the browser autosaves without a log
  s = recordPipe(s, { line: " data csv-json | data yaml ", files: ["/x/p.csv"], log: true, now: 3000 });
  assert.deepEqual(s.current, { kind: "pipe" });
  assert.equal(s.pipe.line, "data csv-json | data yaml");
  assert.deepEqual(s.log, [{ at: 3000, kind: "pipe", line: "data csv-json | data yaml", files: ["/x/p.csv"], ok: true }]);
  const back = normalizeSession(serializeSession(s));
  assert.deepEqual(back, s);
  assert.equal(hasContent(back), true);
  const gone = forgetTool(recordTool(s, { id: "text.count" }), "text.count");
  assert.equal(gone.current, null);
  assert.equal(gone.tools["text.count"], undefined);
});

test("session: normalize rejects other files and drops what it doesn't know", () => {
  assert.throws(() => normalizeSession("{oops"), { code: "BAD_INPUT" });
  assert.throws(() => normalizeSession({ hello: 1 }), { code: "BAD_INPUT" });
  assert.throws(() => normalizeSession({ format: SESSION_FORMAT, version: 99 }), { code: "UNSUPPORTED" });
  const s = normalizeSession({
    format: SESSION_FORMAT, extra: true, current: { kind: "nope" },
    tools: { "../evil": {}, "text.count": { inputs: { input: "x".repeat(MAX_TEXT + 1), ok: "y" }, fields: { a: true, b: 3 } } },
    pipe: { line: "" }, log: Array.from({ length: MAX_LOG + 5 }, (_, i) => ({ at: i, kind: "tool", id: "text.count" })),
  });
  assert.equal(s.extra, undefined);
  assert.equal(s.current, null);
  assert.deepEqual(Object.keys(s.tools), ["text.count"]);
  assert.deepEqual(s.tools["text.count"].inputs, { ok: "y" });
  assert.deepEqual(s.tools["text.count"].fields, { a: true });
  assert.equal(s.pipe, null);
  assert.equal(s.log.length, MAX_LOG);
  assert.equal(s.log[0].at, 5);
});

test("session: names, file names and the summary", () => {
  assert.equal(sessionSlug("Crème Brûlée: Q3/Q4!"), "creme-brulee-q3-q4");
  assert.equal(sessionFileName(""), "session.otk-session.json");
  let s = newSession({ name: "Prep", note: "Next: chart it", now: 0 });
  s = recordTool(s, { id: "data.chart", params: { kind: "bar" }, inputs: { input: "a,b" }, files: ["sales.csv"], now: 1, log: true });
  s = recordTool(s, { id: "text.count", now: 2, log: true, ok: false, error: "Nope." });
  const text = summarizeSession(s, { title: (id) => (id === "text.count" ? "Word counter" : id) });
  assert.match(text, /^Session: Prep\nUpdated: 1970-01-01T00:00:00\.002Z\nNote: Next: chart it\nCurrent: Word counter \(text\.count\)\nTools:\n- text\.count\n- data\.chart: params \{"kind":"bar"\} · inputs: input \(3 chars\) · files: sales\.csv\nRecent steps:\n.* text\.count failed: Nope\.\n.* data\.chart ok$/);
});
