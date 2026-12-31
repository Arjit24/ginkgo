// dev.encode — encode or decode Base64, Base64URL, URL and HTML entities.
import { fail } from "../../errors.js";

export const manifest = {
  id: "dev.encode",
  title: "Encode and decode",
  description: "Base64, URL and HTML entity encoding, both ways.",
  category: "dev",
  tags: ["base64", "url", "percent", "html", "entities", "escape", "decode", "encode"],
  input: { type: "text" },
  output: { type: "text" },
  params: {
    type: "object",
    properties: {
      scheme: { type: "string", enum: ["base64", "base64url", "url", "html"], default: "base64", description: "Encoding" },
      direction: { type: "string", enum: ["encode", "decode"], default: "encode", description: "Encode or decode" },
    },
  },
  limits: { desktopMB: 50, mobileMB: 10 },
  runtimes: ["browser", "node"],
  examples: ["dev encode --scheme url", "dev encode --scheme base64 --direction decode"],
};

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

function bytesToBase64(bytes) {
  let bin = "";
  const CHUNK = 0x8000; // avoid call-stack limits on large inputs
  for (let i = 0; i < bytes.length; i += CHUNK) bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(bin);
}

function base64ToBytes(b64) {
  const clean = b64.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1) {
    throw fail("BAD_INPUT", "This isn't valid Base64.", "Base64 uses A–Z, a–z, 0–9, + and /, with up to two = at the end.");
  }
  const bin = atob(clean.padEnd(Math.ceil(clean.length / 4) * 4, "="));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function bytesToText(bytes) {
  try {
    return dec.decode(bytes);
  } catch {
    throw fail("BAD_INPUT", "The decoded data isn't text.", "It may be a binary file (an image, a PDF…) encoded as Base64.");
  }
}

const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", copy: "©", reg: "®", trade: "™", hellip: "…", mdash: "—", ndash: "–", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", euro: "€", pound: "£", yen: "¥", cent: "¢", deg: "°", times: "×", divide: "÷", middot: "·", bull: "•", sect: "§", para: "¶" };

function htmlEncode(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function htmlDecode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, body) => {
    if (body[0] === "#") {
      const cp = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return NAMED[body.toLowerCase()] ?? m; // unknown names are left as they are
  });
}

export function run(input, { scheme = "base64", direction = "encode" } = {}) {
  const text = input instanceof Uint8Array ? null : String(input ?? "");
  const encode = direction === "encode";

  switch (scheme) {
    case "base64":
    case "base64url": {
      if (encode) {
        const b64 = bytesToBase64(text === null ? input : enc.encode(text));
        return scheme === "base64" ? b64 : b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      }
      const src = text ?? bytesToText(input);
      const normal = scheme === "base64url" ? src.replace(/-/g, "+").replace(/_/g, "/") : src;
      return bytesToText(base64ToBytes(normal));
    }
    case "url": {
      const src = text ?? bytesToText(input);
      if (encode) return encodeURIComponent(src);
      try {
        return decodeURIComponent(src.replace(/\+/g, " "));
      } catch {
        throw fail("BAD_INPUT", "This isn't valid URL encoding.", "Look for a % that isn't followed by two hex digits.");
      }
    }
    case "html": {
      const src = text ?? bytesToText(input);
      return encode ? htmlEncode(src) : htmlDecode(src);
    }
    default:
      throw fail("BAD_PARAM", `Unknown scheme "${scheme}".`);
  }
}
