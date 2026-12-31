// Colour parsing, conversion and contrast. Shared by the design tools.
// Colours are { r, g, b, a } with r/g/b in 0–255 (may be fractional) and a in 0–1.
import { fail } from "../../errors.js";

// CSS named colours (CSS Color 4).
const NAMED_SRC =
  "aliceblue:f0f8ff antiquewhite:faebd7 aqua:00ffff aquamarine:7fffd4 azure:f0ffff beige:f5f5dc bisque:ffe4c4 black:000000 " +
  "blanchedalmond:ffebcd blue:0000ff blueviolet:8a2be2 brown:a52a2a burlywood:deb887 cadetblue:5f9ea0 chartreuse:7fff00 " +
  "chocolate:d2691e coral:ff7f50 cornflowerblue:6495ed cornsilk:fff8dc crimson:dc143c cyan:00ffff darkblue:00008b " +
  "darkcyan:008b8b darkgoldenrod:b8860b darkgray:a9a9a9 darkgreen:006400 darkgrey:a9a9a9 darkkhaki:bdb76b darkmagenta:8b008b " +
  "darkolivegreen:556b2f darkorange:ff8c00 darkorchid:9932cc darkred:8b0000 darksalmon:e9967a darkseagreen:8fbc8f " +
  "darkslateblue:483d8b darkslategray:2f4f4f darkslategrey:2f4f4f darkturquoise:00ced1 darkviolet:9400d3 deeppink:ff1493 " +
  "deepskyblue:00bfff dimgray:696969 dimgrey:696969 dodgerblue:1e90ff firebrick:b22222 floralwhite:fffaf0 forestgreen:228b22 " +
  "fuchsia:ff00ff gainsboro:dcdcdc ghostwhite:f8f8ff gold:ffd700 goldenrod:daa520 gray:808080 green:008000 greenyellow:adff2f " +
  "grey:808080 honeydew:f0fff0 hotpink:ff69b4 indianred:cd5c5c indigo:4b0082 ivory:fffff0 khaki:f0e68c lavender:e6e6fa " +
  "lavenderblush:fff0f5 lawngreen:7cfc00 lemonchiffon:fffacd lightblue:add8e6 lightcoral:f08080 lightcyan:e0ffff " +
  "lightgoldenrodyellow:fafad2 lightgray:d3d3d3 lightgreen:90ee90 lightgrey:d3d3d3 lightpink:ffb6c1 lightsalmon:ffa07a " +
  "lightseagreen:20b2aa lightskyblue:87cefa lightslategray:778899 lightslategrey:778899 lightsteelblue:b0c4de lightyellow:ffffe0 " +
  "lime:00ff00 limegreen:32cd32 linen:faf0e6 magenta:ff00ff maroon:800000 mediumaquamarine:66cdaa mediumblue:0000cd " +
  "mediumorchid:ba55d3 mediumpurple:9370db mediumseagreen:3cb371 mediumslateblue:7b68ee mediumspringgreen:00fa9a " +
  "mediumturquoise:48d1cc mediumvioletred:c71585 midnightblue:191970 mintcream:f5fffa mistyrose:ffe4e1 moccasin:ffe4b5 " +
  "navajowhite:ffdead navy:000080 oldlace:fdf5e6 olive:808000 olivedrab:6b8e23 orange:ffa500 orangered:ff4500 orchid:da70d6 " +
  "palegoldenrod:eee8aa palegreen:98fb98 paleturquoise:afeeee palevioletred:db7093 papayawhip:ffefd5 peachpuff:ffdab9 " +
  "peru:cd853f pink:ffc0cb plum:dda0dd powderblue:b0e0e6 purple:800080 rebeccapurple:663399 red:ff0000 rosybrown:bc8f8f " +
  "royalblue:4169e1 saddlebrown:8b4513 salmon:fa8072 sandybrown:f4a460 seagreen:2e8b57 seashell:fff5ee sienna:a0522d " +
  "silver:c0c0c0 skyblue:87ceeb slateblue:6a5acd slategray:708090 slategrey:708090 snow:fffafa springgreen:00ff7f " +
  "steelblue:4682b4 tan:d2b48c teal:008080 thistle:d8bfd8 tomato:ff6347 turquoise:40e0d0 violet:ee82ee wheat:f5deb3 " +
  "white:ffffff whitesmoke:f5f5f5 yellow:ffff00 yellowgreen:9acd32";
export const NAMED = Object.freeze(Object.fromEntries(NAMED_SRC.split(" ").map((p) => p.split(":"))));

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const round = (x, d = 0) => Number(x.toFixed(d)); // Number() drops trailing zeros

function num(token, scale) {
  // "50%" → fraction of `scale`; "none" → 0
  if (token === "none") return 0;
  const pct = token.endsWith("%");
  const n = parseFloat(token);
  if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?%?$/i.test(token) || Number.isNaN(n)) throw 0;
  return pct ? (n / 100) * scale : n;
}

function hue(token) {
  const m = /^([+-]?[\d.]+)(deg|grad|rad|turn)?$/i.exec(token);
  if (!m) throw 0;
  const n = parseFloat(m[1]);
  const unit = (m[2] ?? "deg").toLowerCase();
  return { deg: n, grad: n * 0.9, rad: (n * 180) / Math.PI, turn: n * 360 }[unit];
}

function hexToRgb(hex) {
  let h = hex.slice(1);
  if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join("");
  const v = parseInt(h, 16);
  if (h.length === 6) return { r: (v >> 16) & 255, g: (v >> 8) & 255, b: v & 255, a: 1 };
  return { r: (v >>> 24) & 255, g: (v >> 16) & 255, b: (v >> 8) & 255, a: (v & 255) / 255 };
}

export function hslToRgb(h, s, l) {
  h = ((h % 360) + 360) % 360;
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return { r: f(0) * 255, g: f(8) * 255, b: f(4) * 255 };
}

export function rgbToHsl({ r, g, b }) {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (!d) return { h: 0, s: 0, l };
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: (h * 60 + 360) % 360, s, l };
}

// sRGB ↔ OKLab (Björn Ottosson)
const toLinear = (c) => ((c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const fromLinear = (c) => 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

export function rgbToOklch({ r, g, b }) {
  const [lr, lg, lb] = [r, g, b].map(toLinear);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const C = Math.hypot(A, B);
  return { l: L, c: C, h: C < 1e-4 ? 0 : ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360 };
}

export function oklchToRgb({ l: L, c: C, h: H }) {
  const A = C * Math.cos((H * Math.PI) / 180);
  const B = C * Math.sin((H * Math.PI) / 180);
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
  return {
    r: clamp(fromLinear(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s), 0, 255),
    g: clamp(fromLinear(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s), 0, 255),
    b: clamp(fromLinear(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s), 0, 255),
  };
}

/** Parse any common CSS colour. Throws BAD_INPUT with a hint. */
export function parseColor(input) {
  const s = String(input).trim().toLowerCase();
  const bad = () =>
    fail("BAD_INPUT", `"${String(input).trim().slice(0, 40)}" isn't a colour I can read.`, "Try #e3261b, rgb(227 38 27), hsl(3 79% 50%), oklch(60% 0.2 30) or a name like tomato.");
  if (!s) throw bad();
  if (s === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  if (NAMED[s]) return hexToRgb("#" + NAMED[s]);
  if (/^#?([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(s)) return hexToRgb(s.startsWith("#") ? s : "#" + s);
  const m = /^(rgba?|hsla?|hwb|oklch)\(\s*([^)]*)\)$/.exec(s);
  if (!m) throw bad();
  try {
    const [main, alphaPart] = m[2].includes("/") ? m[2].split("/") : [m[2], undefined];
    let parts = main.split(/[\s,]+/).filter(Boolean);
    let alpha = alphaPart;
    if (alpha === undefined && parts.length === 4) alpha = parts.pop();
    if (parts.length !== 3) throw 0;
    const a = alpha === undefined ? 1 : clamp(num(alpha.trim(), 1), 0, 1);
    const fn = m[1];
    if (fn.startsWith("rgb")) {
      const [r, g, b] = parts.map((p) => clamp(num(p, 255), 0, 255));
      return { r, g, b, a };
    }
    if (fn.startsWith("hsl")) {
      const rgb = hslToRgb(hue(parts[0]), clamp(num(parts[1].endsWith("%") ? parts[1] : parts[1] + "%", 1), 0, 1), clamp(num(parts[2].endsWith("%") ? parts[2] : parts[2] + "%", 1), 0, 1));
      return { ...rgb, a };
    }
    if (fn === "hwb") {
      let w = clamp(num(parts[1], 1) / (parts[1].endsWith("%") ? 1 : 100), 0, 1);
      let bl = clamp(num(parts[2], 1) / (parts[2].endsWith("%") ? 1 : 100), 0, 1);
      if (w + bl >= 1) return { r: (w / (w + bl)) * 255, g: (w / (w + bl)) * 255, b: (w / (w + bl)) * 255, a };
      const base = hslToRgb(hue(parts[0]), 1, 0.5);
      const f = (c) => (c / 255) * (1 - w - bl) * 255 + w * 255;
      return { r: f(base.r), g: f(base.g), b: f(base.b), a };
    }
    // oklch(L C H): L as 0–1 or %, C as number or % of 0.4
    const L = clamp(parts[0].endsWith("%") ? num(parts[0], 1) : num(parts[0], 1), 0, 1);
    const C = Math.max(0, parts[1].endsWith("%") ? num(parts[1], 0.4) : num(parts[1], 1));
    return { ...oklchToRgb({ l: L, c: C, h: hue(parts[2]) }), a };
  } catch (e) {
    if (e?.code) throw e;
    throw bad();
  }
}

const hex2 = (n) => Math.round(clamp(n, 0, 255)).toString(16).padStart(2, "0");

export const format = {
  hex: (c) => `#${hex2(c.r)}${hex2(c.g)}${hex2(c.b)}${c.a < 1 ? hex2(c.a * 255) : ""}`,
  rgb: (c) => `rgb(${Math.round(c.r)} ${Math.round(c.g)} ${Math.round(c.b)}${c.a < 1 ? ` / ${round(c.a, 3)}` : ""})`,
  hsl: (c) => {
    const { h, s, l } = rgbToHsl(c);
    return `hsl(${round(h, 1) % 360} ${round(s * 100, 1)}% ${round(l * 100, 1)}%${c.a < 1 ? ` / ${round(c.a, 3)}` : ""})`;
  },
  oklch: (c) => {
    const { l, c: ch, h } = rgbToOklch(c);
    return `oklch(${round(l * 100, 1)}% ${round(ch, 3)} ${round(h, 1) % 360}${c.a < 1 ? ` / ${round(c.a, 3)}` : ""})`;
  },
  name: (c) => {
    const hx = format.hex({ ...c, a: 1 }).slice(1);
    return c.a === 1 ? (Object.entries(NAMED).find(([, v]) => v === hx)?.[0] ?? "") : "";
  },
};

/** WCAG 2 relative luminance. */
export function luminance({ r, g, b }) {
  const [R, G, B] = [r, g, b].map(toLinear);
  return 0.2126 * R + 0.7152 * G + 0.0722 * B;
}

/** Paint `fg` (maybe translucent) over an opaque `bg`. */
export const over = (fg, bg) => ({
  r: fg.r * fg.a + bg.r * (1 - fg.a),
  g: fg.g * fg.a + bg.g * (1 - fg.a),
  b: fg.b * fg.a + bg.b * (1 - fg.a),
  a: 1,
});

/** WCAG 2 contrast ratio, 1–21. A translucent background is put over white first. */
export function contrastRatio(fg, bg) {
  const base = bg.a < 1 ? over(bg, { r: 255, g: 255, b: 255, a: 1 }) : bg;
  const top = fg.a < 1 ? over(fg, base) : fg;
  const [hi, lo] = [luminance(top), luminance(base)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Split "red, rgb(1 2 3) 40%, blue" on commas outside brackets. */
export function splitList(s) {
  const out = [];
  let depth = 0;
  let cur = "";
  for (const ch of String(s)) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) (out.push(cur.trim()), (cur = ""));
    else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
