// design.contrast — WCAG 2 contrast ratio of two colours, with a passing suggestion.
import { parseColor, format, contrastRatio, rgbToOklch, oklchToRgb, over } from "./color-math.js";

export const manifest = {
  id: "design.contrast",
  title: "Contrast checker",
  description: "Check text and background colours against WCAG AA and AAA, and get the nearest colour that passes.",
  category: "design",
  tags: ["contrast", "wcag", "accessibility", "a11y", "aa", "aaa", "color", "colour", "readability"],
  input: null,
  output: { type: "json" },
  params: {
    type: "object",
    properties: {
      foreground: { type: "string", default: "#777777", description: "Text colour" },
      background: { type: "string", default: "#ffffff", description: "Background" },
    },
  },
  limits: {},
  runtimes: ["browser", "node"],
  examples: ["design contrast --foreground #777 --background white"],
};

export const LEVELS = { "AA normal": 4.5, "AA large": 3, "AAA normal": 7, "AAA large": 4.5, "UI and graphics": 3 };

/**
 * The colour closest to `fg` (same hue and chroma, lightness moved) that reaches
 * `target` against `bg`. Returns null if even black or white can't.
 */
export function suggest(fg, bg, target = 4.5) {
  if (contrastRatio(fg, bg) >= target) return fg;
  const base = rgbToOklch(fg.a < 1 ? over(fg, bg) : fg);
  let best = null;
  for (const dir of [-1, 1]) {
    // binary search the lightness between the colour and black (or white)
    let lo = base.l;
    let hi = dir < 0 ? 0 : 1;
    const at = (l) => ({ ...oklchToRgb({ ...base, l }), a: 1 });
    if (contrastRatio(at(hi), bg) < target) continue;
    for (let i = 0; i < 24; i++) {
      const mid = (lo + hi) / 2;
      if (contrastRatio(at(mid), bg) >= target) hi = mid;
      else lo = mid;
    }
    const cand = { l: hi, c: at(hi) };
    if (!best || Math.abs(cand.l - base.l) < Math.abs(best.l - base.l)) best = cand;
  }
  // Rounding to whole RGB values can land just under the target; nudge if so.
  if (!best) return null;
  let c = best.c;
  const hex = (x) => parseColor(format.hex(x));
  for (let i = 0; i < 4 && contrastRatio(hex(c), bg) < target; i++) {
    const o = rgbToOklch(c);
    c = { ...oklchToRgb({ ...o, l: o.l + (o.l < rgbToOklch(bg).l ? -0.004 : 0.004) }), a: 1 };
  }
  return hex(c);
}

export function run(_input, { foreground = "#777777", background = "#ffffff" } = {}) {
  const fg = parseColor(foreground);
  const bg = parseColor(background);
  const ratio = contrastRatio(fg, bg);
  const passes = Object.fromEntries(Object.entries(LEVELS).map(([k, min]) => [k, ratio >= min]));
  const fix = (t) => (ratio >= t ? null : suggest(fg, bg, t));
  return {
    foreground: format.hex(fg),
    background: format.hex(bg),
    ratio: Math.floor(ratio * 100) / 100, // floor: never round a fail up to a pass
    passes,
    suggestions: { "AA normal": fix(4.5) && format.hex(fix(4.5)), "AAA normal": fix(7) && format.hex(fix(7)) },
  };
}
