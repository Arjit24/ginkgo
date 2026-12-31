// text.transform — change case (upper, camelCase, slug…) or tidy lines (sort, unique…).
import { fail } from "../../errors.js";
import { toText, words } from "../shared.js";

export const MODES = Object.freeze({
  upper: "UPPER CASE",
  lower: "lower case",
  title: "Title Case",
  sentence: "Sentence case",
  camel: "camelCase",
  pascal: "PascalCase",
  snake: "snake_case",
  kebab: "kebab-case",
  slug: "url-slug",
  sort: "Sort lines",
  unique: "Remove duplicate lines",
  reverse: "Reverse lines",
  trim: "Trim lines",
});

export const manifest = {
  id: "text.transform",
  title: "Text transform",
  description: "Change case (UPPER, Title, camelCase, snake_case, slug…) or sort, de-duplicate and trim lines.",
  category: "text",
  tags: ["case", "upper", "lower", "title", "camel", "snake", "kebab", "slug", "sort", "unique", "dedupe", "trim", "lines"],
  input: { type: "text" },
  output: { type: "text" },
  params: {
    type: "object",
    properties: {
      mode: { type: "string", enum: Object.keys(MODES), default: "upper", description: "What to do" },
    },
  },
  limits: { desktopMB: 50, mobileMB: 10 },
  runtimes: ["browser", "node"],
  examples: ["text transform --mode slug", "text transform --mode unique"],
};

export { words };

const cap = (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
const stripAccents = (s) => s.normalize("NFKD").replace(/\p{M}/gu, "");
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Apply a per-line function, keeping the line structure. */
const perLine = (lines, f) => lines.map(f).join("\n");

export function run(input, { mode = "upper" } = {}) {
  const text = toText(input);
  const lines = text.split(/\r?\n/);

  switch (mode) {
    case "upper":
      return text.toUpperCase();
    case "lower":
      return text.toLowerCase();
    case "title":
      return text.replace(/[\p{L}\p{N}][\p{L}\p{N}'’]*/gu, cap);
    case "sentence":
      return text.toLowerCase().replace(/(^\s*|[.!?]\s+)(\p{L})/gmu, (_, pre, ch) => pre + ch.toUpperCase());
    case "camel":
      return perLine(lines, (l) => words(l).map((w, i) => (i ? cap(w) : w.toLowerCase())).join(""));
    case "pascal":
      return perLine(lines, (l) => words(l).map(cap).join(""));
    case "snake":
      return perLine(lines, (l) => words(l).map((w) => w.toLowerCase()).join("_"));
    case "kebab":
      return perLine(lines, (l) => words(l).map((w) => w.toLowerCase()).join("-"));
    case "slug":
      return perLine(lines, (l) =>
        stripAccents(l).toLowerCase().replace(/['’]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
      );
    case "sort":
      return [...lines].sort(collator.compare).join("\n");
    case "unique":
      return [...new Set(lines)].join("\n");
    case "reverse":
      return [...lines].reverse().join("\n");
    case "trim":
      return perLine(lines, (l) => l.trim());
    default:
      throw fail("BAD_PARAM", `Unknown mode "${mode}".`, `Modes: ${Object.keys(MODES).join(", ")}.`);
  }
}
