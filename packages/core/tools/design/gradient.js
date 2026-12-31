// design.gradient — CSS gradients from a list of colours.
import { fail } from "../../errors.js";
import { parseColor, splitList } from "./color-math.js";

export const manifest = {
  id: "design.gradient",
  title: "Gradient generator",
  description: "Build linear, radial and conic CSS gradients from your colours, with a live preview.",
  category: "design",
  tags: ["gradient", "css", "background", "linear", "radial", "conic", "color", "colour"],
  input: null,
  output: { type: "text" },
  params: {
    type: "object",
    properties: {
      colors: { type: "string", default: "#e3261b, #f5a623, #1f4fbf", description: "Colours", placeholder: "red, #f5a623 40%, blue" },
      kind: { type: "string", enum: ["linear", "radial", "conic"], default: "linear", description: "Type" },
      angle: { type: "integer", minimum: 0, maximum: 360, default: 90, description: "Angle" },
      repeating: { type: "boolean", default: false, description: "Repeat" },
    },
  },
  limits: {},
  runtimes: ["browser", "node"],
  examples: ['design gradient --colors "red, blue" --angle 45', "design gradient radial"],
};

/** "red 10%, blue" → validated stops, each "colour [position]". */
export function stops(list) {
  const items = splitList(list);
  if (items.length < 2) throw fail("BAD_PARAM", "A gradient needs at least two colours.", "Separate them with commas: red, blue.");
  return items.map((item) => {
    const m = /^(.*?)(\s+-?[\d.]+(?:%|px|deg)?){0,2}$/.exec(item);
    const color = m[1] || item;
    parseColor(color); // throws a readable error
    return item;
  });
}

/** The gradient value, without "background:". */
export function gradient({ colors, kind = "linear", angle = 90, repeating = false }) {
  const list = stops(colors).join(", ");
  const fn = `${repeating ? "repeating-" : ""}${kind}-gradient`;
  if (kind === "linear") return `${fn}(${angle}deg, ${list})`;
  if (kind === "conic") return `${fn}(from ${angle}deg, ${list})`;
  return `${fn}(circle, ${list})`;
}

export const run = (_input, params) => `background: ${gradient(params)};`;
