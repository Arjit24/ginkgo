// design.shadow — layered, natural-looking CSS box shadows.
import { parseColor } from "./color-math.js";

export const manifest = {
  id: "design.shadow",
  title: "Shadow generator",
  description: "Make CSS box shadows, including soft layered ones that look natural, with a live preview.",
  category: "design",
  tags: ["shadow", "box-shadow", "css", "elevation", "drop shadow", "depth"],
  input: null,
  output: { type: "text" },
  params: {
    type: "object",
    properties: {
      x: { type: "integer", minimum: -200, maximum: 200, default: 0, description: "X offset" },
      y: { type: "integer", minimum: -200, maximum: 200, default: 8, description: "Y offset" },
      blur: { type: "integer", minimum: 0, maximum: 400, default: 24, description: "Blur" },
      spread: { type: "integer", minimum: -200, maximum: 200, default: 0, description: "Spread" },
      color: { type: "string", default: "#000000", description: "Colour" },
      opacity: { type: "integer", minimum: 0, maximum: 100, default: 20, description: "Opacity %" },
      layers: { type: "integer", minimum: 1, maximum: 6, default: 3, description: "Layers" },
      inset: { type: "boolean", default: false, description: "Inset" },
    },
  },
  limits: {},
  runtimes: ["browser", "node"],
  examples: ["design shadow --layers 4", "design shadow --y 2 --blur 4 --layers 1"],
};

const r3 = (n) => Number(n.toFixed(3));

/** The shadow value, without "box-shadow:". */
export function shadow({ x = 0, y = 8, blur = 24, spread = 0, color = "#000000", opacity = 20, layers = 3, inset = false }) {
  const c = parseColor(color);
  const rgb = `${Math.round(c.r)} ${Math.round(c.g)} ${Math.round(c.b)}`;
  // Each layer doubles the distance and blur of the one before; together they add
  // up to the full offset/blur and the chosen opacity.
  const total = 2 ** layers - 1;
  return Array.from({ length: layers }, (_, i) => {
    const f = 2 ** i / total;
    const parts = [inset ? "inset" : "", `${r3(x * f)}px`, `${r3(y * f)}px`, `${r3(blur * f)}px`, spread ? `${r3(spread * f)}px` : "", `rgb(${rgb} / ${r3((opacity / 100) * (layers === 1 ? 1 : 1.6 / layers))})`];
    return parts.filter(Boolean).join(" ");
  }).join(",\n    ");
}

export const run = (_input, params) => `box-shadow: ${shadow(params)};`;
