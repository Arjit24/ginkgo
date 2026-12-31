// images.compress — smaller files: lower quality, optionally smaller dimensions.
import { imageBytes, decodeImage, encodeImage, outputFormat, LIMITS } from "./codec.js";
import { resize, fitSize, hasAlpha } from "./pixels.js";

export const manifest = {
  id: "images.compress",
  title: "Compress images",
  description: "Make image files smaller to email or upload: lower the quality a little, and optionally the size.",
  category: "images",
  tags: ["compress", "smaller", "shrink", "reduce", "file size", "optimize", "optimise", "kb", "mb", "email", "upload"],
  input: { type: "image" },
  output: { type: "image" },
  params: {
    type: "object",
    properties: {
      quality: { type: "integer", minimum: 1, maximum: 100, default: 75, description: "Quality (lower = smaller file)" },
      maxSide: { type: "integer", minimum: 0, maximum: 30000, default: 0, description: "Longest side in pixels (0 = keep)" },
      format: { type: "string", enum: ["same", "jpeg", "webp"], default: "same", description: "Save as (PNG becomes JPEG unless it's see-through)" },
    },
  },
  limits: LIMITS,
  runtimes: ["browser", "node"],
  examples: ["images compress photo.jpg", "images compress --quality 60 --maxSide 1600", "images compress --format webp"],
};

export async function run(input, p, ctx) {
  const { bytes, format: inFormat } = imageBytes(input);
  let img = await decodeImage(input, ctx);
  ctx?.progress?.(0.3);
  let resized = false;
  if (p.maxSide && Math.max(img.width, img.height) > p.maxSide) {
    const s = fitSize(img.width, img.height, { width: p.maxSide, height: p.maxSide });
    img = resize(img, s.width, s.height);
    resized = true;
  }
  // PNG is lossless, so "quality" can't help it: photos go to JPEG, see-through
  // images stay PNG (smaller only if resized).
  let format = outputFormat(p.format, inFormat);
  if (format === "png" && p.format === "same" && !hasAlpha(img)) format = "jpeg";
  const out = await encodeImage(img, { format, quality: p.quality }, ctx);
  // Never hand back a bigger file in the same format and size.
  if (!resized && format === inFormat && out.length >= bytes.length) return bytes;
  return out;
}

