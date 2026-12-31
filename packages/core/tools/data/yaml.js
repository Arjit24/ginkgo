// data.yaml — JSON (or CSV) to YAML.
import { fail } from "../../errors.js";
import { toText } from "../shared.js";
import { readTable } from "./csv.js";
import { parseJson, cellNumber } from "../json-numbers.js";

export const manifest = {
  id: "data.yaml",
  title: "YAML creator",
  description: "Turn JSON or CSV into clean, readable YAML, e.g. for config files.",
  category: "data",
  tags: ["yaml", "yml", "json", "csv", "convert", "config", "kubernetes", "docker compose"],
  input: { type: "json", also: ["csv"] },
  output: { type: "text" },
  params: {
    type: "object",
    properties: {
      from: { type: "string", enum: ["auto", "json", "csv"], default: "auto", description: "Input is" },
      indent: { type: "string", enum: ["2", "4"], default: "2", description: "Indent" },
    },
  },
  limits: { desktopMB: 50, mobileMB: 10 },
  runtimes: ["browser", "node"],
  examples: ["data yaml config.json", "data csv-clean | data yaml", "data yaml --from csv"],
};

// Plain words YAML would read as something else (booleans, null, numbers…).
const RESERVED = /^(true|false|yes|no|on|off|y|n|null|~|[-+]?\.(inf|nan)|[-+]?(\d[\d_]*)?\.?\d+(e[-+]?\d+)?|0x[0-9a-f]+|0o[0-7]+|\d+:\d+(:\d+)?)$/i;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/;

/** One value on one line: plain if safe, otherwise double-quoted (JSON strings are valid YAML). */
export function scalar(v) {
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return String(v);
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "null";
  const s = String(v);
  const plain =
    s !== "" &&
    !RESERVED.test(s) &&
    !/^[\s\-?:,[\]{}#&*!|>'"%@`]/.test(s) &&
    !/\s$/.test(s) &&
    !/: |:$| #|\t|\n|\r/.test(s) &&
    !CONTROL.test(s) &&
    !/^\d{4}-\d{2}-\d{2}/.test(s);
  return plain ? s : JSON.stringify(s);
}

export function toYaml(value, indent = 2) {
  const sp = (n) => " ".repeat(n);
  const isBlock = (v) => v && typeof v === "object" && Object.keys(v).length > 0;
  const literal = (s, level) =>
    `${s.endsWith("\n") ? "|" : "|-"}\n${s.replace(/\n$/, "").split("\n").map((l) => (l ? sp(level) + l : "")).join("\n")}`;
  const leaf = (v, level) => {
    if (Array.isArray(v)) return "[]";
    if (v && typeof v === "object") return "{}";
    if (typeof v === "string" && v.includes("\n") && !CONTROL.test(v) && !/\r|^\s|\s\n|\n\n\n/.test(v)) return literal(v, level);
    return scalar(v);
  };

  function lines(v, level) {
    if (Array.isArray(v)) {
      return v.map((item) => {
        if (!isBlock(item)) return `${sp(level)}- ${leaf(item, level + indent)}`;
        const inner = lines(item, level + indent);
        // the first line of the item goes on the "- " line
        return `${sp(level)}-${sp(indent - 1)}${inner.slice(level + indent)}`;
      }).join("\n");
    }
    return Object.entries(v).map(([k, x]) => {
      const name = `${sp(level)}${scalar(k)}:`;
      if (!isBlock(x)) return `${name} ${leaf(x, level + indent)}`;
      return `${name}\n${lines(x, Array.isArray(x) ? level : level + indent)}`;
    }).join("\n");
  }
  return (isBlock(value) ? lines(value, 0) : leaf(value, indent)) + "\n";
}

// Same typing as data.csv-json: plain numbers and true/false become real values; "007" and very long numbers stay text.
const typed = (v) => cellNumber(v) ?? (v === "true" ? true : v === "false" ? false : v);

function csvObjects(text, ctx) {
  const { head, rows } = readTable(text, {}, ctx);
  return rows.map((r) => Object.fromEntries(head.map((h, j) => [h, typed(r[j])])));
}

export function run(input, { from = "auto", indent = "2" } = {}, ctx) {
  const n = Number(indent);
  if (input && typeof input === "object" && !(input instanceof Uint8Array)) return toYaml(input, n);
  const text = toText(input);
  if (!text.trim()) throw fail("BAD_INPUT", "There's nothing to convert.", "Paste JSON or CSV.");
  if (from === "csv") return toYaml(csvObjects(text, ctx), n);
  try {
    const { value, restore } = parseJson(text);
    return restore(toYaml(value, n));
  } catch (e) {
    if (from === "json" || /^\s*[[{]/.test(text)) {
      throw fail("BAD_INPUT", `This isn't valid JSON: ${e.message.replace(/^JSON\.parse: /, "")}`, "Use the JSON formatter to find the problem, or choose CSV.");
    }
    return toYaml(csvObjects(text, ctx), n);
  }
}
