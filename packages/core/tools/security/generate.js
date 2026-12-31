// security.generate — passwords, PINs, tokens and UUIDs from the system's secure random source.
import { fail } from "../../errors.js";

export const SETS = Object.freeze({
  lowercase: "abcdefghijklmnopqrstuvwxyz",
  uppercase: "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
  digits: "0123456789",
  symbols: "!@#$%^&*()-_=+[]{};:,.?/~",
});
const AMBIGUOUS = /[Il1O0o|]/g;
const TOKEN = SETS.uppercase + SETS.lowercase + SETS.digits + "-_"; // URL-safe

export const manifest = {
  id: "security.generate",
  title: "Password generator",
  description: "Strong passwords, PINs, random tokens and UUIDs, made with your device's secure random generator.",
  category: "security",
  tags: ["password", "random", "pin", "token", "uuid", "guid", "secret", "passphrase"],
  input: null,
  output: { type: "text" },
  params: {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["password", "pin", "token", "uuid"], default: "password", description: "Kind" },
      length: { type: "integer", minimum: 4, maximum: 256, default: 20, description: "Length" },
      count: { type: "integer", minimum: 1, maximum: 100, default: 1, description: "How many" },
      uppercase: { type: "boolean", default: true, description: "A–Z" },
      lowercase: { type: "boolean", default: true, description: "a–z" },
      digits: { type: "boolean", default: true, description: "0–9" },
      symbols: { type: "boolean", default: true, description: "Symbols" },
      avoidAmbiguous: { type: "boolean", default: false, description: "Avoid look-alikes (I l 1 O 0)" },
    },
  },
  limits: {},
  runtimes: ["browser", "node"],
  examples: ["security generate --length 32", "security generate --kind uuid --count 5"],
};

function rng() {
  const c = globalThis.crypto;
  if (!c?.getRandomValues) throw fail("UNSUPPORTED", "A secure random generator isn't available here.");
  return c;
}

/** Uniform integer in [0, n) — rejection sampling, so there's no modulo bias. */
export function randomInt(n) {
  const buf = new Uint32Array(1);
  const limit = Math.floor(0x100000000 / n) * n;
  do rng().getRandomValues(buf);
  while (buf[0] >= limit);
  return buf[0] % n;
}

const pick = (alphabet) => alphabet[randomInt(alphabet.length)];

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** The character sets a password uses for these params. */
export function passwordSets(p) {
  const sets = ["uppercase", "lowercase", "digits", "symbols"]
    .filter((k) => p[k])
    .map((k) => (p.avoidAmbiguous ? SETS[k].replace(AMBIGUOUS, "") : SETS[k]));
  if (!sets.length) throw fail("BAD_PARAM", "Pick at least one kind of character.", "Turn on A–Z, a–z, 0–9 or Symbols.");
  return sets;
}

/** Strength in bits, for display. 0 when it doesn't apply. */
export function entropyBits(p) {
  const length = p.length ?? 20;
  switch (p.kind ?? "password") {
    case "password":
      try {
        return Math.floor(length * Math.log2(passwordSets(p).join("").length));
      } catch {
        return 0;
      }
    case "pin":
      return Math.floor(length * Math.log2(10));
    case "token":
      return Math.floor(length * Math.log2(TOKEN.length));
    case "uuid":
      return 122;
    default:
      return 0;
  }
}

function password(length, p) {
  const sets = passwordSets(p);
  if (length < sets.length) throw fail("BAD_PARAM", `A ${length}-character password can't include all ${sets.length} kinds of character.`);
  const all = sets.join("");
  // One from each chosen set, the rest from all of them, then shuffle.
  const chars = sets.map(pick);
  while (chars.length < length) chars.push(pick(all));
  return shuffle(chars).join("");
}

function uuid() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const b = new Uint8Array(16);
  rng().getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function run(_input, params = {}) {
  const { kind = "password", length = 20, count = 1 } = params;
  const one = {
    password: () => password(length, { uppercase: true, lowercase: true, digits: true, symbols: true, ...params }),
    pin: () => Array.from({ length }, () => pick(SETS.digits)).join(""),
    token: () => Array.from({ length }, () => pick(TOKEN)).join(""),
    uuid,
  }[kind];
  if (!one) throw fail("BAD_PARAM", `Unknown kind "${kind}".`);
  return Array.from({ length: count }, one).join("\n");
}
