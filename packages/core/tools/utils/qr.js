// utils.qr — text, a link or Wi-Fi details → a QR code picture (SVG or PNG).
import { fail } from "../../errors.js";
import { toText } from "../shared.js";
import { encodeQr } from "./qr-encode.js";
import { createImage } from "../images/pixels.js";
import { encodePng } from "../images/png.js";
import { parseHex } from "../images/codec.js";

export const manifest = {
  id: "utils.qr",
  title: "QR code generator",
  description: "Make a QR code for a link, some text or your Wi-Fi, as SVG or PNG.",
  category: "utils",
  tags: ["qr", "qr code", "barcode", "link", "url", "wifi", "scan", "share", "code"],
  input: { type: "text" },
  output: { type: "image" },
  params: {
    type: "object",
    properties: {
      format: { type: "string", enum: ["svg", "png"], default: "svg", description: "Picture format (SVG stays sharp at any size)" },
      ecc: { type: "string", enum: ["L", "M", "Q", "H"], default: "M", description: "Error correction: how much can be damaged and still scan (L 7%, M 15%, Q 25%, H 30%)" },
      scale: { type: "integer", minimum: 1, maximum: 64, default: 10, description: "Pixels per square (PNG)" },
      margin: { type: "integer", minimum: 0, maximum: 16, default: 4, description: "Quiet zone, in squares (4 is the standard)" },
      color: { type: "string", default: "#000000", description: "Square colour" },
      background: { type: "string", default: "#ffffff", description: 'Background colour, or "transparent"' },
    },
  },
  limits: { desktopMB: 1, mobileMB: 1 },
  runtimes: ["browser", "node"],
  examples: ["utils qr https://example.com", 'echo "WIFI:T:WPA;S:Home;P:secret;;" | kit utils qr --format png'],
};

/** Wi-Fi network details in the format phones read. Special characters are escaped. */
export function wifiText({ ssid, password = "", security = "WPA", hidden = false }) {
  const esc = (s) => String(s).replace(/([\\;,:"])/g, "\\$1");
  const t = security === "none" ? "nopass" : security;
  return `WIFI:T:${t};S:${esc(ssid)};${t === "nopass" ? "" : `P:${esc(password)};`}${hidden ? "H:true;" : ""};`;
}

export function run(input, p) {
  const text = toText(input);
  if (!text.length) throw fail("BAD_INPUT", "There's nothing to put in the QR code.", "Type a link or some text.");
  const qr = encodeQr(text.replace(/\r?\n$/, ""), { ecc: p.ecc });
  const fg = parseHex(p.color);
  const transparent = String(p.background).trim().toLowerCase() === "transparent";
  const bg = transparent ? null : parseHex(p.background);
  const n = qr.size + p.margin * 2;

  if (p.format === "svg") {
    // one path: a horizontal stroke per run of dark squares keeps the file small
    let d = "";
    for (let y = 0; y < qr.size; y++) {
      for (let x = 0; x < qr.size; x++) {
        if (!qr.modules[y][x]) continue;
        let run = 1;
        while (x + run < qr.size && qr.modules[y][x + run]) run++;
        d += `M${x + p.margin} ${y + p.margin}h${run}v1h-${run}z`;
        x += run - 1;
      }
    }
    const hex = (c) => "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" width="${n * p.scale}" height="${n * p.scale}" shape-rendering="crispEdges">` +
      `<title>QR code</title>` +
      (bg ? `<rect width="${n}" height="${n}" fill="${hex(bg)}"/>` : "") +
      `<path d="${d}" fill="${hex(fg)}"/></svg>\n`;
    return new TextEncoder().encode(svg);
  }
  const px = n * p.scale;
  if (px > 8000) throw fail("TOO_LARGE", "That PNG would be too big.", "Lower the pixels per square.");
  const img = createImage(px, px, bg ? [...bg, 255] : [0, 0, 0, 0]);
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) {
      if (!qr.modules[y][x]) continue;
      for (let yy = 0; yy < p.scale; yy++) {
        let k = (((y + p.margin) * p.scale + yy) * px + (x + p.margin) * p.scale) * 4;
        for (let xx = 0; xx < p.scale; xx++, k += 4) {
          img.data[k] = fg[0];
          img.data[k + 1] = fg[1];
          img.data[k + 2] = fg[2];
          img.data[k + 3] = 255;
        }
      }
    }
  }
  return encodePng(img);
}
