// images.rotate — turn by quarter turns and/or mirror.
import { fail } from "../../errors.js";
import { transform, FORMAT_PARAM, QUALITY_PARAM, LIMITS } from "./codec.js";
import { rotate, flip } from "./pixels.js";

export const manifest = {
  id: "images.rotate",
  title: "Rotate and flip",
  description: "Turn images a quarter or half turn, or mirror them left to right or top to bottom.",
  category: "images",
  tags: ["rotate", "turn", "flip", "mirror", "upside down", "sideways", "orientation"],
  input: { type: "image" },
  output: { type: "image" },
  params: {
    type: "object",
    properties: {
      angle: { type: "integer", enum: [0, 90, 180, 270], default: 90, description: "Turn clockwise by" },
      flip: { type: "string", enum: ["none", "horizontal", "vertical"], default: "none", description: "Mirror" },
      format: FORMAT_PARAM,
      quality: QUALITY_PARAM,
    },
  },
  limits: LIMITS,
  runtimes: ["browser", "node"],
  examples: ["images rotate photo.jpg 90", "images rotate --angle 0 --flip horizontal"],
};

export async function run(input, p, ctx) {
  if (!p.angle && p.flip === "none") throw fail("BAD_PARAM", "Choose an angle or a flip.");
  return transform(input, p, ctx, (img) => {
    let out = p.angle ? rotate(img, p.angle) : img;
    if (p.flip !== "none") out = flip(out, p.flip);
    return out;
  });
}
