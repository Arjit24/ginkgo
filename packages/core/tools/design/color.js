// design.color — convert colours between HEX, RGB, HSL, OKLCH and CSS names.
import { fail } from "../../errors.js";
import { toText } from "../shared.js";
import { parseColor, format } from "./color-math.js";

export const FORMATS = ["hex", "rgb", "hsl", "oklch", "name"];

export const manifest = {
  id: "design.color",
  title: "Colour converter",
  description: "Convert colours between HEX, RGB, HSL, OKLCH and CSS names, one per line.",
  category: "design",
  tags: ["color", "colour", "hex", "rgb", "hsl", "oklch", "css", "picker", "convert"],
  input: { type: "text" },
  output: { type: "text" },
  params: {
    type: "object",
    properties: {
      to: { type: "string", enum: ["all", ...FORMATS], default: "all", description: "Convert to" },
    },
  },
  limits: { desktopMB: 1, mobileMB: 1 },
  runtimes: ["browser", "node"],
  examples: ['echo "#e3261b" | design color', "design color --to oklch"],
};

/** Every format for one colour: { hex, rgb, hsl, oklch, name }. */
export const describe = (c) => Object.fromEntries(FORMATS.map((f) => [f, format[f](c)]));

export function run(input, { to = "all" } = {}) {
  const text = toText(input);
  if (!text.trim()) throw fail("BAD_INPUT", "There's no colour to convert.", "Enter one like #e3261b, rgb(227 38 27) or tomato.");
  return text
    .split(/\r?\n/)
    .map((line, i) => {
      if (!line.trim()) return "";
      let c;
      try {
        c = parseColor(line);
      } catch (e) {
        throw lines(text) > 1 ? fail(e.code, `Line ${i + 1}: ${e.message}`, e.hint, { line: i + 1 }) : e;
      }
      if (to === "all") return Object.values(describe(c)).filter(Boolean).join("\n");
      return format[to](c) || "(no CSS name)";
    })
    .join(to === "all" ? "\n\n" : "\n");
}

const lines = (t) => t.split(/\r?\n/).filter((l) => l.trim()).length;
