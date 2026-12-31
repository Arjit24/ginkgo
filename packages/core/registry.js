// Tool registry + the single entry point every interface uses to run a tool.
// A tool module is { manifest, run(inputs, params, ctx) }, and for a tool that also
// works on files too big to hold, stream(source, sink, params, ctx).

import { fail, toToolError } from "./errors.js";
import { CATEGORIES, defineManifest, resolveParams } from "./manifest.js";
import { createContext } from "./context.js";
import { isWorkbook, workbookInputs } from "./tools/data/xlsx.js";

/**
 * @param {object[]} tools
 * @param {object} [defaults] context options every run starts from, e.g. the
 *   web app's { services: { image } }; a run's own options win.
 */
export function createRegistry(tools = [], defaults = {}) {
  const byId = new Map();

  /** The part run() and stream() share: the context, the options, and errors as ToolErrors. */
  async function finish({ manifest }, params, ctxOptions, t0, job) {
    const ctx = createContext({
      ...defaults,
      ...ctxOptions,
      services: { ...defaults.services, ...ctxOptions.services },
    });
    if (!manifest.runtimes.includes(ctx.runtime)) {
      throw fail("UNSUPPORTED", `"${manifest.id}" doesn't run in ${ctx.runtime}.`, `Supported: ${manifest.runtimes.join(", ")}.`);
    }
    try {
      const resolved = resolveParams(manifest.params, params);
      ctx.checkCancelled();
      const output = await job(resolved, ctx);
      return { output, ms: performance.now() - t0 };
    } catch (err) {
      throw toToolError(err);
    }
  }

  const api = {
    register(tool) {
      if (typeof tool?.run !== "function") throw fail("INTERNAL", "A tool must export a run() function.");
      const manifest = defineManifest(tool.manifest);
      if (byId.has(manifest.id)) throw fail("INTERNAL", `Tool "${manifest.id}" is registered twice.`);
      byId.set(manifest.id, Object.freeze({ manifest, run: tool.run, stream: tool.stream }));
      return api;
    },
    get(id) {
      return byId.get(id) ?? null;
    },
    /** Like get(), but throws NOT_FOUND with a "did you mean" hint. */
    require(id) {
      const t = byId.get(id);
      if (t) return t;
      const close = api.suggest(id);
      throw fail("NOT_FOUND", `No tool called "${id}".`, close.length ? `Did you mean: ${close.join(", ")}?` : "Type `help` to list tools.");
    },
    /** Closest tool ids to a (possibly misspelled) name, for "did you mean". */
    suggest(name, max = 3) {
      const q = String(name).toLowerCase();
      const bySearch = api.search(q.replace(/[._-]/g, " ")).map((m) => m.id);
      const byDistance = api
        .list()
        .map((m) => [Math.min(distance(q, m.id), distance(q, m.id.split(".")[1])), m.id])
        .filter(([d]) => d <= Math.max(2, Math.floor(q.length / 4)))
        .sort((a, b) => a[0] - b[0])
        .map(([, id]) => id);
      return [...new Set([...bySearch, ...byDistance])].slice(0, max);
    },
    list() {
      return [...byId.values()].map((t) => t.manifest);
    },
    get size() {
      return byId.size;
    },
    /** { category: [manifest, …] } in CATEGORIES order, empty ones included. */
    byCategory() {
      const out = Object.fromEntries(Object.keys(CATEGORIES).map((c) => [c, []]));
      for (const m of api.list()) out[m.category].push(m);
      for (const list of Object.values(out)) list.sort((a, b) => a.title.localeCompare(b.title));
      return out;
    },
    /** Fuzzy-ish search over id, title, tags, description. Best match first. */
    search(query) {
      const words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
      if (!words.length) return api.list();
      const scored = [];
      for (const m of api.list()) {
        const hay = {
          id: m.id.toLowerCase(),
          title: m.title.toLowerCase(),
          tags: m.tags.join(" ").toLowerCase(),
          desc: m.description.toLowerCase(),
        };
        let score = 0;
        for (const w of words) {
          if (hay.id === w || hay.id.endsWith("." + w)) score += 10;
          else if (hay.id.includes(w)) score += 6;
          if (hay.title.startsWith(w)) score += 5;
          else if (hay.title.includes(w)) score += 4;
          if (hay.tags.includes(w)) score += 3;
          if (hay.desc.includes(w)) score += 1;
        }
        // every word must match somewhere
        if (words.every((w) => Object.values(hay).some((h) => h.includes(w)))) scored.push([score, m]);
      }
      return scored.sort((a, b) => b[0] - a[0]).map(([, m]) => m);
    },
    /** Tools that accept a given input type (for "drop a file → suggestions"). */
    forInput(type) {
      return api.list().filter((m) => {
        const types = inputTypes(m.input);
        return types.includes(type) || (type === "xlsx" && types.includes("csv")) || (types.includes("text") && ["json", "csv", "sql"].includes(type));
      });
    },
    /**
     * Run a tool by id. Validates params, builds ctx, and always rejects with
     * a ToolError. Returns { output, ms }.
     */
    async run(id, inputs, params = {}, ctxOptions = {}) {
      const tool = api.require(id);
      const t0 = performance.now();
      // A CSV tool given an Excel workbook gets its first sheet; one that queries several files gets every sheet.
      if (inputTypes(tool.manifest.input).includes("csv") && [inputs].flat().some(isWorkbook)) {
        try {
          const read = await workbookInputs(inputs, ctxOptions.inputNames, tool.manifest.input.multiple && !tool.manifest.input.together);
          inputs = read.inputs;
          ctxOptions = { ...ctxOptions, inputNames: read.names };
        } catch (err) {
          throw toToolError(err);
        }
      }
      return finish(tool, params, ctxOptions, t0, (resolved, ctx) => tool.run(inputs, resolved, ctx));
    },
    /**
     * Run a tool that reads its input bit by bit and writes several files, so the input
     * never has to fit in memory. `source` and `sink` are what differs between Node and
     * the browser (data/csv-pieces.js says what they hold). Returns { output, ms }, the
     * output being what was written, not the files.
     */
    async stream(id, source, sink, params = {}, ctxOptions = {}) {
      const tool = api.require(id);
      if (!tool.stream) throw fail("UNSUPPORTED", `"${id}" can't work on a file bit by bit.`);
      return finish(tool, params, ctxOptions, performance.now(), (resolved, ctx) => tool.stream(source, sink, resolved, ctx));
    },
  };

  for (const t of tools) api.register(t);
  return api;
}

/** All the types an input spec names. */
const inputTypes = (input) => (input ? [input.type, ...(input.also ?? [])] : []);

/** Levenshtein edit distance (small strings only). */
function distance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}
