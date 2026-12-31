// Text docs generated from manifests: man pages for the CLI, descriptions for MCP.
import { CATEGORIES } from "./manifest.js";

/** "data.csv-json" → "data csv-json" (how tools are typed on the command line). */
export const commandName = (id) => id.replace(".", " ");

function optionLine(name, def) {
  const kind = def.enum ? def.enum.join("|") : def.type === "boolean" ? "" : def.type === "integer" || def.type === "number" ? "n" : "text";
  const flag = def.type === "boolean" ? `--${name} / --no-${name}` : `--${name} ${kind}`;
  const bits = [def.description];
  if (def.default !== undefined && def.default !== "") bits.push(`default: ${JSON.stringify(def.default)}`);
  if (def.minimum !== undefined || def.maximum !== undefined) bits.push(`range ${def.minimum ?? "…"}–${def.maximum ?? "…"}`);
  return { flag, text: bits.filter(Boolean).join("; ") };
}

/** A man-page style help text for one tool. */
export function manPage(m) {
  const input = m.input === null ? "none (makes its own output)" : `${[m.input.type, ...(m.input.also ?? [])].join(" or ")}${m.input.multiple ? `, ${m.input.min ?? 1} or more files` : ""}`;
  const opts = Object.entries(m.params?.properties ?? {}).map(([k, d]) => optionLine(k, d));
  const w = Math.max(0, ...opts.map((o) => o.flag.length));
  return [
    `${commandName(m.id)} — ${m.title}`,
    "",
    m.description,
    "",
    `Category: ${CATEGORIES[m.category]}    Input: ${input}    Output: ${m.output.type}`,
    ...(m.output.note ? [m.output.note] : []),
    "",
    "Options:",
    ...(opts.length ? opts.map((o) => `  ${o.flag.padEnd(w)}  ${o.text}`) : ["  (none)"]),
    "",
    "A bare value that matches an option's choices sets it, e.g. `dev encode base64 decode`.",
    ...(m.examples?.length ? ["", "Examples:", ...m.examples.map((e) => `  ${e}`)] : []),
  ].join("\n");
}

/** One line per tool, grouped by category. */
export function toolIndex(registry) {
  const lines = [];
  for (const [cat, list] of Object.entries(registry.byCategory())) {
    if (!list.length) continue;
    lines.push(`${CATEGORIES[cat]}:`);
    const w = Math.max(...list.map((m) => commandName(m.id).length));
    for (const m of list) lines.push(`  ${commandName(m.id).padEnd(w)}  ${m.title}`);
  }
  return lines.join("\n");
}

export const PIPE_GUIDE = [
  "A flow chains tools with |, like a Unix pipe: each step's output is the next step's input.",
  "  Tools are named `category name` (text transform), `category.name` or just `name`.",
  "  Options: --key value, --key=value, --flag, --no-flag, or a bare choice (`base64`, `md5`).",
  "  Bare numbers fill number options in order (`security generate 32 5`); a percentage sets a percent option (`images resize 50%`).",
  '  `echo "text"` as the first step supplies text input.',
  "  Types are checked before anything runs; errors name the step.",
  "  Several files or a folder: every step runs on each file. pdf merge, pdf from-images and data csv-merge put all the files into one, at any step (`images strip | pdf from-images`).",
  '  Example: echo "Crème brûlée" | text transform slug | security hash md5',
].join("\n");
