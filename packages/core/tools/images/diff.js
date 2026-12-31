// images.diff — compare two images; the changed pixels are drawn in red.
import { fail } from "../../errors.js";
import { decodeImage } from "./codec.js";
import { encodePng } from "./png.js";
import { diff } from "./pixels.js";

export const manifest = {
  id: "images.diff",
  title: "Compare images",
  description: "Find what changed between two images, such as two screenshots or versions of a design.",
  category: "images",
  tags: ["diff", "compare", "difference", "changes", "screenshot", "visual", "regression", "before after"],
  input: { type: "image", multiple: true, min: 2, max: 2 },
  output: { type: "image" },
  params: {
    type: "object",
    properties: {
      tolerance: { type: "integer", minimum: 0, maximum: 100, default: 10, description: "How different a pixel must be to count, in percent" },
    },
  },
  limits: { desktopMB: 100, mobileMB: 30 },
  runtimes: ["browser", "node"],
  examples: ["images diff before.png after.png", "images diff a.png b.png --tolerance 0"],
};

/** The comparison's numbers, as stored in the result PNG's "Comparison" note. */
export async function compare(inputs, { tolerance = 10 } = {}, ctx) {
  if (!Array.isArray(inputs) || inputs.length !== 2) throw fail("BAD_INPUT", "Give two images: the first (before) and the second (after).");
  const a = await decodeImage(inputs[0], ctx);
  const b = await decodeImage(inputs[1], ctx);
  ctx?.progress?.(0.4);
  const d = diff(a, b, { threshold: tolerance / 100 });
  const report = {
    same: d.changed === 0,
    changedPixels: d.changed,
    totalPixels: d.total,
    percent: +(d.ratio * 100).toFixed(3),
    area: d.bounds,
    sizes: { first: [a.width, a.height], second: [b.width, b.height] },
  };
  return { d, report };
}

export async function run(inputs, p, ctx) {
  const { d, report } = await compare(inputs, p, ctx);
  return encodePng(d.overlay, { text: { Comparison: JSON.stringify(report) } });
}
