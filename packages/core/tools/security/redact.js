// security.redact — hide emails, phone numbers, card numbers, keys and passwords, ID numbers, IPs, links and chosen words.
import { toText } from "../shared.js";

export const manifest = {
  id: "security.redact",
  title: "Text redactor",
  description: "Hide emails, phone numbers, card numbers, API keys and passwords, IP addresses, links and your own words before sharing text.",
  category: "security",
  tags: ["redact", "anonymize", "mask", "pii", "privacy", "gdpr", "censor", "email", "phone", "api key", "secret", "token", "password", "ssn"],
  input: { type: "text" },
  output: { type: "text" },
  params: {
    type: "object",
    properties: {
      emails: { type: "boolean", default: true, description: "Emails" },
      phones: { type: "boolean", default: true, description: "Phone numbers" },
      cards: { type: "boolean", default: true, description: "Card numbers" },
      secrets: { type: "boolean", default: true, description: "API keys and passwords" },
      ssns: { type: "boolean", default: true, description: "US Social Security numbers" },
      ips: { type: "boolean", default: true, description: "IP addresses" },
      urls: { type: "boolean", default: false, description: "Links" },
      words: { type: "string", default: "", description: "Also hide", placeholder: "Alice, Project X" },
      style: { type: "string", enum: ["label", "block", "stars"], default: "label", description: "Replace with" },
    },
  },
  limits: { desktopMB: 20, mobileMB: 5 },
  runtimes: ["browser", "node"],
  examples: ["security redact", 'security redact --words "Alice, Bob" --style block'],
};

/** Luhn checksum, so random long numbers aren't taken for cards. */
export function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = +digits[digits.length - 1 - i];
    if (i % 2) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return digits.length >= 13 && sum % 10 === 0;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const DATE = /^(\d{4}[-./]\d{1,2}[-./]\d{1,2}|\d{1,2}[-./]\d{1,2}[-./]\d{2,4})$/;
/** 7–15 digits (the E.164 maximum), written with separators or a +, and not a date. */
function isPhone(m) {
  const n = m.replace(/\D/g, "").length;
  return n >= 7 && n <= 15 && !DATE.test(m.trim()) && (/^\+/.test(m) || /[\s.()-]/.test(m.trim()));
}

// Keys with a prefix their maker gave them, so they can be told from other text.
const KEYS = [
  "sk-[A-Za-z0-9_-]{16,}", // Anthropic, OpenAI
  "(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}", "whsec_[A-Za-z0-9+/=]{16,}", // Stripe
  "gh[pousr]_[A-Za-z0-9]{20,}", "github_pat_[A-Za-z0-9_]{20,}", "glpat-[A-Za-z0-9_-]{16,}", // GitHub, GitLab
  "(?:AKIA|ASIA)[A-Z0-9]{16}", "AIza[A-Za-z0-9_-]{30,}", // AWS, Google
  "xox[a-z]-[A-Za-z0-9-]{10,}", "npm_[A-Za-z0-9]{30,}", "hf_[A-Za-z0-9]{20,}", "SG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}", // Slack, npm, Hugging Face, SendGrid
  "eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]*", // JSON Web Tokens
];
// Names whose value is a secret: password = …, "api_key": "…", DB_PASSWORD=…
const NAMED = "[\\w-]*(?:passwords?|passwd|pwd|passphrase|secret(?:[_-]?key)?|api[_-]?key|access[_-]?key|private[_-]?key|(?:access|auth|refresh|api)[_-]?token)";
// The value: all of a quoted string (also inside JSON that is itself in a string, \"like this\"),
// or up to a space, or to a separator with another name after it (Password=a;User=b).
const VALUE = [
  "(?<open>\\\\?[\"'])(?:(?!\\k<open>)(?:\\\\.|[^\\\\\\n]))+(?=\\k<open>)",
  "(?!\\\\?[\"']{2}|(?:null|true|false)(?![^\\s,;)}\\]])|[[{](?:\\s|[\"'\\]}]|[\\w-]+:))(?:(?![,;&]\\s*(?:$|\\s|[\\w .-]+[=:])|[)}\\]]*[,;]?(?:\\s|$))\\S)+",
].join("|");
const BLOCK = "-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)";

// Order matters: whole keys before anything inside them, emails and links
// before phones, cards and Social Security numbers before phones.
// [option, label, pattern, check?]. If the pattern has "keep" or "open" groups, those parts stay.
const RULES = [
  ["secrets", "SECRET", new RegExp(`${BLOCK}|(?<![A-Za-z0-9])(?:${KEYS.join("|")})`, "g")],
  ["secrets", "SECRET", /(?<keep>\bBearer\s+)[A-Za-z0-9._~+/-]{12,}=*/gi],
  // postgres://user:password@host
  ["secrets", "SECRET", /(?<keep>\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s/"'<>]+(?=@)/gi],
  ["secrets", "SECRET", new RegExp(`(?<keep>\\b${NAMED}(?<q>\\\\?["'])?\\s*[:=]\\s*)(?:${VALUE})`, "gi")],
  ["emails", "EMAIL", /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}/gu],
  ["urls", "URL", /\b(?:https?:\/\/|www\.)[^\s<>"']+[^\s<>"'.,;:!?)]/gi],
  ["cards", "CARD", /(?<![\d+-])\d(?:[ -]?\d){12,18}(?![\d-])/g, (m) => luhn(m.replace(/\D/g, ""))],
  ["ssns", "SSN", /(?<![\d-])(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![\d-])/g],
  ["ips", "IP", /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\d.])|(?<![\w:])(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}(?![\w:])|(?<![\w:])(?:[0-9a-f]{1,4}:){1,6}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?(?![\w:])/gi],
  ["phones", "PHONE", /(?<![\w+])(?:\+\d{1,3}[\s.-]?)?(?:\(\d{1,4}\)[\s.-]?)?\d{2,4}(?:[\s.-]?\d{2,4}){1,3}(?!\w)/g, isPhone],
];

const mask = (style, label) => (style === "block" ? "█████" : style === "stars" ? "*****" : `[${label}]`);

/** { text, counts: { EMAIL: 2, … } } */
export function redact(input, p = {}) {
  let text = toText(input);
  const counts = {};
  const style = p.style ?? "label";
  const hit = (label) => {
    counts[label] = (counts[label] ?? 0) + 1;
    return mask(style, label);
  };
  for (const [key, label, re, check] of RULES) {
    if (!(p[key] ?? manifest.params.properties[key].default)) continue;
    text = text.replace(re, (m, ...rest) => {
      if (check && !check(m)) return m;
      const groups = typeof rest.at(-1) === "object" ? rest.pop() : {};
      const [at, all] = rest.slice(-2);
      const { keep = "", open = "", q = "" } = groups;
      const start = at + keep.length + open.length;
      if (all.startsWith(mask(style, label), start)) return m; // an earlier rule hid it
      if (q && !open && /[[{]/.test(all[start])) return m; // a JSON list or object, not a value
      // "pin": 1234 needs quotes around the label to still be JSON
      return keep + (open || q) + hit(label) + (open ? "" : q);
    });
  }
  const words = String(p.words ?? "").split(",").map((w) => w.trim()).filter(Boolean);
  if (words.length) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}])(?:${words.map(escapeRe).sort((a, b) => b.length - a.length).join("|")})(?![\\p{L}\\p{N}])`, "giu");
    text = text.replace(re, () => hit("REDACTED"));
  }
  return { text, counts };
}

export const run = (input, params) => redact(input, params).text;
