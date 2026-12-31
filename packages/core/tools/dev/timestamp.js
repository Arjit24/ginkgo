// dev.timestamp — convert Unix timestamps and dates, one per line.
import { fail } from "../../errors.js";
import { toText } from "../shared.js";

export const manifest = {
  id: "dev.timestamp",
  title: "Timestamp converter",
  description: "Convert Unix timestamps to dates and dates to Unix timestamps, one per line.",
  category: "dev",
  tags: ["unix", "epoch", "date", "time", "iso", "8601", "utc", "convert"],
  input: { type: "text" },
  output: { type: "text" },
  params: {
    type: "object",
    properties: {
      to: { type: "string", enum: ["iso", "unix", "unixms", "http", "local"], default: "iso", description: "Convert to" },
      unit: { type: "string", enum: ["auto", "s", "ms"], default: "auto", description: "Numbers are" },
    },
  },
  limits: { desktopMB: 10, mobileMB: 5 },
  runtimes: ["browser", "node"],
  examples: ["dev timestamp --to iso", "dev timestamp --to unix"],
};

const NUMBER = /^[+-]?\d+(\.\d+)?$/;
const localFmt = () => new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "long" });

/** One input line → milliseconds since the epoch, or NaN. */
export function toMillis(s, unit = "auto") {
  const t = s.trim();
  if (t.toLowerCase() === "now") return Date.now();
  if (NUMBER.test(t)) {
    const n = Number(t);
    // auto: 12+ digits can only sensibly be milliseconds (seconds would be after year 5000)
    const ms = unit === "ms" || (unit === "auto" && Math.abs(n) >= 1e11);
    return ms ? n : n * 1000;
  }
  return Date.parse(t);
}

export function run(input, { to = "iso", unit = "auto" } = {}) {
  const text = toText(input);
  if (!text.trim()) throw fail("BAD_INPUT", "There's nothing to convert.", 'Enter a Unix timestamp like 1700000000, a date like 2024-05-01T12:00:00Z, or "now".');
  const fmt = to === "local" ? localFmt() : null;

  return text
    .split(/\r?\n/)
    .map((line, i) => {
      if (!line.trim()) return "";
      const ms = toMillis(line, unit);
      const date = new Date(ms);
      if (Number.isNaN(date.getTime())) {
        throw fail(
          "BAD_INPUT",
          `Line ${i + 1}: can't read "${line.trim().slice(0, 40)}" as a date or timestamp.`,
          "Use a Unix timestamp (1700000000), a date like 2024-05-01 or 2024-05-01T12:00:00Z, or \"now\".",
          { line: i + 1 }
        );
      }
      switch (to) {
        case "iso":
          return date.toISOString();
        case "unix":
          return String(Math.floor(ms / 1000));
        case "unixms":
          return String(Math.round(ms));
        case "http":
          return date.toUTCString();
        case "local":
          return fmt.format(date);
        default:
          throw fail("BAD_PARAM", `Unknown output "${to}".`);
      }
    })
    .join("\n");
}
