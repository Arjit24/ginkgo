// dev.jwt — decode a JSON Web Token, explain its dates, and check HMAC signatures.
import { fail } from "../../errors.js";
import { toText } from "../shared.js";
import { parseJson } from "../json-numbers.js";

export const manifest = {
  id: "dev.jwt",
  title: "JWT decoder",
  description: "Decode a JSON Web Token: header, payload, readable dates, and an HS256/384/512 signature check if you give the secret.",
  category: "dev",
  tags: ["jwt", "token", "bearer", "oauth", "jws", "claims", "decode"],
  input: { type: "text" },
  output: { type: "json" },
  params: {
    type: "object",
    properties: {
      secret: { type: "string", default: "", secret: true, description: "Secret (optional)", placeholder: "to check HS256 signatures" },
    },
  },
  limits: { desktopMB: 1, mobileMB: 1 },
  runtimes: ["browser", "node"],
  examples: ["dev jwt", "dev jwt --secret s3cret"],
};

const HMAC = { HS256: "SHA-256", HS384: "SHA-384", HS512: "SHA-512" };
const enc = new TextEncoder();

export function base64urlToBytes(s) {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=");
  try {
    return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

const bytesToBase64url = (b) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function decodePart(part, name) {
  const bytes = base64urlToBytes(part);
  try {
    if (!bytes) throw 0;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const value = JSON.parse(text);
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw 0;
    return { value, text };
  } catch {
    throw fail("BAD_INPUT", `The ${name} isn't valid Base64URL-encoded JSON.`, "Check that the whole token was copied.");
  }
}

const iso = (sec) => (typeof sec === "number" && Number.isFinite(sec) ? new Date(sec * 1000).toISOString() : undefined);

async function checkSignature(header, parts, secret) {
  const alg = header.alg;
  if (alg === "none") return "none: this token isn't signed";
  if (!secret) return "not checked (enter the secret to check it)";
  if (!HMAC[alg]) return `not checked: ${alg} needs a public key, not a secret`;
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw fail("UNSUPPORTED", "Signature checks aren't available here.", "Open the page over https:// or from localhost.");
  const key = await subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: HMAC[alg] }, false, ["sign"]);
  const sig = new Uint8Array(await subtle.sign("HMAC", key, enc.encode(`${parts[0]}.${parts[1]}`)));
  return bytesToBase64url(sig) === parts[2] ? "valid" : "invalid: the secret doesn't match";
}

export async function run(input, { secret = "" } = {}) {
  const token = toText(input).trim().replace(/^Bearer\s+/i, "");
  if (!token) throw fail("BAD_INPUT", "There's no token to decode.", "Paste a JWT: three Base64URL parts separated by dots.");
  const parts = token.split(".");
  if (parts.length === 5) throw fail("UNSUPPORTED", "This is an encrypted token (JWE), which can't be read without the key.");
  if (parts.length !== 3) throw fail("BAD_INPUT", `A JWT has 3 parts separated by dots; this has ${parts.length}.`, "Check that the whole token was copied.");

  const { value: header, text: headerText } = decodePart(parts[0], "header");
  const { value: payload, text: payloadText } = decodePart(parts[1], "payload");
  const now = Date.now() / 1000;
  const claims = {
    issuedAt: iso(payload.iat),
    notBefore: iso(payload.nbf),
    expiresAt: iso(payload.exp),
    expired: typeof payload.exp === "number" ? payload.exp < now : undefined,
    notYetValid: typeof payload.nbf === "number" ? payload.nbf > now : undefined,
  };
  // Both parts are parsed as one document, so long ids in them keep every digit.
  const shown = parseJson(`{"header":${headerText},"payload":${payloadText}}`);
  const signature = { algorithm: header.alg ?? null, status: await checkSignature(header, parts, secret) };
  return shown.restore(JSON.stringify({ ...shown.value, claims, signature }, null, 2));
}
