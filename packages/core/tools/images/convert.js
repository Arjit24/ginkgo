// images.convert — save an image as PNG, JPEG or WebP.
import { decodeImage, encodeImage, parseHex, QUALITY_PARAM, LIMITS, WRITABLE } from "./codec.js";

export const manifest = {
  id: "images.convert",
  title: "Convert images",
  description: "Change an image to PNG, JPEG or WebP. Converting also leaves out hidden metadata.",
  category: "images",
  tags: ["convert", "format", "png", "jpg", "jpeg", "webp", "gif", "bmp", "avif", "change format"],
  input: { type: "image" },
  output: { type: "image" },
  params: {
    type: "object",
    properties: {
      to: { type: "string", enum: WRITABLE, default: "jpeg", description: "Convert to" },
      quality: QUALITY_PARAM,
      background: { type: "string", default: "#ffffff", description: "Colour behind see-through parts (JPEG can't be see-through)" },
    },
  },
  limits: LIMITS,
  runtimes: ["browser", "node"],
  examples: ["images convert screenshot.png jpeg", "images convert --to webp --quality 80"],
};

export async function run(input, p, ctx) {
  const img = await decodeImage(input, ctx);
  ctx?.progress?.(0.5);
  return encodeImage(img, { format: p.to, quality: p.quality, background: parseHex(p.background) }, ctx);
}
