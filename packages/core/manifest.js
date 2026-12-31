// Manifest format + validation, and parameter checking.
// A manifest is written once per tool and generates the registry, CLI help,
// MCP tool list, WebMCP registrations, man pages and llms.txt.
//
// {
//   id: "pdf.merge",                 // "<category>.<name>", lowercase
//   title: "Merge PDFs",
//   description: "Combine several PDFs into one.",
//   category: "pdf",
//   tags: ["combine", "join"],
//   input:  { type: "pdf", multiple: true },   // or null for generators; together: true if it makes
//                                              // one file of them all, so a flow gives it every file
//   output: { type: "pdf" },                   // note: a line for the help page, if the type doesn't say it all
//   params: { type: "object", properties: {...}, required: [...] }, // JSON Schema subset
//   limits: { desktopMB: 500, mobileMB: 100 },
//   runtimes: ["browser", "node"],
//   examples: ["pdf merge a.pdf b.pdf"],
// }

import { fail } from "./errors.js";
import { isType } from "./types.js";

export const CATEGORIES = Object.freeze({
  pdf: "PDF",
  images: "Images",
  data: "Data",
  sql: "SQL",
  dev: "Developer",
  text: "Text",
  design: "Design",
  security: "Security",
  utils: "Utilities",
});

export const RUNTIMES = Object.freeze(["browser", "node"]);

const ID_RE = /^[a-z][a-z0-9]*\.[a-z][a-z0-9-]*$/;

/** Returns a list of problems; empty means the manifest is valid. */
export function manifestProblems(m) {
  const p = [];
  if (!m || typeof m !== "object") return ["manifest must be an object"];
  if (!ID_RE.test(m.id ?? "")) p.push(`id "${m.id}" must look like "category.name"`);
  if (!m.title) p.push("title is required");
  if (!Object.hasOwn(CATEGORIES, m.category)) p.push(`unknown category "${m.category}"`);
  if (m.id && m.category && !m.id.startsWith(m.category + ".")) p.push("id must start with the category");
  if (m.input !== null && !isType(m.input?.type)) p.push(`input.type "${m.input?.type}" is not a known type`);
  if (m.input?.also !== undefined && (!Array.isArray(m.input.also) || m.input.also.some((t) => !isType(t))))
    p.push("input.also must be a list of known types");
  if (m.input?.together && !m.input.multiple) p.push("input.together needs input.multiple");
  if (!isType(m.output?.type)) p.push(`output.type "${m.output?.type}" is not a known type`);
  if (m.params && m.params.type !== "object") p.push('params must be a JSON Schema with type "object"');
  if (!Array.isArray(m.runtimes) || !m.runtimes.length || m.runtimes.some((r) => !RUNTIMES.includes(r)))
    p.push(`runtimes must be a non-empty subset of ${RUNTIMES.join(", ")}`);
  if (m.tags && !Array.isArray(m.tags)) p.push("tags must be an array");
  return p;
}

/** Throws if invalid; returns a frozen, normalised manifest. */
export function defineManifest(m) {
  const problems = manifestProblems(m);
  if (problems.length) throw fail("INTERNAL", `Invalid manifest ${m?.id ?? "?"}: ${problems.join("; ")}`);
  return Object.freeze({
    description: "",
    tags: [],
    params: { type: "object", properties: {} },
    limits: {},
    examples: [],
    ...m,
  });
}

/**
 * Check params against the manifest schema, fill defaults, coerce strings
 * from the prompt/CLI ("90" → 90, "true" → true). Supports the subset of
 * JSON Schema we use: type, enum, minimum, maximum, minLength, maxLength,
 * pattern, default, required.
 */
export function resolveParams(schema = { type: "object", properties: {} }, given = {}) {
  const props = schema.properties ?? {};
  const out = {};
  for (const key of Object.keys(given)) {
    if (!Object.hasOwn(props, key)) {
      throw fail("BAD_PARAM", `Unknown parameter "${key}".`, `Known parameters: ${Object.keys(props).join(", ") || "none"}.`);
    }
  }
  for (const [key, def] of Object.entries(props)) {
    let v = given[key];
    if (v === undefined) {
      if (def.default !== undefined) out[key] = structuredClone(def.default);
      else if (schema.required?.includes(key)) throw fail("BAD_PARAM", `Missing parameter "${key}".`, def.description ?? "");
      continue;
    }
    v = coerce(v, def.type, key);
    if (def.enum && !def.enum.includes(v))
      throw fail("BAD_PARAM", `"${key}" must be one of: ${def.enum.join(", ")}.`);
    if (typeof v === "number") {
      if (def.minimum !== undefined && v < def.minimum) throw fail("BAD_PARAM", `"${key}" must be ≥ ${def.minimum}.`);
      if (def.maximum !== undefined && v > def.maximum) throw fail("BAD_PARAM", `"${key}" must be ≤ ${def.maximum}.`);
    }
    if (typeof v === "string") {
      if (def.minLength !== undefined && v.length < def.minLength)
        throw fail("BAD_PARAM", `"${key}" must be at least ${def.minLength} characters.`);
      if (def.maxLength !== undefined && v.length > def.maxLength)
        throw fail("BAD_PARAM", `"${key}" must be at most ${def.maxLength} characters.`);
      if (def.pattern && !new RegExp(def.pattern).test(v)) throw fail("BAD_PARAM", `"${key}" has the wrong format.`);
    }
    out[key] = v;
  }
  return out;
}

function coerce(v, type, key) {
  const bad = () => fail("BAD_PARAM", `"${key}" must be a ${type}.`);
  switch (type) {
    case "number":
    case "integer": {
      const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
      if (typeof n !== "number" || Number.isNaN(n)) throw bad();
      if (type === "integer" && !Number.isInteger(n)) throw bad();
      return n;
    }
    case "boolean":
      if (typeof v === "boolean") return v;
      if (v === "true" || v === "1" || v === "yes") return true;
      if (v === "false" || v === "0" || v === "no") return false;
      throw bad();
    case "string":
      if (typeof v !== "string") throw bad();
      return v;
    case "array":
      if (!Array.isArray(v)) throw bad();
      return v;
    default:
      return v;
  }
}
