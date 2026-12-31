import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ToolError, toToolError, formatError, fail,
  detectType, isAssignable, TYPE_NAMES,
  manifestProblems, defineManifest, resolveParams,
  createRegistry, createContext, tools,
} from "../../packages/core/index.js";

// A tiny fixture tool, so registry tests don't depend on real tools.
const upper = {
  manifest: {
    id: "text.upper",
    title: "Uppercase",
    description: "Make text upper case",
    category: "text",
    tags: ["case", "caps"],
    input: { type: "text" },
    output: { type: "text" },
    params: { type: "object", properties: { repeat: { type: "integer", minimum: 1, maximum: 3, default: 1 } } },
    runtimes: ["browser", "node"],
  },
  run: (input, { repeat }) => input.toUpperCase().repeat(repeat),
};

test("errors: structured, serialisable, formatted", () => {
  const e = fail("BAD_PARAM", "nope", "try again");
  assert.ok(e instanceof ToolError);
  assert.deepEqual(JSON.parse(JSON.stringify(e)), { code: "BAD_PARAM", message: "nope", hint: "try again" });
  assert.equal(formatError(e), "error[BAD_PARAM]: nope\n  hint: try again");
  assert.equal(toToolError(new Error("x")).code, "INTERNAL");
  assert.equal(toToolError(Object.assign(new Error("a"), { name: "AbortError" })).code, "CANCELLED");
  assert.equal(toToolError(new RangeError("Array buffer allocation failed")).code, "OUT_OF_MEMORY");
  assert.equal(new ToolError("NOT_A_CODE", "m").code, "INTERNAL");
});

test("types: detect by magic bytes, extension, mime", () => {
  const b = (...xs) => new Uint8Array(xs);
  assert.equal(detectType({ name: "x.bin", head: b(0x25, 0x50, 0x44, 0x46, 0x2d) }), "pdf");
  assert.equal(detectType({ name: "photo", head: b(0x89, 0x50, 0x4e, 0x47) }), "image");
  // a name that isn't a string (e.g. a list index) must not throw
  assert.equal(detectType({ name: 3 }), detectType({ name: "3" }));
  assert.equal(detectType({ head: b(0xff, 0xd8, 0xff, 0xe0) }), "image");
  const webp = b(0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50);
  assert.equal(detectType({ head: webp }), "image");
  assert.equal(detectType({ name: "data.CSV" }), "csv");
  assert.equal(detectType({ name: "a.json" }), "json");
  assert.equal(detectType({ mime: "audio/mpeg" }), "audio");
  assert.equal(detectType({ mime: "text/x-weird" }), "text");
  assert.equal(detectType({ name: "noext" }), "bytes");
  assert.ok(TYPE_NAMES.includes("video"));
});

test("types: assignability for pipes", () => {
  assert.ok(isAssignable("pdf", "pdf"));
  assert.ok(isAssignable("pdf", "bytes"));
  assert.ok(isAssignable("json", "text"));
  assert.ok(!isAssignable("text", "json"));
  assert.ok(!isAssignable("image", "pdf"));
});

test("manifest: validation catches mistakes", () => {
  assert.deepEqual(manifestProblems(upper.manifest), []);
  const bad = manifestProblems({ id: "Bad", category: "nope", input: { type: "x" }, output: {}, runtimes: [] });
  assert.ok(bad.length >= 5);
  assert.deepEqual(manifestProblems({ ...upper.manifest, input: null }), []); // generators have no input
  assert.match(manifestProblems({ ...upper.manifest, id: "pdf.upper" }).join(), /start with the category/);
  assert.throws(() => defineManifest({ id: "x" }), ToolError);
  const m = defineManifest(upper.manifest);
  assert.ok(Object.isFrozen(m));
  assert.deepEqual(m.examples, []);
});

test("manifest: params get defaults, coercion and checks", () => {
  const schema = {
    type: "object",
    properties: {
      angle: { type: "integer", enum: [90, 180, 270], default: 90 },
      quality: { type: "number", minimum: 0, maximum: 1 },
      keep: { type: "boolean", default: false },
      name: { type: "string", pattern: "^[a-z]+$" },
    },
    required: ["quality"],
  };
  assert.deepEqual(resolveParams(schema, { quality: "0.5" }), { angle: 90, quality: 0.5, keep: false });
  assert.deepEqual(resolveParams(schema, { quality: 1, angle: "180", keep: "yes" }), { angle: 180, quality: 1, keep: true });
  const code = (fn) => {
    try { fn(); } catch (e) { return e.code; }
  };
  assert.equal(code(() => resolveParams(schema, {})), "BAD_PARAM"); // missing required
  assert.equal(code(() => resolveParams(schema, { quality: 2 })), "BAD_PARAM"); // > max
  assert.equal(code(() => resolveParams(schema, { quality: 0, angle: 45 })), "BAD_PARAM"); // enum
  assert.equal(code(() => resolveParams(schema, { quality: "abc" })), "BAD_PARAM"); // NaN
  assert.equal(code(() => resolveParams(schema, { quality: 0, nope: 1 })), "BAD_PARAM"); // unknown
  assert.equal(code(() => resolveParams(schema, { quality: 0, name: "A1" })), "BAD_PARAM"); // pattern
});

test("registry: register, find, search, run", async () => {
  const reg = createRegistry([upper]);
  assert.equal(reg.size, 1);
  assert.equal(reg.get("text.upper").manifest.title, "Uppercase");
  assert.equal(reg.get("nope"), null);
  assert.throws(() => reg.register(upper), /registered twice/);
  assert.equal(reg.search("caps")[0].id, "text.upper");
  assert.equal(reg.search("upper case")[0].id, "text.upper");
  assert.equal(reg.search("zzz").length, 0);
  assert.equal(reg.byCategory().text.length, 1);
  assert.equal(reg.byCategory().pdf.length, 0);
  assert.equal(reg.forInput("json")[0].id, "text.upper");

  const { output, ms } = await reg.run("text.upper", "hi", { repeat: "2" });
  assert.equal(output, "HIHI");
  assert.ok(ms >= 0);

  await assert.rejects(reg.run("text.upper", "hi", { repeat: 9 }), { code: "BAD_PARAM" });
  await assert.rejects(reg.run("text.uper", "hi"), (e) => e.code === "NOT_FOUND" && /text\.upper/.test(e.hint));
});

test("registry: runtime and cancellation", async () => {
  const browserOnly = { ...upper, manifest: { ...upper.manifest, id: "text.b", runtimes: ["browser"] } };
  const slow = {
    ...upper,
    manifest: { ...upper.manifest, id: "text.slow" },
    run: async (_i, _p, ctx) => {
      for (let i = 0; i < 5; i++) {
        ctx.progress(i / 5);
        await new Promise((r) => setTimeout(r, 5));
      }
      return "done";
    },
  };
  const reg = createRegistry([browserOnly, slow]);
  await assert.rejects(reg.run("text.b", "x"), { code: "UNSUPPORTED" });
  assert.equal((await reg.run("text.b", "x", {}, { runtime: "browser" })).output, "X");

  const ac = new AbortController();
  const seen = [];
  const p = reg.run("text.slow", "", {}, { signal: ac.signal, onProgress: (f) => seen.push(f) });
  setTimeout(() => ac.abort(), 8);
  await assert.rejects(p, { code: "CANCELLED" });
  assert.ok(seen.length >= 1);
});

test("context: need() gives UNSUPPORTED for missing services", () => {
  const ctx = createContext({ runtime: "node", services: { canvas: {} } });
  assert.ok(ctx.need("canvas"));
  assert.throws(() => ctx.need("worker"), { code: "UNSUPPORTED" });
});

test("every real tool has a valid manifest and a run()", () => {
  const reg = createRegistry(tools); // throws on any invalid manifest
  for (const m of reg.list()) assert.equal(typeof reg.get(m.id).run, "function");
});
