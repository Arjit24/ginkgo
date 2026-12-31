// security.hash — MD5, SHA-1, SHA-256, SHA-384 and SHA-512 checksums of text or files.
import { fail } from "../../errors.js";
import { toBytes } from "../shared.js";

export const manifest = {
  id: "security.hash",
  title: "Hash and checksum",
  description: "MD5, SHA-1 and SHA-2 checksums of text or any file, e.g. to check a download.",
  category: "security",
  tags: ["checksum", "md5", "sha1", "sha256", "sha512", "digest", "verify", "integrity"],
  input: { type: "bytes" },
  output: { type: "text" },
  params: {
    type: "object",
    properties: {
      algorithm: { type: "string", enum: ["md5", "sha1", "sha256", "sha384", "sha512"], default: "sha256", description: "Algorithm" },
      format: { type: "string", enum: ["hex", "base64"], default: "hex", description: "Output format" },
    },
  },
  limits: { desktopMB: 500, mobileMB: 100 },
  runtimes: ["browser", "node"],
  examples: ["security hash file.iso", "security hash --algorithm md5"],
};

const SUBTLE = { sha1: "SHA-1", sha256: "SHA-256", sha384: "SHA-384", sha512: "SHA-512" };

export async function run(input, { algorithm = "sha256", format = "hex" } = {}, ctx) {
  const bytes = toBytes(input);
  let digest;
  if (algorithm === "md5") {
    digest = md5(bytes, ctx);
  } else if (SUBTLE[algorithm]) {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) throw fail("UNSUPPORTED", "Hashing isn't available here.", "Open the page over https:// or from localhost.");
    digest = new Uint8Array(await subtle.digest(SUBTLE[algorithm], bytes));
  } else {
    throw fail("BAD_PARAM", `Unknown algorithm "${algorithm}".`);
  }
  return format === "base64" ? base64(digest) : hex(digest);
}

export const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

function base64(b) {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}

// ── MD5 (RFC 1321). Web Crypto has no MD5, but people still compare against it. ──
const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const K = Uint32Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32));

export function md5(bytes, ctx) {
  const len = bytes.length;
  const padded = new Uint8Array((((len + 8) >> 6) + 1) << 6);
  padded.set(bytes);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, (len * 8) >>> 0, true);
  view.setUint32(padded.length - 4, Math.floor(len / 0x20000000), true);

  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const M = new Uint32Array(16);
  for (let off = 0; off < padded.length; off += 64) {
    if (ctx && (off & 0xfffff) === 0) ctx.progress(off / padded.length); // every 1 MB
    for (let j = 0; j < 16; j++) M[j] = view.getUint32(off + j * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) (F = (B & C) | (~B & D)), (g = i);
      else if (i < 32) (F = (D & B) | (~D & C)), (g = (5 * i + 1) & 15);
      else if (i < 48) (F = B ^ C ^ D), (g = (3 * i + 5) & 15);
      else (F = C ^ (B | ~D)), (g = (7 * i) & 15);
      F = (F + A + K[i] + M[g]) | 0;
      A = D;
      D = C;
      C = B;
      const s = S[(i >> 4) * 4 + (i & 3)];
      B = (B + ((F << s) | (F >>> (32 - s)))) | 0;
    }
    a0 = (a0 + A) | 0;
    b0 = (b0 + B) | 0;
    c0 = (c0 + C) | 0;
    d0 = (d0 + D) | 0;
  }
  const out = new Uint8Array(16);
  const ov = new DataView(out.buffer);
  [a0, b0, c0, d0].forEach((w, i) => ov.setUint32(i * 4, w >>> 0, true));
  return out;
}
