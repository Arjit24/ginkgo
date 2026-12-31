// pdf.to-images — each page as a PNG or JPEG, in a zip. Drawing pages needs pdf.js,
// which the browser provides as ctx.services.pdf: { render(bytes, index, scale) → RGBA image, pageCount(bytes) }.
import { zip } from "../../zip.js";
import { toBytes } from "../shared.js";
import { parsePages, PDF_LIMITS } from "./lib.js";
import { encodeImage } from "../images/codec.js";

export const manifest = {
  id: "pdf.to-images",
  title: "PDF to images",
  description: "Save each page of a PDF as a PNG or JPEG picture.",
  category: "pdf",
  tags: ["images", "png", "jpg", "jpeg", "export", "convert", "pictures", "screenshot", "render", "pdf"],
  input: { type: "pdf" },
  output: { type: "zip" },
  params: {
    type: "object",
    properties: {
      format: { type: "string", enum: ["png", "jpeg"], default: "png", description: "Picture format" },
      dpi: { type: "integer", minimum: 36, maximum: 600, default: 150, description: "Resolution (dots per inch; 150 suits screens, 300 printing)" },
      pages: { type: "string", default: "all", description: 'Pages, e.g. "all" or "1-3"' },
      quality: { type: "integer", minimum: 1, maximum: 100, default: 90, description: "JPEG quality" },
    },
  },
  limits: { desktopMB: 200, mobileMB: 50 },
  runtimes: ["browser"],
  examples: ["pdf to-images slides.pdf", "pdf to-images --format jpeg --dpi 300 --pages 1"],
};

export async function run(input, p, ctx) {
  const pdf = ctx.need("pdf");
  const bytes = toBytes(input);
  const count = await pdf.pageCount(bytes);
  const pages = [...new Set(parsePages(p.pages, count))];
  const stem = ctx?.inputNames?.[0]?.replace(/\.pdf$/i, "");
  const pad = String(count).length;
  const files = [];
  for (const [k, i] of pages.entries()) {
    const img = await pdf.render(bytes, i, p.dpi / 72);
    const data = await encodeImage(img, { format: p.format, quality: p.quality }, ctx);
    files.push({ path: `${stem ? `${stem}-` : ""}page-${String(i + 1).padStart(pad, "0")}.${p.format === "jpeg" ? "jpg" : "png"}`, data });
    ctx.progress((k + 1) / pages.length);
  }
  return zip(files);
}
