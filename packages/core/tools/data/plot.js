// data.plot — graphs of y = f(x), one formula per line, as a standalone SVG
// (or the sampled points as CSV). Lines break at gaps and jumps (1/x, tan x)
// instead of drawing false vertical strokes, and the y range ignores the
// runaway ends of a curve so the shape stays readable.
import { fail } from "../../errors.js";
import { toText } from "../shared.js";
import { compile, normalize } from "./math-expr.js";
import { SERIES } from "./chart.js";

export const manifest = {
  id: "data.plot",
  title: "Function grapher",
  description: "Draw graphs of formulas like sin(x) or x^2 - 1, then download them as SVG or the points as CSV.",
  category: "data",
  tags: ["graph", "plot", "function", "math", "maths", "formula", "equation", "curve", "calculator", "svg", "csv"],
  input: { type: "text" },
  output: { type: "text" },
  params: {
    type: "object",
    properties: {
      from: { type: "number", default: -10, description: "x from" },
      to: { type: "number", default: 10, description: "x to" },
      yMin: { type: "string", default: "", description: "y from", placeholder: "auto" },
      yMax: { type: "string", default: "", description: "y to", placeholder: "auto" },
      format: { type: "string", enum: ["svg", "csv"], default: "svg", description: "Output" },
      points: { type: "integer", minimum: 10, maximum: 10000, default: 800, description: "Points" },
      title: { type: "string", default: "", description: "Title" },
    },
  },
  limits: {},
  runtimes: ["browser", "node"],
  examples: ['echo "sin(x)" | data plot', "data plot formulas.txt --from -3.14 --to 3.14", 'echo "x^2" | data plot --format csv --points 21'],
};

const INK = { text: "#191919", muted: "#666666", grid: "#ececec", axis: "#9a9a9a", frame: "#d0d0d0", surface: "#ffffff" };
const FONT = "system-ui, -apple-system, 'Segoe UI', sans-serif";
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const px = (n) => Math.round(n * 100) / 100;
const fin = Number.isFinite;

/** The formulas in the input: one per line; blank lines and # comments are skipped. */
export function readFormulas(input) {
  const lines = toText(input).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  if (!lines.length) throw fail("BAD_INPUT", "There's no formula to draw.", "Type one formula per line, such as sin(x) or x^2 - 1.");
  if (lines.length > SERIES.length) throw fail("BAD_INPUT", `That's ${lines.length} formulas; a graph stays readable with up to ${SERIES.length}.`, "Remove some lines.");
  return lines.map((src, k) => {
    try {
      return { src, label: normalize(src).trim(), f: compile(src) };
    } catch (e) {
      if (lines.length > 1 && e.code) e.message = `Line ${k + 1}: ${e.message}`;
      throw e;
    }
  });
}

function checkRange(from, to) {
  if (!fin(from) || !fin(to)) throw fail("BAD_PARAM", "The x range needs two numbers.");
  if (from >= to) throw fail("BAD_PARAM", `"x from" (${from}) must be less than "x to" (${to}).`, "Swap them.");
}

/** n+1 evenly spaced samples from `from` to `to`; non-finite values become NaN. */
export function sample(f, from, to, n) {
  const xs = new Float64Array(n + 1);
  const ys = new Float64Array(n + 1);
  for (let i = 0; i <= n; i++) {
    const x = i === n ? to : from + ((to - from) * i) / n;
    const y = f(x);
    xs[i] = x;
    ys[i] = fin(y) ? y : NaN;
  }
  return { xs, ys };
}

const quantile = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))];

/**
 * A y range that shows the shape: the full range of the values, unless the
 * ends run away (tan x, 1/x, e^x), when it stops a little past the bulk.
 */
export function autoRange(values) {
  const v = values.filter(fin).sort((a, b) => a - b);
  if (!v.length) return null;
  const [min, max] = [v[0], v.at(-1)];
  const [p5, p95] = [quantile(v, 0.05), quantile(v, 0.95)];
  const spread = p95 - p5;
  let lo = Math.max(min, p5 - spread * 0.6);
  let hi = Math.min(max, p95 + spread * 0.6);
  if (hi - lo < 1e-9 * Math.max(1, Math.abs(hi))) {
    const pad = Math.abs(hi) > 0 ? Math.abs(hi) * 0.5 : 1;
    return [lo - pad, hi + pad];
  }
  // Pull in the x axis when it's nearly in view anyway.
  if (lo > 0 && lo < (hi - lo) * 0.25) lo = 0;
  if (hi < 0 && -hi < (hi - lo) * 0.25) hi = 0;
  const pad = (hi - lo) * 0.05;
  return [lo - pad, hi + pad];
}

/** Ticks at 1/2/5 × 10^k inside [lo, hi] (no forced 0, unlike the bar chart). */
export function ticks(lo, hi, count = 8) {
  const raw = (hi - lo) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  const out = [];
  for (let t = Math.ceil(lo / step - 1e-9) * step; t <= hi + step * 1e-9; t += step) out.push(Math.abs(t) < step * 1e-9 ? 0 : Number(t.toPrecision(12)));
  return out;
}

const fmt = (n) => {
  if (n === 0) return "0";
  const a = Math.abs(n);
  if (a >= 1e6 || a < 1e-4) return n.toExponential(1).replace("e+", "e");
  return String(Number(n.toPrecision(6))).replace("-", "−");
};

/**
 * Is f continuous between (x0, y0) and (x1, y1)? Halve the gap a few times:
 * a real jump stays big however small the step, a steep curve doesn't.
 */
function continuous(f, x0, y0, x1, y1, limit, depth = 10) {
  if (Math.abs(y1 - y0) <= limit) return true;
  if (depth === 0) return false;
  const xm = (x0 + x1) / 2;
  const ym = f(xm);
  if (!fin(ym)) return false;
  return continuous(f, x0, y0, xm, ym, limit, depth - 1) && continuous(f, xm, ym, x1, y1, limit, depth - 1);
}

/** Where a curve meets the edge of its domain (sqrt at 0): bisect between a finite and a missing value. */
function edge(f, xIn, xOut) {
  let [a, b] = [xIn, xOut];
  for (let i = 0; i < 40; i++) {
    const m = (a + b) / 2;
    if (fin(f(m))) a = m;
    else b = m;
  }
  const y = f(a);
  return fin(y) ? [a, y] : null;
}

/** Path pieces (arrays of [x, y]) for one formula, broken at gaps and jumps. */
export function pieces(f, { xs, ys }, yRange) {
  const limit = (yRange[1] - yRange[0]) * 0.5;
  const out = [];
  let cur = null;
  for (let i = 0; i < xs.length; i++) {
    const [x, y] = [xs[i], ys[i]];
    if (!fin(y)) {
      if (cur && i > 0) {
        const e = edge(f, xs[i - 1], x);
        if (e) cur.push(e);
      }
      cur = null;
      continue;
    }
    if (cur && !continuous(f, xs[i - 1], ys[i - 1], x, y, limit)) cur = null;
    if (!cur) {
      cur = [];
      out.push(cur);
      if (i > 0 && !fin(ys[i - 1])) {
        const e = edge(f, x, xs[i - 1]);
        if (e) cur.push(e);
      }
    }
    cur.push([x, y]);
  }
  return out.filter((p) => p.length > 1 || out.length === 1);
}

export const SIZE = { width: 760, height: 480, left: 56, right: 20, top: 20, bottom: 36 };

/** Draw the graph. Returns SVG text with data-plot (the plot box) and data-range (x0,x1,y0,y1) for the page's pointer readout. */
export function plotSvg(formulas, { from, to, yRange, title = "", points = 800 }) {
  const { width: W, height: H, left, right, bottom } = SIZE;
  const top = SIZE.top + (title ? 28 : 0) + (formulas.length > 1 ? 24 : 0);
  const box = { x: left, y: top, w: W - left - right, h: H - top - bottom };
  const [y0, y1] = yRange;
  const sx = (x) => box.x + ((x - from) / (to - from)) * box.w;
  // Clamp far-off points so the path stays small; the clip hides the overshoot.
  const sy = (y) => Math.max(box.y - box.h, Math.min(box.y + 2 * box.h, box.y + box.h - ((y - y0) / (y1 - y0)) * box.h));
  const parts = [];
  if (title) parts.push(`<text x="0" y="16" font-size="16" font-weight="600" fill="${INK.text}">${esc(title)}</text>`);
  if (formulas.length > 1) {
    let cx = 0;
    const ly = SIZE.top + (title ? 28 : 0) + 4;
    for (const [k, fm] of formulas.entries()) {
      parts.push(`<rect x="${px(cx)}" y="${ly - 2}" width="14" height="3" rx="1.5" fill="${SERIES[k]}"/><text x="${px(cx + 20)}" y="${ly}" font-size="12" fill="${INK.text}" dominant-baseline="middle">${esc(fm.label)}</text>`);
      cx += 20 + [...fm.label].length * 7 + 22;
    }
  }
  const xt = ticks(from, to, 10);
  const yt = ticks(y0, y1, 8);
  for (const t of xt) {
    parts.push(`<line x1="${px(sx(t))}" x2="${px(sx(t))}" y1="${box.y}" y2="${box.y + box.h}" stroke="${t === 0 ? INK.axis : INK.grid}"/>`);
    parts.push(`<text x="${px(sx(t))}" y="${box.y + box.h + 18}" font-size="11" fill="${INK.muted}" text-anchor="middle">${fmt(t)}</text>`);
  }
  for (const t of yt) {
    const y = box.y + box.h - ((t - y0) / (y1 - y0)) * box.h;
    parts.push(`<line x1="${box.x}" x2="${box.x + box.w}" y1="${px(y)}" y2="${px(y)}" stroke="${t === 0 ? INK.axis : INK.grid}"/>`);
    parts.push(`<text x="${box.x - 8}" y="${px(y)}" font-size="11" fill="${INK.muted}" text-anchor="end" dominant-baseline="middle">${fmt(t)}</text>`);
  }
  parts.push(`<rect x="${box.x}" y="${box.y}" width="${box.w}" height="${box.h}" fill="none" stroke="${INK.frame}"/>`);
  parts.push(`<clipPath id="plot-area"><rect x="${box.x}" y="${box.y}" width="${box.w}" height="${box.h}"/></clipPath>`);
  const lines = formulas.map((fm, k) => {
    const s = sample(fm.f, from, to, points);
    const d = pieces(fm.f, s, yRange)
      .map((p) => p.map(([x, y], i) => `${i ? "L" : "M"}${px(sx(x))},${px(sy(y))}`).join(""))
      .join("");
    return `<path d="${d}" fill="none" stroke="${SERIES[k]}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"><title>${esc(`y = ${fm.label}`)}</title></path>`;
  });
  parts.push(`<g clip-path="url(#plot-area)">${lines.join("\n")}</g>`);
  const label = title || formulas.map((fm) => `y = ${fm.label}`).join(", ");
  const desc = `Graph of ${formulas.map((fm) => `y = ${fm.label}`).join(", ")} for x from ${fmt(from)} to ${fmt(to)}.`;
  const PAD = 16;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W + 2 * PAD}" height="${H + 2 * PAD}" viewBox="0 0 ${W + 2 * PAD} ${H + 2 * PAD}" role="img" aria-label="${esc(label)}" font-family="${FONT}"` +
    ` data-plot="${box.x + PAD},${box.y + PAD},${box.w},${box.h}" data-range="${from},${to},${y0},${y1}">\n` +
    `<title>${esc(label)}</title><desc>${esc(desc)}</desc>\n` +
    `<rect width="100%" height="100%" fill="${INK.surface}"/>\n<g transform="translate(${PAD} ${PAD})">\n${parts.join("\n")}\n</g>\n</svg>\n`
  );
}

const num = (v) => (fin(v) ? String(Number(v.toPrecision(12))) : "");
const csvCell = (s) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

/** The y range for these params: the typed bounds, else automatic from the samples. */
export function yRangeFor(formulas, { from, to, yMin = "", yMax = "", points = 800 }) {
  const parse = (s, name) => {
    if (String(s).trim() === "") return null;
    const n = Number(s);
    if (!fin(n)) throw fail("BAD_PARAM", `"${name}" must be a number, or empty for automatic.`);
    return n;
  };
  const lo = parse(yMin, "y from");
  const hi = parse(yMax, "y to");
  if (lo !== null && hi !== null) {
    if (lo >= hi) throw fail("BAD_PARAM", `"y from" (${lo}) must be less than "y to" (${hi}).`);
    return [lo, hi];
  }
  const auto = autoRange(formulas.flatMap((fm) => [...sample(fm.f, from, to, Math.min(points, 2000)).ys]));
  if (!auto) throw fail("BAD_INPUT", `None of the formulas has a value for x from ${from} to ${to}.`, "Try another x range, e.g. sqrt(x) needs x ≥ 0.");
  const [a, b] = [lo ?? auto[0], hi ?? auto[1]];
  if (a >= b) throw fail("BAD_PARAM", `The y range ${a} to ${b} is empty.`, "Leave both y bounds empty, or set both.");
  return [a, b];
}

export function run(input, params = {}) {
  const { from = -10, to = 10, format = "svg", points = 800, title = "" } = params;
  checkRange(from, to);
  const formulas = readFormulas(input);
  if (format === "csv") {
    const cols = formulas.map((fm) => sample(fm.f, from, to, points).ys);
    const xs = sample(() => 0, from, to, points).xs;
    const head = ["x", ...formulas.map((fm) => csvCell(fm.label))].join(",");
    return [head, ...[...xs].map((x, i) => [num(x), ...cols.map((c) => num(c[i]))].join(","))].join("\n") + "\n";
  }
  const yRange = yRangeFor(formulas, params);
  return plotSvg(formulas, { from, to, yRange, title, points });
}
