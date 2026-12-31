// Reading and writing image files for the image tools.
//
// In the browser, ctx.services.image does the work with the platform's own
// codecs (fast, every common format). Without it (CLI, MCP, tests) pure-JS PNG
// and JPEG codecs are used, so those work everywhere and other formats say so clearly.
//
// The service: { decode(bytes, mime) → image, encode(image, mime, quality 0–1) → Uint8Array,
//                canEncode(mime) → boolean }

import { fail } from "../../errors.js";
import { toBytes } from "../shared.js";
import { imageFormat, readMetadata, MIME, EXT } from "./meta.js";
import { decodePng, encodePng } from "./png.js";
import { decodeJpeg, encodeJpeg } from "./jpeg.js";
import { flatten, hasAlpha, rotate, flip } from "./pixels.js";

/** Formats the tools can write. */
export const WRITABLE = ["png", "jpeg", "webp"];

/** Input → bytes, checked to be an image we know. Returns { bytes, format }. */
export function imageBytes(input) {
  const bytes = toBytes(Array.isArray(input) ? input[0] : input);
  const format = imageFormat(bytes);
  if (!format) throw fail("BAD_INPUT", "This doesn't look like an image file.", "Open a PNG, JPEG, WebP, GIF, BMP or AVIF image.");
  return { bytes, format };
}

const noService = (what) =>
  fail("UNSUPPORTED", `${what} here works with PNG and JPEG only.`, "Use the web version for WebP and other formats, or use PNG or JPEG instead.");

/** Turn a photo the right way up, from the orientation in its EXIF (as browsers do). */
function upright(img, bytes) {
  let o = 1;
  try {
    o = readMetadata(bytes).orientation ?? 1;
  } catch {
    /* no readable EXIF: as stored */
  }
  const turn = { 3: 180, 4: 180, 5: 90, 6: 90, 7: 270, 8: 270 }[o];
  if (turn) img = rotate(img, turn);
  return [2, 4, 5, 7].includes(o) ? flip(img, "horizontal") : img;
}

/** Decode an image file to RGBA pixels (with EXIF rotation applied). */
export async function decodeImage(input, ctx) {
  const { bytes, format } = imageBytes(input);
  const svc = ctx?.services?.image;
  if (svc) {
    try {
      return await svc.decode(bytes, MIME[format]);
    } catch (e) {
      if (e?.code) throw e;
      throw fail("BAD_INPUT", `This ${format.toUpperCase()} image couldn't be opened.`, "The file may be damaged, or this browser can't read the format.");
    }
  }
  if (format === "png") return decodePng(bytes);
  if (format === "jpeg") return upright(decodeJpeg(bytes), bytes);
  throw noService("Opening images");
}

/**
 * Encode pixels. format: "png" | "jpeg" | "webp"; quality 1–100 (JPEG/WebP);
 * background: [r,g,b] for JPEG, which can't be transparent.
 */
export async function encodeImage(img, { format = "png", quality = 90, background = [255, 255, 255] } = {}, ctx) {
  if (!WRITABLE.includes(format)) throw fail("BAD_PARAM", `Can't save as "${format}".`, `Choose ${WRITABLE.join(", ")}.`);
  if (format === "jpeg" && hasAlpha(img)) img = flatten(img, background);
  const svc = ctx?.services?.image;
  if (svc) {
    if (svc.canEncode && !(await svc.canEncode(MIME[format])))
      throw fail("UNSUPPORTED", `This browser can't save ${format.toUpperCase()} images.`, format === "webp" ? "Choose JPEG or PNG, or use Chrome, Edge or Firefox." : "Choose another format.");
    return svc.encode(img, MIME[format], Math.max(0.01, Math.min(1, quality / 100)));
  }
  if (format === "png") return encodePng(img);
  if (format === "jpeg") return encodeJpeg(img, quality);
  throw noService(`Saving as ${format.toUpperCase()}`);
}

/** The format to write: "same" keeps the input's format when it can be written, else PNG. */
export function outputFormat(choice, inputFormat) {
  if (choice && choice !== "same") return choice;
  return WRITABLE.includes(inputFormat) ? inputFormat : "png";
}

/** "#rgb" / "#rrggbb" → [r, g, b]. */
export function parseHex(hex = "#ffffff") {
  let h = String(hex).trim().replace(/^#/, "");
  if (h.length === 3) h = [...h].map((c) => c + c).join("");
  if (!/^[0-9a-f]{6}$/i.test(h)) throw fail("BAD_PARAM", `"${hex}" isn't a colour like #ffffff.`);
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
}

/** Shared params. */
export const FORMAT_PARAM = { type: "string", enum: ["same", ...WRITABLE], default: "same", description: "Save as" };
export const QUALITY_PARAM = { type: "integer", minimum: 1, maximum: 100, default: 90, description: "Quality for JPEG and WebP (1–100)" };
export const LIMITS = { desktopMB: 200, mobileMB: 50 };

/** Decode, change the pixels, encode in the chosen format. */
export async function transform(input, params, ctx, change) {
  const { format } = imageBytes(input);
  const img = await decodeImage(input, ctx);
  ctx?.progress?.(0.3);
  const out = await change(img);
  ctx?.progress?.(0.7);
  return encodeImage(out, { format: outputFormat(params.format, format), quality: params.quality ?? 90 }, ctx);
}

export { imageFormat, MIME, EXT };
