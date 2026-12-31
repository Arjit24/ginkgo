// images.strip — remove hidden metadata without touching the picture.
import { stripMetadata } from "./meta.js";
import { imageBytes } from "./codec.js";

export const manifest = {
  id: "images.strip",
  title: "Remove photo info",
  description: "Remove location, camera and other hidden details from photos before sharing. The picture itself isn't changed.",
  category: "images",
  tags: ["strip", "remove", "exif", "metadata", "gps", "location", "privacy", "clean", "anonymise", "anonymize"],
  input: { type: "image" },
  output: { type: "image" },
  params: {
    type: "object",
    properties: {
      keepColorProfile: { type: "boolean", default: true, description: "Keep the colour profile (colours can shift without it)" },
    },
  },
  limits: { desktopMB: 500, mobileMB: 100 },
  runtimes: ["browser", "node"],
  examples: ["images strip photo.jpg", "images strip --no-keepColorProfile"],
};

export function run(input, p) {
  return stripMetadata(imageBytes(input).bytes, p).bytes;
}
