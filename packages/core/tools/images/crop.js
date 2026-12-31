// images.crop — keep a rectangle of the image.
import { transform, FORMAT_PARAM, QUALITY_PARAM, LIMITS } from "./codec.js";
import { crop } from "./pixels.js";

export const manifest = {
  id: "images.crop",
  title: "Crop images",
  description: "Cut an image down to the part you want, by drawing a box or typing the numbers.",
  category: "images",
  tags: ["crop", "cut", "trim", "frame", "aspect", "square"],
  input: { type: "image" },
  output: { type: "image" },
  params: {
    type: "object",
    properties: {
      x: { type: "integer", minimum: 0, default: 0, description: "Left edge, in pixels" },
      y: { type: "integer", minimum: 0, default: 0, description: "Top edge, in pixels" },
      width: { type: "integer", minimum: 0, default: 0, description: "Width (0 = to the right edge)" },
      height: { type: "integer", minimum: 0, default: 0, description: "Height (0 = to the bottom edge)" },
      format: FORMAT_PARAM,
      quality: QUALITY_PARAM,
    },
  },
  limits: LIMITS,
  runtimes: ["browser", "node"],
  examples: ["images crop photo.png --x 100 --y 50 --width 800 --height 600"],
};

export async function run(input, p, ctx) {
  return transform(input, p, ctx, (img) =>
    crop(img, p.x, p.y, p.width || img.width - p.x, p.height || img.height - p.y)
  );
}
