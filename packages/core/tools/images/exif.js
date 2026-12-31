// images.exif — what's inside an image file: size, camera, date, location, notes.
import { readMetadata } from "./meta.js";
import { imageBytes } from "./codec.js";

export const manifest = {
  id: "images.exif",
  title: "Photo info (EXIF)",
  description: "See what a photo says about itself: camera, date, GPS location and other hidden details.",
  category: "images",
  tags: ["exif", "metadata", "gps", "location", "camera", "info", "properties", "privacy", "xmp"],
  input: { type: "image" },
  output: { type: "json" },
  params: { type: "object", properties: {} },
  limits: { desktopMB: 500, mobileMB: 100 },
  runtimes: ["browser", "node"],
  examples: ["images exif photo.jpg"],
};

export function run(input) {
  return readMetadata(imageBytes(input).bytes);
}
