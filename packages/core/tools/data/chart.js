// data.chart — bar and line charts from CSV, as a standalone SVG.
// Follows the dataviz method: categorical slots in fixed order (validated
// palette, light surface), thin marks, hairline grid, legend for 2+ series,
// direct labels for few series, <title> on every mark for hover.
import { fail } from "../../errors.js";
import { readTable, columnIndex, toNumber, delimiterParam } from "./csv.js";

export const manifest = {
  id: "data.chart",
  title: "Chart maker",
  description: "Make a clean bar or line chart from CSV columns and download it as SVG.",
  category: "data",
  tags: ["chart", "graph", "plot", "bar", "line", "visualize", "svg", "csv", "dashboard"],
  input: { type: "csv" },
  output: { type: "text" },
  params: {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["bar", "line"], default: "bar", description: "Chart" },
      x: { type: "string", default: "", description: "Labels column", placeholder: "first column" },
      y: { type: "string", default: "", description: "Value columns", placeholder: "all number columns" },
      aggregate: { type: "string", enum: ["none", "sum", "mean", "count"], default: "none", description: "Combine repeats" },
      sort: { type: "string", enum: ["none", "desc", "asc"], default: "none", description: "Sort bars" },
      title: { type: "string", default: "", description: "Title" },
      delimiter: delimiterParam,
    },
  },
  limits: { desktopMB: 50, mobileMB: 10 },
  runtimes: ["browser", "node"],
  examples: ['data chart --x month --y "sales, costs" line', "data chart --x region --y revenue --aggregate sum --sort desc"],
};

// Reference categorical palette (light), fixed order. Validated: CVD ΔE ≥ 11.8 adjacent.
export const SERIES = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"];
const INK = { text: "#191919", muted: "#666666", grid: "#e6e6e6", axis: "#bdbdbd", surface: "#ffffff" };
const FONT = "system-ui, -apple-system, 'Segoe UI', sans-serif";

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const full = new Intl.NumberFormat("en", { maximumFractionDigits: 2 });
const fmt = (n) => (Math.abs(n) >= 10000 ? compact.format(n) : full.format(n));
const px = (n) => Math.round(n * 10) / 10;

/** "Nice" axis: ticks at 1/2/5 × 10^k covering [min, max], always including 0. */
export function niceTicks(min, max, count = 5) {
  const lo = Math.min(0, min);
  const hi = Math.max(0, max);
  if (lo === hi) return [0, 1];
  const raw = (hi - lo) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  const ticks = [];
  for (let t = Math.floor(lo / step) * step; t <= hi + step * 1e-9; t += step) ticks.push(Number(t.toPrecision(12)));
  if (ticks.at(-1) < hi) ticks.push(Number((ticks.at(-1) + step).toPrecision(12)));
  return ticks;
}

/** Pick columns and build { labels, series: [{ name, values }] }. */
export function chartData(head, rows, { x = "", y = "", aggregate = "none", sort = "none", kind = "bar" } = {}) {
  const xi = x ? columnIndex(head, x, "labels column") : 0;
  let yi = y
    ? y.split(",").map((s) => s.trim()).filter(Boolean).map((name) => columnIndex(head, name, "value column"))
    : head.map((_, j) => j).filter((j) => j !== xi && rows.some((r) => r[j].trim() !== "") && rows.every((r) => r[j].trim() === "" || !Number.isNaN(toNumber(r[j]))));
  if (aggregate === "count") yi = [-1];
  if (!yi.length) throw fail("BAD_PARAM", "There's no number column to chart.", `Choose value columns, e.g. --y ${head.filter((_, j) => j !== xi)[0] ?? "amount"}, or use --aggregate count.`);
  if (yi.length > SERIES.length) {
    throw fail("BAD_PARAM", `That's ${yi.length} series; a chart stays readable with up to ${SERIES.length}.`, "Pick fewer value columns with --y.");
  }

  // Group rows by label, keeping first-seen order.
  const groups = new Map();
  for (const r of rows) {
    const key = r[xi].trim();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const combine = (vals) => {
    const nums = vals.filter((v) => !Number.isNaN(v));
    if (!nums.length) return NaN;
    if (aggregate === "mean") return nums.reduce((a, b) => a + b, 0) / nums.length;
    return nums.reduce((a, b) => a + b, 0); // sum (and "none" with repeats)
  };
  let labels;
  let series;
  if (aggregate === "none" && groups.size === rows.length) {
    labels = rows.map((r) => r[xi]);
    series = yi.map((j) => ({ name: head[j], values: rows.map((r) => toNumber(r[j])) }));
  } else {
    labels = [...groups.keys()];
    series = yi.map((j) => ({
      name: j < 0 ? "Count" : head[j],
      values: [...groups.values()].map((g) => (j < 0 ? g.length : combine(g.map((r) => toNumber(r[j]))))),
    }));
  }

  // Line charts over numbers or ISO dates run in x order.
  const order = labels.map((_, i) => i);
  if (kind === "line") {
    const allNum = labels.every((l) => !Number.isNaN(toNumber(l)));
    const allIso = labels.every((l) => /^\d{4}-\d{2}(-\d{2})?/.test(l));
    if (allNum) order.sort((a, b) => toNumber(labels[a]) - toNumber(labels[b]));
    else if (allIso) order.sort((a, b) => (labels[a] < labels[b] ? -1 : labels[a] > labels[b] ? 1 : 0));
  } else if (sort !== "none") {
    const by = series[0].values;
    order.sort((a, b) => (sort === "desc" ? by[b] - by[a] : by[a] - by[b]) || a - b);
  }
  return {
    labels: order.map((i) => labels[i]),
    series: series.map((s) => ({ ...s, values: order.map((i) => s.values[i]) })),
    xName: head[xi],
  };
}

const text = (x, y, s, { size = 12, fill = INK.muted, anchor = "start", weight = 400, baseline = "middle" } = {}) =>
  `<text x="${px(x)}" y="${px(y)}" font-size="${size}" fill="${fill}" text-anchor="${anchor}" dominant-baseline="${baseline}" font-weight="${weight}">${esc(s)}</text>`;

/** Rounded data-end, square at the baseline (horizontal bar growing right, or left for negatives). */
function hbar(x0, x1, y, h) {
  const r = Math.min(4, Math.abs(x1 - x0) / 2, h / 2);
  if (x1 >= x0) return `M${px(x0)},${px(y)}H${px(x1 - r)}Q${px(x1)},${px(y)} ${px(x1)},${px(y + r)}V${px(y + h - r)}Q${px(x1)},${px(y + h)} ${px(x1 - r)},${px(y + h)}H${px(x0)}Z`;
  return `M${px(x0)},${px(y)}H${px(x1 + r)}Q${px(x1)},${px(y)} ${px(x1)},${px(y + r)}V${px(y + h - r)}Q${px(x1)},${px(y + h)} ${px(x1 + r)},${px(y + h)}H${px(x0)}Z`;
}

const textWidth = (s, size = 12) => [...String(s)].length * size * 0.56;

function legend(series, x, y) {
  if (series.length < 2) return { svg: "", height: 0 };
  let cx = x;
  const items = series.map((s, i) => {
    const out = `<rect x="${px(cx)}" y="${px(y - 5)}" width="10" height="10" rx="2" fill="${SERIES[i]}"/>` + text(cx + 16, y, s.name, { fill: INK.text });
    cx += 16 + textWidth(s.name) + 20;
    return out;
  });
  return { svg: `<g aria-label="Legend">${items.join("")}</g>`, height: 24 };
}

const PAD = 16;

function frame(width, height, title, body, desc) {
  const W = width + 2 * PAD;
  const H = height + 2 * PAD;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title || "Chart")}" font-family="${FONT}">\n` +
    `<title>${esc(title || "Chart")}</title><desc>${esc(desc)}</desc>\n` +
    `<rect width="100%" height="100%" fill="${INK.surface}"/>\n<g transform="translate(${PAD} ${PAD})">\n${body}\n</g>\n</svg>\n`
  );
}

export function barChart({ labels, series }, { title = "", width = 760 } = {}) {
  const n = series.length;
  const barH = Math.min(24, Math.max(8, 36 / n));
  const band = n * barH + (n - 1) * 2 + 14; // 2px gap between a group's bars, air between groups
  const labelW = Math.min(200, Math.max(40, ...labels.map((l) => textWidth(l))) + 12);
  const top = (title ? 40 : 12) + (n > 1 ? 24 : 0);
  const plot = { x: labelW, y: top + 18, w: width - labelW - 64 };
  const height = plot.y + labels.length * band + 12;
  const vals = series.flatMap((s) => s.values).filter((v) => !Number.isNaN(v));
  const ticks = niceTicks(Math.min(0, ...vals), Math.max(0, ...vals));
  const [t0, t1] = [ticks[0], ticks.at(-1)];
  const sx = (v) => plot.x + ((v - t0) / (t1 - t0)) * plot.w;
  const parts = [];
  if (title) parts.push(text(0, 18, title, { size: 16, fill: INK.text, weight: 600 }));
  parts.push(legend(series, 0, (title ? 40 : 12) + 6).svg);
  for (const t of ticks) {
    parts.push(`<line x1="${px(sx(t))}" x2="${px(sx(t))}" y1="${plot.y - 4}" y2="${height - 12}" stroke="${t === 0 ? INK.axis : INK.grid}" stroke-width="1"/>`);
    parts.push(text(sx(t), plot.y - 12, fmt(t), { anchor: "middle", size: 11 }));
  }
  labels.forEach((label, i) => {
    const y0 = plot.y + i * band + 7;
    parts.push(text(labelW - 10, y0 + (band - 14) / 2, label.length > 30 ? label.slice(0, 29) + "…" : label, { anchor: "end", fill: INK.text }));
    series.forEach((s, k) => {
      const v = s.values[i];
      if (Number.isNaN(v)) return;
      const y = y0 + k * (barH + 2);
      parts.push(`<path d="${hbar(sx(0), sx(v), y, barH)}" fill="${SERIES[k]}"><title>${esc(`${label} · ${s.name}: ${full.format(v)}`)}</title></path>`);
      if (labels.length * n <= 40) parts.push(text(v >= 0 ? sx(v) + 6 : sx(v) - 6, y + barH / 2, fmt(v), { anchor: v >= 0 ? "start" : "end", size: 11, fill: INK.text }));
    });
  });
  return frame(width, height, title, parts.join("\n"), `Bar chart of ${series.map((s) => s.name).join(", ")} by ${labels.length} categories.`);
}

export function lineChart({ labels, series }, { title = "", width = 760, height = 420 } = {}) {
  const n = series.length;
  const direct = n <= 4;
  const lastValue = (s) => s.values.findLast((v) => !Number.isNaN(v)) ?? 0;
  const endW = direct ? Math.min(180, Math.max(...series.map((s) => textWidth(`${s.name} ${fmt(lastValue(s))}`, 11))) + 18) : 16;
  const vals = series.flatMap((s) => s.values).filter((v) => !Number.isNaN(v));
  const ticks = niceTicks(Math.min(...vals), Math.max(...vals));
  const tickW = Math.max(...ticks.map((t) => textWidth(fmt(t), 11))) + 10;
  const top = (title ? 40 : 12) + (n > 1 ? 24 : 0) + 8;
  const plot = { x: tickW, y: top, w: width - tickW - endW, h: height - top - 40 };
  const [t0, t1] = [ticks[0], ticks.at(-1)];
  const sy = (v) => plot.y + plot.h - ((v - t0) / (t1 - t0)) * plot.h;
  const sx = (i) => plot.x + (labels.length === 1 ? plot.w / 2 : (i / (labels.length - 1)) * plot.w);
  const parts = [];
  if (title) parts.push(text(0, 18, title, { size: 16, fill: INK.text, weight: 600 }));
  parts.push(legend(series, 0, (title ? 40 : 12) + 6).svg);
  for (const t of ticks) {
    parts.push(`<line x1="${plot.x}" x2="${plot.x + plot.w}" y1="${px(sy(t))}" y2="${px(sy(t))}" stroke="${t === 0 ? INK.axis : INK.grid}" stroke-width="1"/>`);
    parts.push(text(plot.x - 8, sy(t), fmt(t), { anchor: "end", size: 11 }));
  }
  // x labels: as many as fit
  const every = Math.max(1, Math.ceil((labels.length * (Math.max(...labels.map((l) => textWidth(l, 11))) + 12)) / plot.w));
  labels.forEach((l, i) => {
    if (i % every === 0 || i === labels.length - 1) parts.push(text(sx(i), plot.y + plot.h + 16, l.length > 16 ? l.slice(0, 15) + "…" : l, { anchor: "middle", size: 11 }));
  });
  const ends = [];
  series.forEach((s, k) => {
    // gaps in the data break the line rather than drawing through them
    let d = "";
    let pen = false;
    s.values.forEach((v, i) => {
      if (Number.isNaN(v)) return void (pen = false);
      d += `${pen ? "L" : "M"}${px(sx(i))},${px(sy(v))}`;
      pen = true;
    });
    parts.push(`<path d="${d}" fill="none" stroke="${SERIES[k]}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`);
    if (labels.length <= 60) {
      s.values.forEach((v, i) => {
        if (!Number.isNaN(v)) {
          parts.push(`<circle cx="${px(sx(i))}" cy="${px(sy(v))}" r="4" fill="${SERIES[k]}" stroke="${INK.surface}" stroke-width="2"><title>${esc(`${labels[i]} · ${s.name}: ${full.format(v)}`)}</title></circle>`);
        }
      });
    }
    const last = s.values.findLastIndex((v) => !Number.isNaN(v));
    if (direct && last >= 0) ends.push({ y: sy(s.values[last]), x: sx(last), name: s.name, value: s.values[last], k });
  });
  // Direct labels at the line ends, with leader lines when they'd collide.
  ends.sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) ends[i].ly = Math.max(ends[i].y, (ends[i - 1].ly ?? ends[i - 1].y) + 15);
  for (const e of ends) {
    const ly = e.ly ?? e.y;
    if (Math.abs(ly - e.y) > 1) parts.push(`<line x1="${px(e.x + 6)}" y1="${px(e.y)}" x2="${px(plot.x + plot.w + 6)}" y2="${px(ly)}" stroke="${INK.axis}" stroke-width="1"/>`);
    parts.push(text(plot.x + plot.w + 8, ly, `${e.name} ${fmt(e.value)}`, { fill: INK.text, size: 11 }));
  }
  return frame(width, height, title, parts.join("\n"), `Line chart of ${series.map((s) => s.name).join(", ")} over ${labels.length} points.`);
}

export function run(input, params = {}, ctx) {
  const { head, rows } = readTable(input, params, ctx);
  if (!rows.length) throw fail("BAD_INPUT", "The CSV has a header but no rows to chart.");
  const data = chartData(head, rows, params);
  if (data.labels.length > 500) throw fail("TOO_LARGE", `That's ${data.labels.length} points; a chart can show about 500.`, "Combine rows with --aggregate, or filter first with the CSV viewer.");
  const title = params.title || (data.series.length === 1 ? `${data.series[0].name} by ${data.xName}` : "");
  return params.kind === "line" ? lineChart(data, { title }) : barChart(data, { title });
}
