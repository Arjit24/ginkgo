// Pipe engine: parse "a | b --opt x | c", check types between steps, run.
// The same engine serves the web prompt, the Flow page (#/flow/), the CLI and MCP.
// Users and agents know it as a "flow"; in code it is still a "pipe".
//
//   const plan = planPipe(registry, 'echo "Hi there" | text transform slug | security hash md5');
//   const { output, type, steps } = await runPipe(registry, plan, input?, ctxOptions?);
//
// Syntax
//   step      := tool args*                    steps are separated by an unquoted |
//   tool      := "cat name" | "cat.name" | "name"   e.g. text transform, text.transform, transform
//   args      := --key value | --key=value | --flag | --no-flag | value
//   A bare value that matches one option's choices sets it: `dev encode base64 decode`.
//   Bare numbers fill the number options in order: `security generate 32 5`.
//   A percentage sets a percent option: `images resize 50%`.
//   `echo <text>` as the first step supplies the input text.
//
// Several files: each step runs on every file, except one that puts files together
// (manifest input.together: pdf merge, pdf from-images, data csv-merge). That one takes
// them all and gives one result, at any place in the flow. See runBatch in batch.js.

import { fail, toToolError, ToolError } from "./errors.js";
import { isAssignable } from "./types.js";
import { resolveParams } from "./manifest.js";

const SYNTAX_HINT = 'Example: echo "Hello" | text transform upper | dev encode base64';

/** True if the line has a | outside quotes, i.e. it's a pipe. */
export const hasPipe = (line) => splitSegments(line).length > 1;

/** Split on | outside quotes. Throws PIPE_SYNTAX for an unclosed quote. */
export function splitSegments(line) {
  const segs = [];
  let cur = "";
  let quote = null;
  for (const ch of String(line)) {
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === "|") {
      segs.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (quote) throw fail("PIPE_SYNTAX", `A ${quote} quote is never closed.`, SYNTAX_HINT);
  segs.push(cur);
  return segs;
}

/** Words of one step; quotes group words and are removed. */
export function tokenize(segment) {
  const out = [];
  let cur = "";
  let quote = null;
  let started = false;
  for (const ch of segment) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) out.push(cur);
      cur = "";
      started = false;
    } else {
      cur += ch;
      started = true;
    }
  }
  if (started) out.push(cur);
  return out;
}

/** Text: the line as written. Returns { source, steps: [{ words, n }] }. */
export function parsePipe(line) {
  const segs = splitSegments(line).map((s) => s.trim());
  if (segs.length === 1 && !segs[0]) throw fail("PIPE_SYNTAX", "The flow is empty.", SYNTAX_HINT);
  segs.forEach((s, i) => {
    if (!s) {
      const where = i === 0 ? "at the start" : i === segs.length - 1 ? "at the end" : `between steps ${i} and ${i + 1}`;
      throw fail("PIPE_SYNTAX", `There's an empty step ${where}.`, "Each | needs a tool on both sides.");
    }
  });

  let source = null;
  const first = tokenize(segs[0]);
  if (first[0]?.toLowerCase() === "echo") {
    source = { kind: "echo", text: first.slice(1).join(" ") };
    segs.shift();
    if (!segs.length) throw fail("PIPE_SYNTAX", "Nothing to send the text to.", SYNTAX_HINT);
  }
  return { source, steps: segs.map((s, i) => ({ n: i + 1, words: tokenize(s) })) };
}

/** Find the tool a step names; returns [tool, wordsUsed]. Throws NOT_FOUND with suggestions. */
export function findTool(registry, words, n = 1) {
  const [a = "", b = ""] = words.map((w) => w.toLowerCase());
  if (registry.get(a)) return [registry.get(a), 1];
  if (b && !b.startsWith("-") && registry.get(`${a}.${b}`)) return [registry.get(`${a}.${b}`), 2];
  const byName = registry.list().filter((m) => m.id.split(".")[1] === a);
  if (byName.length === 1) return [registry.get(byName[0].id), 1];
  const asked = b && !b.startsWith("-") && !byName.length ? `${a} ${b}` : a;
  const close = registry.suggest(asked.replace(" ", "."));
  throw fail(
    "NOT_FOUND",
    `Step ${n}: no tool called "${asked}".`,
    close.length ? `Did you mean: ${close.map((id) => id.replace(".", " ")).join(", ")}?` : "Type `ls` to list tools."
  );
}

const camel = (k) => k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

/** Map a --key to the tool's real param name (accepts kebab-case and any case). */
function paramName(props, key, n, id) {
  const want = camel(key).toLowerCase();
  const hit = Object.keys(props).find((p) => p.toLowerCase() === want);
  if (!hit) {
    const known = Object.keys(props);
    throw fail("BAD_PARAM", `Step ${n} (${id}): no option "--${key}".`, known.length ? `Options: ${known.map((k) => "--" + k).join(", ")}.` : "This tool has no options.");
  }
  return hit;
}

/** words after the tool name → { params (strings), args (leftover values) } */
function readArgs(words, manifest, n) {
  const props = manifest.params?.properties ?? {};
  const params = {};
  const args = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.startsWith("--") && w.length > 2) {
      let [key, value] = w.slice(2).split(/=(.*)/s);
      const negated = value === undefined && key.startsWith("no-") ? paramNameOrNull(props, key.slice(3)) : null;
      if (negated && props[negated].type === "boolean") {
        params[negated] = false;
        continue;
      }
      const name = paramName(props, key, n, manifest.id);
      if (value === undefined) {
        const next = words[i + 1];
        if (props[name].type === "boolean" && !/^(true|false|yes|no|1|0)$/i.test(next ?? "")) value = true;
        else if (next === undefined || next.startsWith("--")) throw fail("BAD_PARAM", `Step ${n} (${manifest.id}): --${key} needs a value.`);
        else value = words[++i];
      }
      params[name] = value;
      continue;
    }
    // A bare value: an option's choice, a number for the only number option, or an argument.
    const lw = w.toLowerCase();
    const choice = Object.entries(props).filter(([k, d]) => d.enum?.some((v) => String(v).toLowerCase() === lw) && !(k in params));
    if (choice.length > 1) {
      throw fail("PIPE_SYNTAX", `Step ${n} (${manifest.id}): "${w}" could mean ${choice.map(([k]) => "--" + k).join(" or ")}.`, `Write it as --${choice[0][0]} ${w}.`);
    }
    if (choice.length === 1) {
      const [k, d] = choice[0];
      params[k] = d.enum.find((v) => String(v).toLowerCase() === lw);
      continue;
    }
    // "50%" sets a percent option: `images resize 50%`.
    const pct = /^(\d+(?:\.\d+)?)%$/.exec(w);
    const pctKey = pct && paramNameOrNull(props, "percent");
    if (pctKey && !(pctKey in params)) {
      params[pctKey] = pct[1];
      continue;
    }
    // Numbers fill the number options in order: `security generate 32 5` → length 32, count 5.
    const nums = Object.entries(props).filter(([k, d]) => (d.type === "integer" || d.type === "number") && !(k in params));
    if (/^-?\d+(\.\d+)?$/.test(w) && nums.length) {
      params[nums[0][0]] = w;
      continue;
    }
    args.push(w);
  }
  return { params, args };
}

function paramNameOrNull(props, key) {
  const want = camel(key).toLowerCase();
  return Object.keys(props).find((p) => p.toLowerCase() === want) ?? null;
}

/** Can a value of type `from` feed a step that takes `to`? Text may feed parsers. */
export function canPipe(from, to) {
  return isAssignable(from, to) || (from === "text" && (to === "json" || to === "csv" || to === "sql"));
}

/** Can a tool with this input spec take a step's output? Checks input.type and any input.also types. */
export function canTake(from, input) {
  return inputTypes(input).some((t) => canPipe(from, t));
}

/** All the types an input spec names, e.g. "json or csv". */
export function inputTypes(input) {
  return input ? [input.type, ...(input.also ?? [])] : [];
}

/**
 * Parse and check a pipe without running it. Every problem (unknown tool,
 * bad option, type mismatch) is reported here, before any work starts.
 * Returns { source, steps: [{ n, id, manifest, params, args }], inputType, outputType }.
 */
export function planPipe(registry, line) {
  const parsed = typeof line === "string" ? parsePipe(line) : line;
  const steps = parsed.steps.map(({ n, words }) => {
    const [tool, used] = findTool(registry, words, n);
    const { manifest } = tool;
    const { params, args } = readArgs(words.slice(used), manifest, n);
    let resolved;
    try {
      resolved = resolveParams(manifest.params, params);
    } catch (e) {
      throw stepError(e, n, manifest.id);
    }
    if (args.length && (n > 1 || manifest.input === null)) {
      throw fail("PIPE_SYNTAX", `Step ${n} (${manifest.id}): didn't understand "${args.join(" ")}".`, "Only the first step takes file names. Options look like --name value.");
    }
    return { n, id: manifest.id, manifest, params: resolved, given: Object.keys(params), args };
  });

  for (let i = 1; i < steps.length; i++) {
    const prev = steps[i - 1].manifest;
    const cur = steps[i].manifest;
    if (cur.input === null) {
      throw fail("PIPE_TYPE", `Step ${i + 1} (${cur.id}) makes its own output and can't take input.`, "Put it first in the flow.");
    }
    if (cur.input.multiple && !cur.input.together && (cur.input.min ?? 2) > 1) {
      throw fail("PIPE_TYPE", `Step ${i + 1} (${cur.id}) needs ${cur.input.min ?? 2} inputs, so it can only come first.`, "Put it first and drop the files it compares.");
    }
    if (!canTake(prev.output.type, cur.input)) {
      const takers = registry.forInput?.(prev.output.type)?.map((m) => m.id) ?? [];
      throw fail(
        "PIPE_TYPE",
        `Step ${i + 1} (${cur.id}) takes ${inputTypes(cur.input).join(" or ")}, but step ${i} (${prev.id}) gives ${prev.output.type}.`,
        takers.length ? `Tools that take ${prev.output.type}: ${takers.slice(0, 6).join(", ")}.` : "",
        { step: i + 1, from: prev.output.type, to: cur.input.type }
      );
    }
  }

  const first = steps[0].manifest;
  if (parsed.source && first.input === null) {
    throw fail("PIPE_TYPE", `${first.id} makes its own output, so it can't take the echo text.`, "Remove the echo step.");
  }
  if (parsed.source && first.input.multiple && (first.input.min ?? 2) > 1) {
    throw fail("PIPE_TYPE", `${first.id} needs ${first.input.min ?? 2} inputs, not one echo text.`, "Drop the files instead.");
  }
  if (parsed.source && !canTake("text", first.input)) {
    throw fail("PIPE_TYPE", `${first.id} takes ${first.input.type}, not text.`, `Drop a ${first.input.type} file instead of using echo.`);
  }
  return {
    source: parsed.source,
    steps,
    inputType: parsed.source ? "text" : (first.input?.type ?? null),
    outputType: steps.at(-1).manifest.output.type,
  };
}

/** An error with the step it came from in front. */
export function stepError(e, n, id) {
  const t = toToolError(e);
  if (/^Step \d+/.test(t.message)) return t;
  return new ToolError(t.code, `Step ${n} (${id}): ${t.message}`, t.hint, { ...(t.details ?? {}), step: n });
}

/** Objects (e.g. word-count stats) travel between steps as JSON text. */
export function between(value) {
  if (typeof value === "string" || value instanceof Uint8Array || value == null) return value;
  return JSON.stringify(value, null, 2);
}

/** Does this step put files together, but got too few (`n`) to do so? Then it's skipped. */
export const nothingToJoin = ({ manifest: { input } }, n) => !!input?.together && n < (input.min ?? 2);

/**
 * Run a plan (or a line). `input` is the first step's input (text or bytes);
 * leave it out when the pipe starts with echo or a generator. This is one job on
 * one input, so a later step that puts files together has nothing to do and is
 * skipped if it needs two; runBatch (batch.js) runs a flow over several files.
 * Returns { output, type, ms, steps: [{ n, id, ms }] }.
 */
export async function runPipe(registry, planOrLine, input, ctxOptions = {}) {
  const plan = typeof planOrLine === "string" ? planPipe(registry, planOrLine) : planOrLine;
  const { steps } = plan;
  let value = plan.source ? plan.source.text : input;
  if (value == null && steps[0].manifest.input !== null) {
    throw fail("BAD_INPUT", `${steps[0].id} needs input.`, 'Drop a file first, or start the flow with echo "some text".');
  }
  const t0 = performance.now();
  const timings = [];
  const onProgress = ctxOptions.onProgress ?? (() => {});
  for (const [i, step] of steps.entries()) {
    if (i > 0 && nothingToJoin(step, 1)) continue;
    try {
      const { output, ms } = await registry.run(step.id, i === 0 && step.manifest.input === null ? null : value, step.params, {
        ...ctxOptions,
        inputNames: i === 0 ? ctxOptions.inputNames : undefined,
        onProgress: (f, note) => onProgress((i + f) / steps.length, note ? `${step.id}: ${note}` : step.id),
      });
      value = i < steps.length - 1 ? between(output) : output;
      timings.push({ n: step.n, id: step.id, ms });
    } catch (e) {
      throw stepError(e, step.n, step.id);
    }
  }
  onProgress(1, "done");
  return { output: value, type: plan.outputType, ms: performance.now() - t0, steps: timings };
}

/** A word of a flow line, in quotes if it needs them. */
export const quote = (v) => {
  const s = String(v);
  if (/^[^\s"'|]+$/.test(s)) return s;
  if (!s.includes('"')) return `"${s}"`;
  // With both kinds of quote, each " goes in its own '…', as in a shell: "a'b"'"'"c"
  return s.includes("'") ? `"${s.replaceAll('"', `"'"'"`)}"` : `'${s}'`;
};

const enumOwners = (m, v) =>
  Object.values(m.params?.properties ?? {}).filter((d) => d.enum?.some((e) => String(e).toLowerCase() === String(v).toLowerCase())).length;

/** The canonical text of a plan: only options that differ from their defaults. */
export function pipeToLine(plan) {
  const parts = plan.steps.map(({ manifest, params, args, given = [] }) => {
    const words = [manifest.id.replace(".", " "), ...args.map(quote)];
    for (const [k, def] of Object.entries(manifest.params?.properties ?? {})) {
      if (!(k in params) || (params[k] === def.default && !given.includes(k))) continue;
      if (def.type === "boolean") words.push(params[k] ? `--${k}` : `--no-${k}`);
      else if (def.enum && enumOwners(manifest, params[k]) === 1) words.push(String(params[k]));
      else words.push(`--${k}`, quote(params[k]));
    }
    return words.join(" ");
  });
  if (plan.source) parts.unshift(`echo ${quote(plan.source.text)}`);
  return parts.join(" | ");
}
