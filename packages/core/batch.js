// Batch: run one pipe over many files, one file at a time, up to a step that puts
// files together (togetherAt), which takes them all and gives one result.
// The same engine serves the CLI (a folder or several files), the web pipe page
// (several dropped files → a zip) and MCP. A file that fails never stops the rest,
// but nothing is put together with a file missing: that would be a wrong answer.
//
//   checkBatchable(plan);
//   const { results, ok, failed } = await runBatch(registry, plan, [{ name: "a/q.sql", input: "select 1" }]);
//   results[0] → { name, outName, ok, output | error, ms }

import { fail, toToolError } from "./errors.js";
import { detectType, isAssignable } from "./types.js";
import { runPipe, inputTypes, stepError, between, nothingToJoin } from "./pipe.js";
import { imageFormat, EXT as IMAGE_EXT } from "./tools/images/meta.js";

/** File extension for each output type. */
export const EXT = { json: "json", csv: "csv", sql: "sql", text: "txt", pdf: "pdf", image: "png", zip: "zip" };

/** The step (0-based) that puts all the files together into one, or -1 if every file gives its own result. */
export const togetherAt = (plan) => plan.steps.findIndex((s) => s.manifest.input?.together);

/** Throws PIPE_TYPE if this plan can't run on several files. */
export function checkBatchable(plan) {
  const first = plan.steps[0];
  if (plan.source) throw fail("PIPE_TYPE", "A flow that starts with echo has no files to batch.", "Drop the echo step.");
  if (first.manifest.input === null) throw fail("PIPE_TYPE", `${first.id} makes its own output, so there are no files to run it on.`);
  const { multiple, together, min = 2 } = first.manifest.input;
  if (multiple && !together && min > 1) throw fail("PIPE_TYPE", `${first.id} compares ${min} files as one job, so it can't run file by file.`);
}

/**
 * The output file's name: same path, with the extension of the output type when
 * the kind of file changes. A text tool keeps the name (upper-casing a .csv stays .csv).
 */
export function batchOutputName(name, outputType, inputType, output) {
  // An image keeps its type but may change format (photo.png → photo.jpg): go by the bytes.
  // Audio tools write WAV (song.mp3 → song.wav).
  if (outputType === "audio" && output instanceof Uint8Array && output[0] === 0x52 && output[1] === 0x49 && output[8] === 0x57) {
    return /\.wav$/i.test(name) ? name : name.replace(/(\.[^./]+)?$/, ".wav");
  }
  const fmt = outputType === "image" && output instanceof Uint8Array ? imageFormat(output) : null;
  if (fmt) {
    const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
    if (ext === IMAGE_EXT[fmt] || (fmt === "jpeg" && ext === "jpeg")) return name;
    const slash = name.lastIndexOf("/") + 1;
    const dot = name.lastIndexOf(".");
    return `${dot > slash ? name.slice(0, dot) : name}.${IMAGE_EXT[fmt]}`;
  }
  // SVG text (a chart, a QR code) is saved as .svg, not .txt.
  if (outputType === "text" && typeof output === "string" && imageFormat(new TextEncoder().encode(output.slice(0, 512))) === "svg") {
    if (/\.svg$/i.test(name)) return name;
    const slash = name.lastIndexOf("/") + 1;
    const dot = name.lastIndexOf(".");
    return `${dot > slash ? name.slice(0, dot) : name}.svg`;
  }
  if (!EXT[outputType] || detectType({ name }) === outputType) return name;
  if (outputType === "text" && inputType === "text") return name;
  const slash = name.lastIndexOf("/") + 1;
  const dot = name.lastIndexOf(".");
  const stem = dot > slash ? name.slice(0, dot) : name;
  return `${stem}.${EXT[outputType]}`;
}

/**
 * Is this file the kind the pipe's first step takes? Used to pick files out of a
 * folder, so it's strict: a .txt file isn't picked for a CSV tool.
 */
export function wantsFile(plan, { name, head }) {
  const type = detectType({ name, head });
  return inputTypes(plan.steps[0].manifest.input).some((t) => isAssignable(type, t));
}

const baseName = (name) => name.slice(name.lastIndexOf("/") + 1);

/**
 * One step of a flow on several files. items: [{ name, value } | { name, error }].
 * A step that puts files together gives one item, { name, value, from: how many };
 * any other gives one per file, and a file that failed stays failed.
 * onItem(i, n) is called before each file. The Flow page runs its steps with this.
 */
export async function runStep(registry, step, items, ctxOptions = {}) {
  const { onItem, ...ctx } = ctxOptions;
  const { manifest, n, id, params } = step;
  const { together, multiple } = manifest.input;
  if (nothingToJoin(step, items.length)) return items;
  if (together && items.length > 1) {
    const bad = items.filter((it) => it.error);
    if (bad.length) {
      throw fail("BAD_INPUT",
        `${bad.length} of ${items.length} files couldn't be used, so nothing was put together. ${baseName(bad[0].name)}: ${bad[0].error.message.replace(/^Step \d+ \([^)]*\): /, "")}`,
        `Take ${bad.length === 1 ? "it" : "them"} out, or fix ${bad.length === 1 ? "it" : "them"}, and try again.`, { files: bad.map((it) => it.name) });
    }
    try {
      const { output } = await registry.run(id, items.map((it) => it.value), params, { ...ctx, inputNames: items.map((it) => baseName(it.name)) });
      return [{ name: "combined", value: between(output), from: items.length }];
    } catch (e) {
      throw stepError(e, n, id);
    }
  }
  const out = [];
  for (const [i, it] of items.entries()) {
    if (ctx.signal?.aborted) throw fail("CANCELLED", "Cancelled.");
    onItem?.(i, items.length);
    if (it.error) {
      out.push(it);
      continue;
    }
    try {
      const { output } = await registry.run(id, multiple ? [it.value] : it.value, params, { ...ctx, inputNames: [baseName(it.name)] });
      out.push({ ...it, value: between(output) });
    } catch (e) {
      out.push({ name: it.name, error: stepError(e, n, id) });
    }
  }
  return out;
}

/** The name of the one file made from several, e.g. "combined.pdf". */
function combinedName(outputType, output) {
  const name = batchOutputName("combined", outputType, null, output);
  return name.includes(".") ? name : `${name}.${EXT[outputType] ?? "bin"}`;
}

/** A plan with a step that puts files together: step by step, all files at once. */
async function runTogether(registry, plan, items, ctx, onFile) {
  const t0 = performance.now();
  let now = items.map(({ name, input }) => ({ name, value: input }));
  for (const step of plan.steps) now = await runStep(registry, step, now, ctx);
  const inType = plan.steps[0].manifest.input.type;
  const ms = performance.now() - t0;
  const results = now.map(({ name, value, error, from }) => error
    ? { name, outName: name, ok: false, error, ms }
    : { name, outName: from ? combinedName(plan.outputType, value) : batchOutputName(name, plan.outputType, inType, value), ok: true, output: value, ...(from && { from }), ms });
  results.forEach((r, i) => onFile?.(r, i, results.length));
  const ok = results.filter((r) => r.ok).length;
  return { results, ok, failed: results.length - ok, ms };
}

/**
 * Run a plan on each item ({ name, input }). ctxOptions.onFile(result, i, n) is
 * called after each file. Returns { results, ok, failed, ms }. If a step puts the
 * files together there's one result, with `from`: how many files went into it.
 */
export async function runBatch(registry, plan, items, ctxOptions = {}) {
  checkBatchable(plan);
  const { onFile, ...ctx } = ctxOptions;
  if (togetherAt(plan) >= 0) return runTogether(registry, plan, items, { ...ctx, onProgress: undefined }, onFile);
  const multiple = plan.steps[0].manifest.input.multiple;
  const t0 = performance.now();
  const results = [];
  for (const [i, { name, input }] of items.entries()) {
    if (ctx.signal?.aborted) throw fail("CANCELLED", "Batch cancelled.");
    const t = performance.now();
    const result = { name, outName: batchOutputName(name, plan.outputType, plan.steps[0].manifest.input.type) };
    try {
      const { output } = await runPipe(registry, plan, multiple ? [input] : input, { ...ctx, inputNames: [baseName(name)], onProgress: undefined });
      Object.assign(result, { ok: true, output, outName: batchOutputName(name, plan.outputType, plan.steps[0].manifest.input.type, output) });
    } catch (e) {
      Object.assign(result, { ok: false, error: toToolError(e) });
    }
    result.ms = performance.now() - t;
    results.push(result);
    onFile?.(result, i, items.length);
  }
  const ok = results.filter((r) => r.ok).length;
  return { results, ok, failed: results.length - ok, ms: performance.now() - t0 };
}
