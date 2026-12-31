// images.resize — resize by pixels or percent; fit inside, fill and crop, or stretch.
import { fail } from "../../errors.js";
import { transform, FORMAT_PARAM, QUALITY_PARAM, LIMITS } from "./codec.js";
import { resize, fitSize, coverCrop } from "./pixels.js";

export const manifest = {
  id: "images.resize",
  title: "Resize images",
  description: "Make images smaller or larger by pixels or percent, keeping the shape or filling an exact size.",
  category: "images",
  tags: ["resize", "scale", "shrink", "smaller", "dimensions", "width", "height", "thumbnail", "batch"],
  input: { type: "image" },
  output: { type: "image" },
  params: {
    type: "object",
    properties: {
      width: { type: "integer", minimum: 0, maximum: 30000, default: 0, description: "Width in pixels (0 = automatic)" },
      height: { type: "integer", minimum: 0, maximum: 30000, default: 0, description: "Height in pixels (0 = automatic)" },
      percent: { type: "number", minimum: 0, maximum: 1000, default: 0, description: "Scale by percent instead (0 = off)" },
      fit: { type: "string", enum: ["contain", "cover", "stretch"], default: "contain", description: "contain fits inside, cover fills and crops, stretch ignores the shape" },
      enlarge: { type: "boolean", default: false, description: "Allow making images larger" },
      format: FORMAT_PARAM,
      quality: QUALITY_PARAM,
    },
  },
  limits: LIMITS,
  runtimes: ["browser", "node"],
  examples: ["images resize photo.jpg --width 1200", "images resize --percent 50", "images resize --width 400 --height 400 --fit cover"],
};

export async function run(input, p, ctx) {
  return transform(input, p, ctx, (img) => {
    if (p.percent) {
      const s = p.percent / 100;
      return resize(img, Math.max(1, Math.round(img.width * s)), Math.max(1, Math.round(img.height * s)));
    }
    if (!p.width && !p.height) throw fail("BAD_PARAM", "Give a width, a height or a percent.");
    if (p.fit === "cover" && p.width && p.height) {
      const w = p.enlarge ? p.width : Math.min(p.width, img.width);
      const h = p.enlarge ? p.height : Math.min(p.height, img.height);
      // keep the box's shape when the image is smaller than the box
      const k = Math.min(w / p.width, h / p.height);
      return coverCrop(img, Math.max(1, Math.round(p.width * k)), Math.max(1, Math.round(p.height * k)));
    }
    const size = fitSize(img.width, img.height, p);
    return resize(img, size.width, size.height);
  });
}
