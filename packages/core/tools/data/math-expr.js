// Math expressions for the function grapher: a small hand-written parser (no
// eval; the site's CSP forbids it). `compile("2x^2 - sin(x)")` gives a fast
// (x) => number. Evaluation never throws: outside a function's domain it's NaN.
import { fail } from "../../errors.js";

const ONE = {
  sin: Math.sin, cos: Math.cos, tan: Math.tan,
  asin: Math.asin, acos: Math.acos, atan: Math.atan,
  arcsin: Math.asin, arccos: Math.acos, arctan: Math.atan,
  sinh: Math.sinh, cosh: Math.cosh, tanh: Math.tanh,
  sec: (v) => 1 / Math.cos(v), csc: (v) => 1 / Math.sin(v), cot: (v) => 1 / Math.tan(v),
  sqrt: Math.sqrt, cbrt: Math.cbrt, abs: Math.abs, exp: Math.exp,
  ln: Math.log, log: Math.log10, log2: Math.log2,
  floor: Math.floor, ceil: Math.ceil, round: Math.round, sign: Math.sign,
};
const TWO = {
  log: (v, b) => Math.log(v) / Math.log(b),
  min: Math.min, max: Math.max, pow: Math.pow, atan2: Math.atan2,
};
const CONSTANTS = { pi: Math.PI, e: Math.E, tau: 2 * Math.PI };

export const FUNCTIONS = Object.keys(ONE).filter((k) => !k.startsWith("arc")).sort();
const HINT = `Use x, numbers, + - * / ^ ( ) |x| and ${FUNCTIONS.join(", ")}, min, max, pi, e.`;

function factorial(n) {
  if (!Number.isInteger(n) || n < 0) return NaN;
  if (n > 170) return Infinity;
  let r = 1;
  for (let i = 2; i <= n; i++) r *= i;
  return r;
}

/** Tidy the typed text: unicode operators, superscripts, and a leading "y =" or "f(x) =". */
export function normalize(src) {
  return String(src)
    .replace(/^\s*(?:y|f\s*\(\s*x\s*\))\s*=/i, "")
    .replace(/[×·⋅]/g, "*").replace(/÷/g, "/").replace(/[−–]/g, "-")
    .replace(/\*\*/g, "^").replace(/²/g, "^2").replace(/³/g, "^3").replace(/π/g, "pi");
}

function tokenize(s) {
  const out = [];
  const re = /\s+|(\d*\.?\d+(?:e[+-]?\d+)?|\d+\.)|([a-z_][a-z0-9_]*)|([-+*/%^(),|!])|(.)/giy;
  let m;
  while (re.lastIndex < s.length && (m = re.exec(s))) {
    const at = m.index + 1;
    if (m[1] !== undefined) out.push({ t: "num", v: Number(m[1]), at });
    else if (m[2] !== undefined) out.push({ t: "name", v: m[2].toLowerCase(), at });
    else if (m[3] !== undefined) out.push({ t: m[3], at });
    else if (m[4] !== undefined) throw fail("BAD_INPUT", `"${m[4]}" at character ${at} isn't something a formula can use.`, HINT);
  }
  return out;
}

/** Parse an expression in x into an (x) => number. Throws BAD_INPUT with the position of the problem. */
export function compile(src) {
  const text = normalize(src);
  const toks = tokenize(text);
  if (!toks.length) throw fail("BAD_INPUT", "There's no expression.", "Type a formula in x, such as sin(x) or x^2 - 1.");
  let i = 0;
  const peek = () => toks[i];
  const unexpected = (tok) => tok
    ? fail("BAD_INPUT", `Unexpected "${tok.t === "num" || tok.t === "name" ? tok.v : tok.t}" at character ${tok.at}.`, HINT)
    : fail("BAD_INPUT", "The formula ends too soon.", "Check for a missing number, x or closing bracket.");
  const expect = (t) => {
    if (peek()?.t !== t) throw unexpected(peek());
    i++;
  };

  function expr() {
    let left = term();
    while (peek()?.t === "+" || peek()?.t === "-") {
      const op = toks[i++].t;
      const a = left, b = term();
      left = op === "+" ? (x) => a(x) + b(x) : (x) => a(x) - b(x);
    }
    return left;
  }

  // A number, name or "(" straight after a factor multiplies it: 2x, 3sin(x), (x+1)(x-1).
  const startsImplicit = (tok) => tok && (tok.t === "num" || tok.t === "name" || tok.t === "(");

  function term() {
    let left = unary();
    for (;;) {
      const tok = peek();
      let a = left, b, op;
      if (tok?.t === "*" || tok?.t === "/" || tok?.t === "%") (op = tok.t), i++, (b = unary());
      else if (startsImplicit(tok)) (op = "*"), (b = power());
      else return left;
      left = op === "*" ? (x) => a(x) * b(x) : op === "/" ? (x) => a(x) / b(x) : (x) => a(x) % b(x);
    }
  }

  function unary() {
    if (peek()?.t === "-") {
      i++;
      const a = unary();
      return (x) => -a(x);
    }
    if (peek()?.t === "+") return i++, unary();
    return power();
  }

  function power() {
    const base = postfix();
    if (peek()?.t !== "^") return base;
    i++;
    const exp = unary(); // right-associative, and 2^-1 works
    return (x) => base(x) ** exp(x);
  }

  function postfix() {
    let a = primary();
    while (peek()?.t === "!") {
      i++;
      const inner = a;
      a = (x) => factorial(inner(x));
    }
    return a;
  }

  function args(name, tok) {
    expect("(");
    const list = [expr()];
    while (peek()?.t === ",") i++, list.push(expr());
    expect(")");
    if (list.length === 1 && ONE[name]) return list;
    if (list.length === 2 && TWO[name]) return list;
    const want = ONE[name] && TWO[name] ? "1 or 2" : ONE[name] ? "1" : "2";
    throw fail("BAD_INPUT", `${name}() at character ${tok.at} takes ${want} value${want === "1" ? "" : "s"}, not ${list.length}.`, HINT);
  }

  function primary() {
    const tok = toks[i++];
    if (!tok) throw unexpected();
    if (tok.t === "num") {
      const v = tok.v;
      return () => v;
    }
    if (tok.t === "(") {
      const a = expr();
      expect(")");
      return a;
    }
    if (tok.t === "|") {
      const a = expr();
      expect("|");
      return (x) => Math.abs(a(x));
    }
    if (tok.t === "name") {
      const name = tok.v;
      if (name === "x") return (x) => x;
      if (ONE[name] || TWO[name]) {
        if (peek()?.t !== "(") throw fail("BAD_INPUT", `${name} at character ${tok.at} needs brackets, as in ${name}(x).`, HINT);
        const [a, b] = args(name, tok);
        if (b) {
          const f = TWO[name];
          return (x) => f(a(x), b(x));
        }
        const f = ONE[name];
        return (x) => f(a(x));
      }
      if (name in CONSTANTS) {
        const v = CONSTANTS[name];
        return () => v;
      }
      throw fail("BAD_INPUT", `Unknown name "${name}" at character ${tok.at}.`, HINT);
    }
    throw unexpected(tok);
  }

  const fn = expr();
  if (i < toks.length) throw unexpected(toks[i]);
  return fn;
}
