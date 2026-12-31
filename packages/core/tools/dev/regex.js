// dev.regex — test a regular expression: list matches, replace, split or test.
import { fail } from "../../errors.js";
import { toText } from "../shared.js";

export const MAX_MATCHES = 10000;

export const manifest = {
  id: "dev.regex",
  title: "Regex tester",
  description: "Try a regular expression on text: highlight and list matches with groups, or replace, split and test.",
  category: "dev",
  tags: ["regex", "regexp", "regular expression", "match", "replace", "pattern", "grep", "extract"],
  input: { type: "text" },
  output: { type: "text" },
  params: {
    type: "object",
    properties: {
      pattern: { type: "string", default: "", description: "Pattern", placeholder: "\\b\\w+@\\w+\\.\\w+\\b" },
      flags: { type: "string", default: "g", pattern: "^[dgimsuvy]*$", description: "Flags" },
      mode: { type: "string", enum: ["match", "replace", "split", "test"], default: "match", description: "Mode" },
      replacement: { type: "string", default: "", description: "Replace with", placeholder: "$1" },
      group: { type: "integer", minimum: 0, maximum: 99, default: 0, description: "Group to list" },
    },
    required: ["pattern"],
  },
  limits: { desktopMB: 5, mobileMB: 1 },
  runtimes: ["browser", "node"],
  examples: ['dev regex --pattern "\\d+"', 'dev regex --pattern "(\\w+)@" --group 1', 'dev regex --pattern "\\s+" replace --replacement " "'],
};

/** Compile, with a readable error. */
export function compile(pattern, flags = "") {
  if (!pattern) throw fail("BAD_PARAM", "Enter a pattern.", "For example \\d+ matches runs of digits.");
  if (!/^[dgimsuvy]*$/.test(flags) || new Set(flags).size !== flags.length) {
    throw fail("BAD_PARAM", `"${flags}" aren't valid flags.`, "Use any of d g i m s u v y, each once.");
  }
  try {
    return new RegExp(pattern, flags);
  } catch (e) {
    throw fail("BAD_PARAM", `Invalid pattern: ${e.message.replace(/^Invalid regular expression: \/.*\/[a-z]*: /, "")}.`, "Special characters like ( [ . * + ? need a \\ in front to match literally.");
  }
}

/** Every match: { index, end, text, groups: [..], named: {..} | undefined }. */
export function findMatches(text, pattern, flags = "g", max = MAX_MATCHES) {
  const re = compile(pattern, flags.includes("g") ? flags : flags + "g");
  const out = [];
  for (const m of text.matchAll(re)) {
    out.push({ index: m.index, end: m.index + m[0].length, text: m[0], groups: m.slice(1), named: m.groups ? { ...m.groups } : undefined });
    if (out.length >= max) break;
    if (!flags.includes("g")) break; // without g, only the first match counts
  }
  return out;
}

export function run(input, { pattern, flags = "g", mode = "match", replacement = "", group = 0 }) {
  const text = toText(input);
  switch (mode) {
    case "match": {
      const ms = findMatches(text, pattern, flags);
      if (group > 0 && ms.length && group > ms[0].groups.length) {
        throw fail("BAD_PARAM", `There's no group ${group}; the pattern has ${ms[0].groups.length}.`);
      }
      return ms.map((m) => (group ? (m.groups[group - 1] ?? "") : m.text)).join("\n");
    }
    case "replace":
      return text.replace(compile(pattern, flags), replacement);
    case "split":
      return text.split(compile(pattern, flags)).join("\n");
    case "test":
      return String(compile(pattern, flags.replace("g", "")).test(text));
    default:
      throw fail("BAD_PARAM", `Unknown mode "${mode}".`);
  }
}
