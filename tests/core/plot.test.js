// The function grapher: the expression parser and the graph it draws.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRegistry, tools } from "../../packages/core/index.js";
import { compile } from "../../packages/core/tools/data/math-expr.js";
import { sample, pieces, autoRange, ticks } from "../../packages/core/tools/data/plot.js";

const reg = createRegistry(tools);
const run = async (input, params) => (await reg.run("data.plot", input, params, { runtime: "node" })).output;
const rejects = (p, code, re) => assert.rejects(p, (e) => (e.code === code && (!re || re.test(e.message))) || assert.fail(`${e.code}: ${e.message}`));
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≠ ${b}`);

test("math-expr: precedence, implicit multiplication, functions", () => {
  const cases = [
    ["1 + 2 * 3", 0, 7], ["2x^2", 3, 18], ["-x^2", 3, -9], ["2^-1", 0, 0.5], ["2^3^2", 0, 512],
    ["(x+1)(x-1)", 3, 8], ["x(x+1)", 2, 6], ["3sin(x)", Math.PI / 2, 3], ["x sin(x)", Math.PI / 2, Math.PI / 2],
    ["|x - 5|", 2, 3], ["2pi", 0, 2 * Math.PI], ["e^x", 1, Math.E], ["ln(e)", 0, 1], ["log(100)", 0, 2],
    ["log(8, 2)", 0, 3], ["max(x, 2)", 1, 2], ["5!", 0, 120], ["7 % 4", 0, 3], ["1/2x", 4, 2],
    ["y = x²", 4, 16], ["f(x) = 2·x", 3, 6], ["−x ÷ 2", 4, -2], ["x**3", 2, 8], ["SIN(PI/2)", 0, 1], [".5x", 4, 2], ["1e3", 0, 1000],
  ];
  for (const [src, x, want] of cases) close(compile(src)(x), want);
});

test("math-expr: outside the domain is NaN, never an exception", () => {
  assert.ok(Number.isNaN(compile("sqrt(x)")(-1)));
  assert.ok(Number.isNaN(compile("ln(x)")(-1)));
  assert.ok(Number.isNaN(compile("x!")(1.5)));
  assert.equal(compile("1/x")(0), Infinity);
});

test("math-expr: errors say where the problem is", () => {
  const bad = (src, re) => assert.throws(() => compile(src), (e) => e.code === "BAD_INPUT" && re.test(e.message));
  bad("", /no expression/);
  bad("x)", /Unexpected "\)" at character 2/);
  bad("2 +", /ends too soon/);
  bad("foo(x)", /Unknown name "foo"/);
  bad("sin x", /needs brackets/);
  bad("min(x)", /takes 2 values/);
  bad("x = 1", /"=" at character 3/);
});

test("data.plot: breaks lines at jumps and gaps, finds domain edges", () => {
  const f = compile("1/x");
  const parts = pieces(f, sample(f, -1, 1, 100), [-10, 10]);
  assert.equal(parts.length, 2); // no false vertical line through x = 0
  const g = compile("sqrt(x)");
  const [only] = pieces(g, sample(g, -1, 1, 7), [0, 1]);
  assert.ok(Math.abs(only[0][0]) < 1e-9); // starts at the edge, not the next sample
  const t = compile("tan(x)");
  assert.equal(pieces(t, sample(t, -5, 5, 800), [-14, 14]).length, 5); // asymptotes at ±π/2, ±3π/2
  const s = compile("x^3");
  assert.equal(pieces(s, sample(s, -10, 10, 50), [-100, 100]).length, 1); // steep but continuous
});

test("data.plot: automatic y range ignores runaway ends", () => {
  const [lo, hi] = autoRange([...sample(compile("tan(x)"), -10, 10, 800).ys]);
  assert.ok(hi < 50 && lo > -50);
  const [a, b] = autoRange([...sample(compile("x^2"), -10, 10, 800).ys]);
  assert.ok(a <= 0 && b >= 100);
  assert.deepEqual(autoRange([NaN]), null);
  const [c, d] = autoRange([3, 3, 3]);
  assert.ok(c < 3 && d > 3);
  assert.deepEqual(ticks(-1, 1, 4), [-1, -0.5, 0, 0.5, 1]);
});

test("data.plot: SVG, CSV and errors", async () => {
  const svg = await run("sin(x)\nx^2/10 - 2", { title: "<Two>" });
  assert.match(svg, /^<svg/);
  assert.equal((svg.match(/<path d="M/g) ?? []).length, 2);
  assert.match(svg, /&lt;Two&gt;/);
  assert.match(svg, /data-range="-10,10,/);
  assert.equal(await run("# a comment\nx^2", { format: "csv", from: -1, to: 1, points: 10 }).then((s) => s.split("\n")[1]), "-1,1");
  assert.equal((await run("sqrt(x)", { format: "csv", from: -1, to: 0, points: 10 })).split("\n")[1], "-1,");
  assert.match(await run("x", { yMin: "-5", yMax: "5" }), /data-range="-10,10,-5,5"/);
  await rejects(run("   \n"), "BAD_INPUT", /no formula/);
  await rejects(run("x\nfoo"), "BAD_INPUT", /^Line 2: Unknown name/);
  await rejects(run("x", { from: 2, to: 1 }), "BAD_PARAM", /must be less than/);
  await rejects(run("x", { yMin: "a" }), "BAD_PARAM", /must be a number/);
  await rejects(run("sqrt(x)", { from: -5, to: -1 }), "BAD_INPUT", /None of the formulas/);
  await rejects(run(Array(9).fill("x").join("\n")), "BAD_INPUT", /up to 8/);
});
