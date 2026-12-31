// text.diff — compare two texts line by line (Myers' algorithm), unified diff out.
import { fail } from "../../errors.js";
import { toText } from "../shared.js";

export const manifest = {
  id: "text.diff",
  title: "Diff checker",
  description: "Compare two texts or files line by line and see what was added, removed or kept.",
  category: "text",
  tags: ["diff", "compare", "difference", "changes", "patch", "unified", "versions"],
  input: { type: "text", multiple: true, min: 2, max: 2 },
  output: { type: "text" },
  params: {
    type: "object",
    properties: {
      ignoreWhitespace: { type: "boolean", default: false, description: "Ignore spaces" },
      ignoreCase: { type: "boolean", default: false, description: "Ignore case" },
      context: { type: "integer", minimum: 0, maximum: 1000, default: 3, description: "Context lines" },
    },
  },
  limits: { desktopMB: 20, mobileMB: 5 },
  runtimes: ["browser", "node"],
  examples: ["text diff old.txt new.txt", "text diff a.txt b.txt --context 0"],
};

const MAX_EDITS = 20000;

/**
 * Myers' O((N+M)·D) diff. Returns ops in order:
 * { op: " " | "-" | "+", text, a?: line index in a, b?: line index in b }
 */
export function diffLines(a, b, eq = (x, y) => x === y, ctx) {
  const N = a.length;
  const M = b.length;
  const off = N + M + 1;
  const v = new Int32Array(2 * off + 1);
  const snaps = [];
  let D = -1;
  outer: for (let d = 0; d <= N + M; d++) {
    if (d > MAX_EDITS) throw fail("TOO_LARGE", "These texts are too different to compare line by line.", "Try comparing smaller parts.");
    if (ctx && (d & 255) === 0) ctx.checkCancelled();
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < N && y < M && eq(a[x], b[y])) x++, y++;
      v[off + k] = x;
      if (x >= N && y >= M) {
        snaps.push(v.slice(off - d, off + d + 1));
        D = d;
        break outer;
      }
    }
    snaps.push(v.slice(off - d, off + d + 1));
  }

  const ops = [];
  let x = N;
  let y = M;
  for (let d = D; d > 0; d--) {
    const prev = snaps[d - 1]; // k in [-(d-1), d-1]
    const get = (k) => prev[k + d - 1];
    const k = x - y;
    const prevK = k === -d || (k !== d && get(k - 1) < get(k + 1)) ? k + 1 : k - 1;
    const prevX = get(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) ops.push({ op: " ", text: a[--x], a: x, b: --y });
    if (prevK === k + 1) ops.push({ op: "+", text: b[--y], b: y });
    else ops.push({ op: "-", text: a[--x], a: x });
  }
  while (x > 0 && y > 0) ops.push({ op: " ", text: a[--x], a: x, b: --y });
  return ops.reverse();
}

const lines = (s) => {
  const t = toText(s);
  if (!t) return [];
  const ls = t.split(/\r?\n/);
  if (ls.at(-1) === "") ls.pop(); // a final newline isn't an extra empty line
  return ls;
};

/** Unified diff text with `context` lines around each change. "" when equal. */
export function unified(ops, context = 3, names = ["before", "after"]) {
  const changed = ops.map((o, i) => (o.op !== " " ? i : -1)).filter((i) => i >= 0);
  if (!changed.length) return "";
  // Group changes whose context windows touch into hunks.
  const hunks = [];
  for (const i of changed) {
    const last = hunks.at(-1);
    if (last && i - last.end <= 2 * context) last.end = i;
    else hunks.push({ start: i, end: i });
  }
  const out = [`--- ${names[0]}`, `+++ ${names[1]}`];
  for (const hk of hunks) {
    const from = Math.max(0, hk.start - context);
    const to = Math.min(ops.length - 1, hk.end + context);
    const slice = ops.slice(from, to + 1);
    // Line numbers: the first a/b index at or after `from`.
    const aStart = ops.slice(0, from).filter((o) => o.op !== "+").length;
    const bStart = ops.slice(0, from).filter((o) => o.op !== "-").length;
    const aLen = slice.filter((o) => o.op !== "+").length;
    const bLen = slice.filter((o) => o.op !== "-").length;
    out.push(`@@ -${aLen ? aStart + 1 : aStart},${aLen} +${bLen ? bStart + 1 : bStart},${bLen} @@`);
    for (const o of slice) out.push(o.op + o.text);
  }
  return out.join("\n");
}

export function run(inputs, { ignoreWhitespace = false, ignoreCase = false, context = 3 } = {}, ctx) {
  if (!Array.isArray(inputs) || inputs.length !== 2) {
    throw fail("BAD_INPUT", "A diff needs two texts: before and after.", "Drop two files, or paste into both boxes.");
  }
  const [a, b] = inputs.map(lines);
  const norm = (s) => {
    let t = ignoreWhitespace ? s.trim().replace(/\s+/g, " ") : s;
    return ignoreCase ? t.toLowerCase() : t;
  };
  const eq = ignoreWhitespace || ignoreCase ? (x, y) => norm(x) === norm(y) : undefined;
  return unified(diffLines(a, b, eq, ctx), context);
}
