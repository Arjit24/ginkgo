// data.json-format — format, validate or minify JSON.
import { fail } from "../../errors.js";
import { toText } from "../shared.js";
import { parseJson } from "../json-numbers.js";

export const manifest = {
  id: "data.json-format",
  title: "JSON formatter",
  description: "Format, validate or minify JSON. Numbers stay exactly as written.",
  category: "data",
  tags: ["json", "pretty", "validate", "minify", "beautify"],
  input: { type: "json" },
  output: { type: "json" },
  params: {
    type: "object",
    properties: {
      indent: { type: "string", enum: ["2", "4", "tab", "minify"], default: "2", description: "Indentation, or minify to one line" },
      sortKeys: { type: "boolean", default: false, description: "Sort object keys A to Z" },
    },
  },
  limits: { desktopMB: 100, mobileMB: 20 },
  runtimes: ["browser", "node"],
  examples: ["json format data.json", "json format --indent 4"],
};

export { toText };

/** 1-based line/column of a character offset. */
export function locate(text, position) {
  const before = text.slice(0, Math.max(0, position));
  const line = before.split("\n").length;
  const column = position - before.lastIndexOf("\n");
  return { line, column };
}

function errorLocation(text, message) {
  const lc = /\(line (\d+) column (\d+)\)/.exec(message);
  if (lc) return { line: Number(lc[1]), column: Number(lc[2]) };
  const pos = /at position (\d+)/.exec(message);
  if (pos) return locate(text, Number(pos[1]));
  // Some engines (e.g. V8 in Node 20, for some errors) give no position: find it ourselves.
  const at = findErrorOffset(text);
  return at === null ? null : locate(text, at);
}

/**
 * Minimal JSON scanner. Only used after JSON.parse has failed, to find the
 * offset of the first error. Returns null if it finds nothing wrong.
 */
export function findErrorOffset(text) {
  let i = 0;
  const ws = () => {
    while (i < text.length && " \t\n\r".includes(text[i])) i++;
  };
  const bad = () => {
    throw i;
  };
  const lit = (word) => (text.startsWith(word, i) ? (i += word.length) : bad());
  function str() {
    i++; // opening quote
    while (i < text.length) {
      const c = text[i];
      if (c === '"') return i++;
      if (c < " ") bad();
      if (c === "\\") {
        i++;
        if (text[i] === "u") {
          if (!/^[0-9a-fA-F]{4}$/.test(text.slice(i + 1, i + 5))) bad();
          i += 5;
        } else if ('"\\/bfnrt'.includes(text[i])) i++;
        else bad();
      } else i++;
    }
    bad();
  }
  function num() {
    const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i));
    if (!m) bad();
    i += m[0].length;
  }
  function value() {
    ws();
    const c = text[i];
    if (c === "{") {
      i++;
      ws();
      if (text[i] === "}") return i++;
      for (;;) {
        ws();
        if (text[i] !== '"') bad();
        str();
        ws();
        if (text[i] !== ":") bad();
        i++;
        value();
        ws();
        if (text[i] === ",") i++;
        else if (text[i] === "}") return i++;
        else bad();
      }
    }
    if (c === "[") {
      i++;
      ws();
      if (text[i] === "]") return i++;
      for (;;) {
        value();
        ws();
        if (text[i] === ",") i++;
        else if (text[i] === "]") return i++;
        else bad();
      }
    }
    if (c === '"') return str();
    if (c === "t") return lit("true");
    if (c === "f") return lit("false");
    if (c === "n") return lit("null");
    if (c === "-" || (c >= "0" && c <= "9")) return num();
    bad();
  }
  try {
    value();
    ws();
    return i < text.length ? i : null;
  } catch (at) {
    if (typeof at !== "number") throw at;
    return at;
  }
}

function sortDeep(v) {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.keys(v).sort((a, b) => a.localeCompare(b)).map((k) => [k, sortDeep(v[k])]));
  }
  return v;
}

export function run(input, { indent = "2", sortKeys = false } = {}) {
  const text = toText(input);
  if (!text.trim()) throw fail("BAD_INPUT", "There's no JSON to format.", "Paste or drop some JSON.");

  let value;
  let restore;
  try {
    ({ value, restore } = parseJson(text));
  } catch (e) {
    const where = errorLocation(text, e.message);
    const detail = e.message
      .replace(/\s*\(line \d+ column \d+\)/, "")
      .replace(/\s*(in JSON )?at position \d+/, "")
      .replace(/^JSON\.parse: /, "");
    throw fail(
      "BAD_INPUT",
      where ? `Invalid JSON at line ${where.line}, column ${where.column}: ${detail}` : `Invalid JSON: ${detail}`,
      "Check for a missing comma, quote or bracket near that spot.",
      where ?? undefined
    );
  }

  if (sortKeys) value = sortDeep(value);
  return restore(JSON.stringify(value, null, indent === "minify" ? undefined : indent === "tab" ? "\t" : Number(indent)));
}
